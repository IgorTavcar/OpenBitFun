//! Node runtime for PTC (Code Mode) programs on local or remote workspaces.
//!
//! The child process is a failure-containment boundary, not a security
//! sandbox. The bootstrap exposes only the tool bindings and a small set of
//! language/helper primitives; host-side policy still owns nested tool admission.
//!
//! Sessions with a `session_id` reuse a persistent `vm.Context` inside a warm
//! Node worker so top-level variables/functions and `$last` persist across
//! `RunCode` calls, cutting cold-start latency and avoiding redundant file reads.

#[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
use crate::remote_ssh::{shell_quote_posix, SSHCommandOptions, SSHConnectionManager};
use async_trait::async_trait;
use openbitfun_runtime_ports::{
    PortError, PortErrorKind, PortResult, PtcExecutionRequest, PtcExecutionResponse,
    PtcNestedToolCall, PtcRuntime, PtcRuntimeAvailability, PtcSearchToolsRequest,
    PtcToolCallHandler, PtcToolSpecRequest, RuntimeServiceCapability,
};
use openbitfun_services_core::process_tree::ProcessTreeChild;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, OnceCell, RwLock};
use tokio::time::{timeout, Duration};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);
const CANCEL_GRACE: Duration = Duration::from_millis(500);
const MAX_FRAME_BYTES: usize = 128 * 1024 * 1024;
const MAX_PERSISTENT_WORKERS: usize = 16;
const WORKER_IDLE_TTL: Duration = Duration::from_secs(15 * 60);

const BOOTSTRAP: &str = r#"
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import moduleMod from 'node:module';
import vm from 'node:vm';

const stripTypeScriptTypes = typeof moduleMod.stripTypeScriptTypes === 'function'
  ? moduleMod.stripTypeScriptTypes
  : null;
const stringify = JSON.stringify.bind(JSON);
const parse = JSON.parse.bind(JSON);
const writeRaw = process.stdout.write.bind(process.stdout);
const token = randomUUID();
const pending = new Map();
const SOFT_CONTEXT_CHARS = 24 * 1024;
const PREVIEW_SPILL_HEAD_CHARS = 2800;
const PREVIEW_SPILL_TAIL_CHARS = 1200;
const MAX_CONSOLE_RING = 200;

let maxOutputBytes = 8 * 1024 * 1024;
let logs = [];
let consoleRing = [];
let callConsoleStart = 0;
let activeTimers = new Set();
let activeIntervals = new Set();

function write(value) { writeRaw(`${stringify(value)}\n`); }

function formatArg(value) {
  if (typeof value === 'string') return value;
  try { return stringify(value); } catch { return String(value); }
}

function log(...values) {
  logs.push(values.map(formatArg).join(' '));
}

function pushConsole(...values) {
  const line = values.map(formatArg).join(' ');
  consoleRing.push(line);
  if (consoleRing.length > MAX_CONSOLE_RING) {
    consoleRing.splice(0, consoleRing.length - MAX_CONSOLE_RING);
  }
}

const consoleFacade = Object.freeze({
  log: pushConsole,
  info: pushConsole,
  warn: pushConsole,
  error: pushConsole,
  debug: pushConsole,
  tail(n = 20) {
    const count = Number.isInteger(n) && n > 0 ? n : 20;
    return consoleRing.slice(-count).join('\n');
  },
  buffer() {
    return consoleRing.join('\n');
  },
});

function preview(value, maxChars = 2000) {
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 2000;
  let text;
  if (typeof value === 'string') {
    text = value;
  } else {
    try { text = stringify(value); } catch { text = String(value); }
    if (text === undefined) text = 'undefined';
  }
  if (text.length <= limit) return text;
  return `[${text.length} chars total, showing first ${limit}]\n${text.slice(0, limit)}\n...`;
}

function sleep(ms) {
  const clamped = Math.min(Math.max(0, Number(ms) || 0), 30000);
  return new Promise((resolve) => {
    const id = setTimeout(() => {
      activeTimers.delete(id);
      resolve();
    }, clamped);
    activeTimers.add(id);
  });
}

function trackedSetTimeout(fn, ms, ...args) {
  const id = setTimeout((...a) => {
    activeTimers.delete(id);
    if (typeof fn === 'function') fn(...a);
  }, ms, ...args);
  activeTimers.add(id);
  return id;
}

function trackedClearTimeout(id) {
  activeTimers.delete(id);
  clearTimeout(id);
}

function trackedSetInterval(fn, ms, ...args) {
  const id = setInterval(fn, ms, ...args);
  activeIntervals.add(id);
  return id;
}

function trackedClearInterval(id) {
  activeIntervals.delete(id);
  clearInterval(id);
}

function clearScriptTimers() {
  for (const id of activeTimers) clearTimeout(id);
  for (const id of activeIntervals) clearInterval(id);
  activeTimers.clear();
  activeIntervals.clear();
}

function failure(message, code = 'exception') {
  const error = new Error(message);
  error.ptcCode = code;
  throw error;
}

function callTool(name, argumentsValue, allowed, enforceBinding = true) {
  if (enforceBinding && !allowed.has(name)) {
    return Promise.reject(new Error(`tool '${name}' is not available in this PTC snapshot`));
  }
  if (!argumentsValue || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)) {
    return Promise.reject(new Error(`arguments for '${name}' must be an object`));
  }
  const operationId = randomUUID();
  write({ kind: 'tool_call', token, operationId, toolName: name, arguments: argumentsValue, enforceBinding });
  return new Promise((resolve, reject) => pending.set(operationId, { resolve, reject }));
}

function getToolSpec(name) {
  if (typeof name !== 'string' || name.length === 0) {
    return Promise.reject(new Error('getToolSpec requires a non-empty tool name'));
  }
  const operationId = randomUUID();
  write({ kind: 'get_tool_spec', token, operationId, toolName: name });
  return new Promise((resolve, reject) => pending.set(operationId, { resolve, reject }));
}

function searchTools(query, max) {
  if (typeof query !== 'string') {
    return Promise.reject(new Error('searchTools requires a query string'));
  }
  const operationId = randomUUID();
  const maxResults = Number.isInteger(max) && max > 0 ? max : undefined;
  write({ kind: 'search_tools', token, operationId, query, maxResults });
  return new Promise((resolve, reject) => pending.set(operationId, { resolve, reject }));
}

const RESERVED_GLOBALS = new Set([
  'AbortController', 'AbortSignal', 'Array', 'ArrayBuffer', 'BigInt', 'Boolean',
  'Buffer', 'Date', 'Error', 'EvalError', 'Float32Array', 'Float64Array', 'Function',
  'Int8Array', 'Int16Array', 'Int32Array', 'JSON', 'Map', 'Math', 'Number', 'Object',
  'Promise', 'Proxy', 'RangeError', 'ReferenceError', 'Reflect', 'RegExp', 'Set',
  'String', 'Symbol', 'SyntaxError', 'TypeError', 'URIError', 'URL', 'URLSearchParams',
  'Uint8Array', 'Uint16Array', 'Uint32Array', 'WeakMap', 'WeakSet', 'atob', 'btoa',
  'callTool', 'clearImmediate', 'clearInterval', 'clearTimeout', 'console',
  'decodeURI', 'decodeURIComponent', 'describeTool', 'encodeURI', 'encodeURIComponent',
  'eval', 'getToolSpec', 'globalThis', 'isFinite', 'isNaN', 'log', 'parseFloat',
  'parseInt', 'preview', 'queueMicrotask', 'searchTools', 'setImmediate',
  'setInterval', 'setTimeout', 'sleep', 'structuredClone', 'tools', 'undefined',
]);

function isValidIdent(name) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && !RESERVED_GLOBALS.has(name);
}

// Persistent VM context reused across execute calls in the same worker.
const vmContext = vm.createContext({
  AbortController,
  AbortSignal,
  Buffer,
  URL,
  URLSearchParams,
  atob,
  btoa,
  clearImmediate,
  clearInterval: trackedClearInterval,
  clearTimeout: trackedClearTimeout,
  console: consoleFacade,
  log,
  preview,
  queueMicrotask,
  searchTools,
  getToolSpec,
  describeTool: getToolSpec,
  setImmediate,
  setInterval: trackedSetInterval,
  setTimeout: trackedSetTimeout,
  sleep,
  structuredClone,
  $last: null,
});

// Zero-dependency top-level statement splitter respecting strings, templates,
// comments, regexes, and balanced {}()[] nesting.
function splitTopLevelStatements(src) {
  const stmts = [];
  let start = 0;
  let i = 0;
  let depth = 0;
  const tplBraceDepths = [];
  let prevSig = '';
  const n = src.length;

  function canStartRegex(ch) {
    if (!ch) return true;
    return '=(,[!&|?:;{}\n+-*%^~<>'.includes(ch);
  }

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    // Single or double quoted string
    if (ch === '\'' || ch === '"') {
      const q = ch;
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\') i++;
        i++;
      }
      i++;
      prevSig = q;
      continue;
    }
    // Template literal
    if (ch === '`') {
      i++;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '`') { i++; break; }
        if (src[i] === '$' && src[i + 1] === '{') {
          i += 2;
          tplBraceDepths.push(depth);
          depth++;
          prevSig = '{';
          break;
        }
        i++;
      }
      if (src[i - 1] === '`') prevSig = '`';
      continue;
    }
    // Regex literal
    if (ch === '/' && next !== '/' && next !== '*' && canStartRegex(prevSig)) {
      let j = i + 1;
      let inClass = false;
      let valid = false;
      while (j < n && src[j] !== '\n') {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '[') { inClass = true; j++; continue; }
        if (src[j] === ']') { inClass = false; j++; continue; }
        if (src[j] === '/' && !inClass) { valid = true; j++; break; }
        j++;
      }
      if (valid) {
        while (j < n && /[a-z]/i.test(src[j])) j++;
        i = j;
        prevSig = '/';
        continue;
      }
    }

    if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
      prevSig = ch;
      i++;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
      if (ch === '}' && tplBraceDepths.length > 0 && tplBraceDepths[tplBraceDepths.length - 1] === depth) {
        tplBraceDepths.pop();
        i++;
        // Resume template literal body
        while (i < n) {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '`') { i++; break; }
          if (src[i] === '$' && src[i + 1] === '{') {
            i += 2;
            tplBraceDepths.push(depth);
            depth++;
            prevSig = '{';
            break;
          }
          i++;
        }
        if (src[i - 1] === '`') prevSig = '`';
        continue;
      }
      prevSig = ch;
      i++;
      continue;
    }

    if (depth === 0 && ch === ';') {
      stmts.push({ text: src.slice(start, i + 1), start, end: i + 1 });
      start = i + 1;
      prevSig = ';';
      i++;
      continue;
    }

    if (depth === 0 && ch === '\n') {
      // Split on newline if the statement so far is complete enough or next line starts a new statement
      const soFar = src.slice(start, i).trim();
      const rest = src.slice(i + 1).trimStart();
      if (soFar.length > 0 && (
        soFar.endsWith('}') ||
        /^(const|let|var|function|async\s+function|class|return|if|for|while|switch|try|throw)\b/.test(rest)
      )) {
        // Avoid splitting right before else/catch/finally or binary continuation
        if (!/^(else|catch|finally|\.|&&|\|\||\?|:|,|\)|\]|\})/.test(rest)) {
          stmts.push({ text: src.slice(start, i), start, end: i });
          start = i + 1;
        }
      }
      i++;
      continue;
    }

    if (!/\s/.test(ch)) prevSig = ch;
    i++;
  }
  if (start < n) {
    stmts.push({ text: src.slice(start), start, end: n });
  }
  return stmts.filter((s) => s.text.trim().length > 0);
}

function extractBindingNames(pattern) {
  const names = [];
  const cleaned = pattern.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  let i = 0;
  let depth = 0;
  let skipDefault = false;
  let expectAlias = false;
  const n = cleaned.length;
  while (i < n) {
    const ch = cleaned[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch; i++;
      while (i < n && cleaned[i] !== q) { if (cleaned[i] === '\\') i++; i++; }
      i++; continue;
    }
    if (ch === '=' && !skipDefault) {
      skipDefault = true;
      i++; continue;
    }
    if (skipDefault) {
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) { skipDefault = false; continue; }
        depth--;
      } else if (ch === ',' && depth === 0) {
        skipDefault = false;
      }
      i++; continue;
    }
    if (ch === ':') { expectAlias = true; i++; continue; }
    if (ch === ',' || ch === '{' || ch === '}' || ch === '[' || ch === ']') {
      expectAlias = false;
      i++; continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(cleaned[j])) j++;
      const ident = cleaned.slice(i, j);
      let k = j;
      while (k < n && /\s/.test(cleaned[k])) k++;
      if (cleaned[k] === ':' && !expectAlias) {
        // Object key before `:`, actual binding comes after `:`
        i = j;
        continue;
      }
      expectAlias = false;
      if (isValidIdent(ident)) names.push(ident);
      i = j;
      continue;
    }
    i++;
  }
  return names;
}

function findTopLevelAssignIndex(declBody) {
  let depth = 0;
  for (let i = 0; i < declBody.length; i++) {
    const ch = declBody[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch; i++;
      while (i < declBody.length && declBody[i] !== q) { if (declBody[i] === '\\') i++; i++; }
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '=' && declBody[i + 1] !== '=' && declBody[i - 1] !== '=' && declBody[i - 1] !== '!') {
      return i;
    }
  }
  return -1;
}

function buildPersistentProgram(rawSource) {
  let stripped = rawSource;
  if (stripTypeScriptTypes) {
    const prefix = '(async (tools) => {\n';
    const suffix = '\n})';
    const tsWrapped = `${prefix}${rawSource}${suffix}`;
    const jsWrapped = stripTypeScriptTypes(tsWrapped, { mode: 'strip' });
    if (jsWrapped.startsWith(prefix) && jsWrapped.endsWith(suffix)) {
      stripped = jsWrapped.slice(prefix.length, jsWrapped.length - suffix.length);
    } else {
      stripped = jsWrapped;
    }
  }

  const fallbackSource = `(async (tools) => {\n${stripped}\n})`;
  const stmts = splitTopLevelStatements(stripped);
  if (stmts.length === 0) return { primary: fallbackSource, fallback: fallbackSource };

  const persistedNames = new Set();
  let hasTopLevelReturn = false;
  const rewritten = [];

  for (let idx = 0; idx < stmts.length; idx++) {
    let text = stmts[idx].text.trim();
    const isLast = idx === stmts.length - 1;

    if (/^return\b/.test(text)) {
      hasTopLevelReturn = true;
      rewritten.push(text);
      continue;
    }

    const varMatch = /^(const|let|var)\s+([\s\S]+)$/.exec(text);
    if (varMatch) {
      const body = varMatch[2];
      const eqIdx = findTopLevelAssignIndex(body);
      const lhs = eqIdx >= 0 ? body.slice(0, eqIdx) : body.replace(/;$/, '');
      for (const name of extractBindingNames(lhs)) persistedNames.add(name);
      // Use `var` at function scope so the `finally` block can always read the final value
      rewritten.push(`var ${body}`);
      continue;
    }

    const fnMatch = /^(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(text);
    if (fnMatch && isValidIdent(fnMatch[1])) {
      persistedNames.add(fnMatch[1]);
      rewritten.push(text);
      continue;
    }

    const clsMatch = /^class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(text);
    if (clsMatch && isValidIdent(clsMatch[1])) {
      persistedNames.add(clsMatch[1]);
      rewritten.push(`var ${clsMatch[1]} = ${text}`);
      continue;
    }

    if (
      isLast &&
      !hasTopLevelReturn &&
      !/^(if|for|while|do|switch|try|throw|break|continue|debugger)\b/.test(text) &&
      !text.startsWith('{')
    ) {
      const expr = text.replace(/;\s*$/, '');
      rewritten.push(`return (\n${expr}\n);`);
    } else {
      rewritten.push(text);
    }
  }

  const syncLines = Array.from(persistedNames)
    .map((name) => `  if (typeof ${name} !== 'undefined') globalThis[${stringify(name)}] = ${name};`)
    .join('\n');

  const body = rewritten.join('\n');
  const primary = syncLines.length > 0
    ? `(async (tools) => {\n  try {\n${body}\n  } finally {\n${syncLines}\n  }\n})`
    : `(async (tools) => {\n${body}\n})`;

  return { primary, fallback: fallbackSource };
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype || proto?.constructor?.name === 'Object';
}

async function resolveReturnedValue(value) {
  value = await value;
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.some(([, v]) => v && typeof v.then === 'function')) {
      const resolved = await Promise.all(entries.map(async ([k, v]) => [k, await v]));
      return Object.fromEntries(resolved);
    }
  }
  return value;
}

function serializeResult(value, hasPersistentSession) {
  if (value === undefined) return null;
  const encoded = stringify(value);
  if (encoded === undefined) return null;
  const byteLen = Buffer.byteLength(encoded, 'utf8');
  if (byteLen > maxOutputBytes) {
    failure(
      hasPersistentSession
        ? 'PTC result exceeds output limit; the full value was saved to persistent variable $last — slice or filter $last in your next RunCode call.'
        : 'PTC result exceeds output limit; filter or aggregate inside RunCode before returning.',
      'output_limit'
    );
  }
  const softLimit = Math.min(SOFT_CONTEXT_CHARS, maxOutputBytes);
  if (encoded.length > softLimit) {
    const headLen = Math.min(PREVIEW_SPILL_HEAD_CHARS, Math.floor(softLimit / 3));
    const tailLen = Math.min(PREVIEW_SPILL_TAIL_CHARS, Math.floor(softLimit / 6));
    const omitted = Math.max(0, encoded.length - headLen - tailLen);
    const previewText = omitted > 0
      ? `${encoded.slice(0, headLen)}\n... [${omitted} chars omitted; inspect $last] ...\n${encoded.slice(encoded.length - tailLen)}`
      : encoded.slice(0, headLen);
    const shape = Array.isArray(value)
      ? { kind: 'array', length: value.length }
      : (value && typeof value === 'object'
        ? { kind: 'object', keys: Object.keys(value).slice(0, 20) }
        : { kind: typeof value });
    return {
      __truncated: true,
      shape,
      total_chars: encoded.length,
      shown_chars: headLen + (omitted > 0 ? tailLen : 0),
      preview: previewText,
      note: hasPersistentSession
        ? `Output (${encoded.length} chars) exceeded the ${softLimit}-char context budget. The full value is stored in persistent variable $last — slice or filter $last in your next RunCode call.`
        : `Output (${encoded.length} chars) exceeded the ${softLimit}-char context budget. Filter or aggregate results inside RunCode before returning.`,
    };
  }
  return parse(encoded);
}

let boundDirectNames = new Set();

async function execute(message) {
  maxOutputBytes = Number.isInteger(message.maxOutputBytes) && message.maxOutputBytes > 0
    ? message.maxOutputBytes : 8 * 1024 * 1024;
  logs = [];
  callConsoleStart = consoleRing.length;
  const names = new Set(Array.isArray(message.bindings) ? message.bindings.map((binding) => binding.name) : []);
  const tools = Object.create(null);
  for (const name of names) {
    tools[name] = (args) => callTool(name, args, names);
  }
  tools.searchTools = searchTools;
  tools.getToolSpec = getToolSpec;
  tools.describeTool = getToolSpec;
  tools.callTool = (name, args) => callTool(name, args, names, false);
  const frozenTools = Object.freeze(tools);

  // Refresh global direct tool functions on the persistent context.
  for (const oldName of boundDirectNames) {
    if (!names.has(oldName)) {
      delete vmContext[oldName];
    }
  }
  boundDirectNames = new Set();
  for (const name of names) {
    if (isValidIdent(name)) {
      vmContext[name] = frozenTools[name];
      boundDirectNames.add(name);
    }
  }
  vmContext.tools = frozenTools;
  vmContext.callTool = frozenTools.callTool;

  const { primary, fallback } = buildPersistentProgram(message.source);
  let script;
  try {
    script = new vm.Script(primary, { filename: 'openbitfun-ptc.ts' });
  } catch {
    script = new vm.Script(fallback, { filename: 'openbitfun-ptc.ts' });
  }

  try {
    const program = script.runInContext(vmContext);
    const rawValue = await resolveReturnedValue(program(frozenTools));
    if (rawValue !== undefined) {
      vmContext.$last = rawValue;
    }
    // If the script returned nothing and didn't call log(), surface any console.* lines from this call.
    if (rawValue === undefined && logs.length === 0 && consoleRing.length > callConsoleStart) {
      logs.push(...consoleRing.slice(callConsoleStart));
    }
    const result = serializeResult(rawValue, Boolean(message.persistent));
    const logBytes = Buffer.byteLength(stringify(logs), 'utf8');
    if (logBytes > maxOutputBytes) failure('PTC logs exceed output limit', 'output_limit');
    return { value: result, logs };
  } finally {
    clearScriptTimers();
  }
}

write({ kind: 'ready', token });
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  let message;
  try { message = parse(line); } catch { process.exit(1); return; }
  if (message.type === 'tool_result') {
    const call = pending.get(message.operationId);
    if (!call) return;
    pending.delete(message.operationId);
    if (message.ok) call.resolve(message.value);
    else call.reject(new Error(message.error || 'nested tool call failed'));
    return;
  }
  if (message.type !== 'execute') return;
  void execute(message).then(
    (result) => write({ kind: 'complete', token, id: message.id, ok: true, result }),
    (error) => write({
      kind: 'complete', token, id: message.id, ok: false,
      errorKind: error?.ptcCode || 'exception',
      error: error instanceof Error ? error.message.slice(0, 4096) : 'PTC execution failed',
    }),
  );
});
"#;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Frame {
    kind: String,
    token: String,
    #[serde(default)]
    id: Option<u64>,
    #[serde(default)]
    operation_id: Option<String>,
    #[serde(default)]
    tool_name: Option<String>,
    #[serde(default)]
    arguments: Value,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    max_results: Option<usize>,
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    result: Option<PtcExecutionResponse>,
    #[serde(default)]
    error_kind: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default = "default_true")]
    enforce_binding: bool,
}

fn default_true() -> bool {
    true
}

type PtcReader = Pin<Box<dyn AsyncRead + Send>>;
type PtcWriter = Pin<Box<dyn AsyncWrite + Send>>;

enum PtcProcessControl {
    Local(Mutex<ProcessTreeChild>),
    #[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
    Remote(crate::remote_ssh::WorkspaceProcessControl),
}

struct PtcProcess {
    stdin: Mutex<PtcWriter>,
    control: PtcProcessControl,
}

impl PtcProcess {
    async fn terminate(&self) {
        match &self.control {
            PtcProcessControl::Local(child) => {
                let _ = child.lock().await.terminate(CANCEL_GRACE).await;
            }
            #[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
            PtcProcessControl::Remote(control) => {
                let _ = control.kill().await;
            }
        }
    }

    async fn send(&self, value: Value) -> PortResult<()> {
        let encoded = serde_json::to_vec(&value).map_err(|error| {
            PortError::new(
                PortErrorKind::InvalidRequest,
                format!("invalid PTC frame: {error}"),
            )
        })?;
        if encoded.len() > MAX_FRAME_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidRequest,
                "PTC control frame exceeds the protocol limit",
            ));
        }
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(&encoded).await.map_err(|error| {
            PortError::new(
                PortErrorKind::NotAvailable,
                format!("PTC stdin failed: {error}"),
            )
        })?;
        stdin.write_all(b"\n").await.map_err(|error| {
            PortError::new(
                PortErrorKind::NotAvailable,
                format!("PTC stdin failed: {error}"),
            )
        })?;
        stdin.flush().await.map_err(|error| {
            PortError::new(
                PortErrorKind::NotAvailable,
                format!("PTC stdin failed: {error}"),
            )
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct WorkerKey {
    session_id: String,
    working_directory: String,
}

struct PersistentWorker {
    process: Arc<PtcProcess>,
    reader: Mutex<BufReader<PtcReader>>,
    token: String,
    next_exec_id: AtomicU64,
    last_used: Mutex<Instant>,
    exec_lock: Mutex<()>,
}

struct ActiveOperation {
    process: Arc<PtcProcess>,
    worker_key: Option<WorkerKey>,
}

pub struct NodePtcRuntime {
    executable: RwLock<Option<PathBuf>>,
    operations: Mutex<HashMap<String, ActiveOperation>>,
    workers: Mutex<HashMap<WorkerKey, Arc<PersistentWorker>>>,
    seen_sessions: Mutex<HashSet<WorkerKey>>,
    #[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
    remote_target: Option<RemotePtcTarget>,
}

#[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
#[derive(Clone)]
struct RemotePtcTarget {
    ssh_manager: SSHConnectionManager,
    connection_id: String,
}

impl Default for NodePtcRuntime {
    fn default() -> Self {
        Self::discover()
    }
}

static SHARED_NODE_RUNTIME: OnceLock<Arc<NodePtcRuntime>> = OnceLock::new();
static CACHED_LOCAL_AVAILABILITY: OnceCell<PtcRuntimeAvailability> = OnceCell::const_new();

impl NodePtcRuntime {
    pub fn discover() -> Self {
        Self {
            executable: RwLock::new(which::which("node").ok()),
            operations: Mutex::new(HashMap::new()),
            workers: Mutex::new(HashMap::new()),
            seen_sessions: Mutex::new(HashSet::new()),
            #[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
            remote_target: None,
        }
    }

    /// Process-wide shared runtime that maintains persistent per-session JS VMs
    /// across `RunCode` calls.
    pub fn shared() -> Arc<Self> {
        Arc::clone(SHARED_NODE_RUNTIME.get_or_init(|| Arc::new(Self::discover())))
    }

    /// Cached local Node availability probe (avoids spawning `node --version`
    /// on every session creation).
    pub async fn cached_local_availability() -> PtcRuntimeAvailability {
        CACHED_LOCAL_AVAILABILITY
            .get_or_init(|| async { Self::shared().availability().await })
            .await
            .clone()
    }

    /// Terminate any persistent VM worker bound to `session_id`.
    pub async fn close_session(&self, session_id: &str) {
        let removed: Vec<Arc<PersistentWorker>> = {
            let mut workers = self.workers.lock().await;
            let keys: Vec<WorkerKey> = workers
                .keys()
                .filter(|key| key.session_id == session_id)
                .cloned()
                .collect();
            let mut out = Vec::with_capacity(keys.len());
            for key in keys {
                if let Some(worker) = workers.remove(&key) {
                    out.push(worker);
                }
            }
            out
        };
        {
            let mut seen = self.seen_sessions.lock().await;
            seen.retain(|key| key.session_id != session_id);
        }
        for worker in removed {
            worker.process.terminate().await;
        }
    }

    #[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
    pub fn for_remote(ssh_manager: SSHConnectionManager, connection_id: impl Into<String>) -> Self {
        Self {
            executable: RwLock::new(None),
            operations: Mutex::new(HashMap::new()),
            workers: Mutex::new(HashMap::new()),
            seen_sessions: Mutex::new(HashSet::new()),
            remote_target: Some(RemotePtcTarget {
                ssh_manager,
                connection_id: connection_id.into(),
            }),
        }
    }

    async fn executable(&self) -> Option<PathBuf> {
        if let Some(path) = self.executable.read().await.clone() {
            return Some(path);
        }
        let path = which::which("node").ok()?;
        *self.executable.write().await = Some(path.clone());
        Some(path)
    }

    async fn spawn_local(
        &self,
        executable: &PathBuf,
        cwd: &str,
    ) -> PortResult<(Arc<PtcProcess>, BufReader<PtcReader>)> {
        let mut command =
            openbitfun_services_core::process_manager::create_tokio_command(executable);
        command
            .arg("--input-type=module")
            .arg("--eval")
            .arg(BOOTSTRAP)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH");
        if std::path::Path::new(cwd).is_dir() {
            command.current_dir(cwd);
        }
        let mut child = ProcessTreeChild::spawn(&mut command)
            .await
            .map_err(|error| {
                PortError::new(
                    PortErrorKind::NotAvailable,
                    format!("failed to start Node PTC runtime: {error}"),
                )
            })?;
        let stdin = child
            .take_stdin()
            .ok_or_else(|| PortError::new(PortErrorKind::Backend, "PTC stdin unavailable"))?;
        let stdout = child
            .take_stdout()
            .ok_or_else(|| PortError::new(PortErrorKind::Backend, "PTC stdout unavailable"))?;
        if let Some(mut stderr) = child.take_stderr() {
            tokio::spawn(async move {
                let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
            });
        }
        let process = Arc::new(PtcProcess {
            stdin: Mutex::new(Box::pin(stdin)),
            control: PtcProcessControl::Local(Mutex::new(child)),
        });
        Ok((process, BufReader::new(Box::pin(stdout))))
    }

    #[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
    async fn spawn_remote(
        &self,
        target: &RemotePtcTarget,
        cwd: &str,
    ) -> PortResult<(Arc<PtcProcess>, BufReader<PtcReader>)> {
        let command = format!(
            "unset NODE_OPTIONS NODE_PATH; cd -- {} && exec node --input-type=module --eval {}",
            shell_quote_posix(cwd),
            shell_quote_posix(BOOTSTRAP),
        );
        let transport = target
            .ssh_manager
            .open_workspace_stdio(&target.connection_id, &command)
            .await
            .map_err(|error| {
                PortError::new(
                    PortErrorKind::NotAvailable,
                    format!("failed to start remote Node PTC runtime: {error}"),
                )
            })?;
        let (stdin, stdout, mut stderr, control, completion) = transport.into_parts();
        tokio::spawn(async move {
            let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
            let _ = completion.wait().await;
        });
        let process = Arc::new(PtcProcess {
            stdin: Mutex::new(stdin),
            control: PtcProcessControl::Remote(control),
        });
        Ok((process, BufReader::new(stdout)))
    }

    #[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
    async fn remote_node_version(target: &RemotePtcTarget) -> Result<String, String> {
        let result = target
            .ssh_manager
            .execute_command_with_options(
                &target.connection_id,
                "node --version",
                SSHCommandOptions {
                    timeout_ms: Some(10_000),
                    cancellation_token: None,
                },
            )
            .await
            .map_err(|error| error.to_string())?;
        if result.exit_code != 0 {
            return Err(if result.stderr.trim().is_empty() {
                "remote Node.js version probe failed".to_string()
            } else {
                result.stderr.trim().to_string()
            });
        }
        let version = result.stdout.trim().to_string();
        if version.is_empty() {
            Err("remote Node.js version probe returned no version".to_string())
        } else {
            Ok(version)
        }
    }

    async fn runtime_version(&self) -> PortResult<(Option<PathBuf>, String)> {
        #[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
        if let Some(target) = &self.remote_target {
            let version = Self::remote_node_version(target).await.map_err(|reason| {
                PortError::new(
                    PortErrorKind::NotAvailable,
                    format!("remote Node.js PTC runtime is unavailable: {reason}"),
                )
            })?;
            return Ok((None, version));
        }

        let executable = self.executable().await.ok_or_else(|| {
            PortError::new(PortErrorKind::NotAvailable, "Node.js is not available")
        })?;
        let version = node_version(&executable).await.map_err(|reason| {
            PortError::new(
                PortErrorKind::NotAvailable,
                format!("Node.js PTC runtime is unavailable: {reason}"),
            )
        })?;
        Ok((Some(executable), version))
    }

    async fn spawn_process(
        &self,
        executable: Option<&PathBuf>,
        cwd: &str,
    ) -> PortResult<(Arc<PtcProcess>, BufReader<PtcReader>)> {
        #[cfg(all(feature = "remote-ssh", feature = "remote-ssh-concrete"))]
        if let Some(target) = &self.remote_target {
            return self.spawn_remote(target, cwd).await;
        }

        self.spawn_local(
            executable.expect("local PTC runtime should have an executable"),
            cwd,
        )
        .await
    }

    async fn spawn_ready_worker(
        &self,
        executable: Option<&PathBuf>,
        cwd: &str,
    ) -> PortResult<Arc<PersistentWorker>> {
        let (process, mut reader) = self.spawn_process(executable, cwd).await?;
        let ready = match timeout(STARTUP_TIMEOUT, read_frame(&mut reader)).await {
            Ok(Ok(frame)) => frame,
            Ok(Err(error)) => {
                process.terminate().await;
                return Err(error);
            }
            Err(_) => {
                process.terminate().await;
                return Err(PortError::new(
                    PortErrorKind::Timeout,
                    "PTC runtime startup timed out",
                ));
            }
        };
        if ready.kind != "ready" || ready.token.len() < 16 || ready.token.len() > 128 {
            process.terminate().await;
            return Err(PortError::new(
                PortErrorKind::Backend,
                "invalid PTC startup frame",
            ));
        }
        Ok(Arc::new(PersistentWorker {
            process,
            reader: Mutex::new(reader),
            token: ready.token,
            next_exec_id: AtomicU64::new(1),
            last_used: Mutex::new(Instant::now()),
            exec_lock: Mutex::new(()),
        }))
    }

    async fn evict_stale_workers(&self) {
        let now = Instant::now();
        let mut to_terminate = Vec::new();
        {
            let mut workers = self.workers.lock().await;
            let mut expired = Vec::new();
            for (key, worker) in workers.iter() {
                if worker.exec_lock.try_lock().is_ok()
                    && now.duration_since(*worker.last_used.lock().await) > WORKER_IDLE_TTL
                {
                    expired.push(key.clone());
                }
            }
            for key in expired {
                if let Some(worker) = workers.remove(&key) {
                    to_terminate.push(worker);
                }
            }
            while workers.len() >= MAX_PERSISTENT_WORKERS {
                let mut oldest: Option<(WorkerKey, Instant)> = None;
                for (key, worker) in workers.iter() {
                    if worker.exec_lock.try_lock().is_err() {
                        continue;
                    }
                    let used = *worker.last_used.lock().await;
                    if oldest.as_ref().is_none_or(|(_, t)| used < *t) {
                        oldest = Some((key.clone(), used));
                    }
                }
                let Some((evict_key, _)) = oldest else {
                    break;
                };
                if let Some(worker) = workers.remove(&evict_key) {
                    to_terminate.push(worker);
                }
            }
        }
        for worker in to_terminate {
            worker.process.terminate().await;
        }
    }

    async fn acquire_worker(
        &self,
        key: &WorkerKey,
        executable: Option<&PathBuf>,
    ) -> PortResult<(Arc<PersistentWorker>, bool)> {
        self.evict_stale_workers().await;
        if let Some(existing) = self.workers.lock().await.get(key).cloned() {
            return Ok((existing, false));
        }
        let was_seen = self.seen_sessions.lock().await.contains(key);
        let worker = self
            .spawn_ready_worker(executable, &key.working_directory)
            .await?;
        let mut workers = self.workers.lock().await;
        if let Some(raced) = workers.get(key).cloned() {
            drop(workers);
            worker.process.terminate().await;
            return Ok((raced, false));
        }
        workers.insert(key.clone(), worker.clone());
        drop(workers);
        self.seen_sessions.lock().await.insert(key.clone());
        Ok((worker, was_seen))
    }

    async fn discard_worker(&self, key: &WorkerKey, target: &Arc<PersistentWorker>) {
        let removed = {
            let mut workers = self.workers.lock().await;
            if workers
                .get(key)
                .is_some_and(|existing| Arc::ptr_eq(existing, target))
            {
                workers.remove(key)
            } else {
                None
            }
        };
        if let Some(worker) = removed {
            worker.process.terminate().await;
        } else {
            target.process.terminate().await;
        }
    }

    async fn run_on_worker(
        worker: &Arc<PersistentWorker>,
        request: &PtcExecutionRequest,
        handler: Arc<dyn PtcToolCallHandler>,
        persistent: bool,
    ) -> PortResult<PtcExecutionResponse> {
        let _exec_guard = worker.exec_lock.lock().await;
        *worker.last_used.lock().await = Instant::now();
        let id = worker.next_exec_id.fetch_add(1, Ordering::Relaxed);
        worker
            .process
            .send(serde_json::json!({
                "type": "execute",
                "id": id,
                "source": request.source,
                "bindings": request.bindings,
                "maxOutputBytes": request.max_output_bytes,
                "persistent": persistent,
            }))
            .await?;

        let allowed = request
            .bindings
            .iter()
            .map(|binding| binding.name.clone())
            .collect::<HashSet<_>>();
        let mut reader = worker.reader.lock().await;
        loop {
            let frame = read_frame(&mut reader).await?;
            if frame.token != worker.token {
                continue;
            }
            if frame.kind == "tool_call" {
                let operation_id = frame.operation_id.ok_or_else(|| {
                    PortError::new(PortErrorKind::Backend, "PTC tool call has no operation id")
                })?;
                let tool_name = frame.tool_name.ok_or_else(|| {
                    PortError::new(PortErrorKind::Backend, "PTC tool call has no tool name")
                })?;
                if frame.enforce_binding && !allowed.contains(&tool_name) {
                    worker
                        .process
                        .send(serde_json::json!({
                            "type": "tool_result",
                            "operationId": operation_id,
                            "ok": false,
                            "error": "tool is not in the PTC snapshot"
                        }))
                        .await?;
                    continue;
                }
                let child_process = worker.process.clone();
                let handler = handler.clone();
                tokio::spawn(async move {
                    let result = handler
                        .call(PtcNestedToolCall {
                            operation_id: operation_id.clone(),
                            tool_name,
                            arguments: frame.arguments,
                        })
                        .await;
                    let payload = match result {
                        Ok(value) => serde_json::json!({
                            "type": "tool_result",
                            "operationId": operation_id,
                            "ok": true,
                            "value": value
                        }),
                        Err(error) => serde_json::json!({
                            "type": "tool_result",
                            "operationId": operation_id,
                            "ok": false,
                            "error": error.message,
                            "errorKind": error.kind
                        }),
                    };
                    let _ = child_process.send(payload).await;
                });
                continue;
            }
            if frame.kind == "get_tool_spec" {
                let operation_id = frame.operation_id.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Backend,
                        "PTC tool spec request has no operation id",
                    )
                })?;
                let tool_name = frame.tool_name.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Backend,
                        "PTC tool spec request has no tool name",
                    )
                })?;
                let child_process = worker.process.clone();
                let handler = handler.clone();
                tokio::spawn(async move {
                    let result = handler
                        .get_tool_spec(PtcToolSpecRequest {
                            operation_id: operation_id.clone(),
                            tool_name,
                        })
                        .await;
                    let payload = match result {
                        Ok(value) => serde_json::json!({
                            "type": "tool_result",
                            "operationId": operation_id,
                            "ok": true,
                            "value": value
                        }),
                        Err(error) => serde_json::json!({
                            "type": "tool_result",
                            "operationId": operation_id,
                            "ok": false,
                            "error": error.message,
                            "errorKind": error.kind
                        }),
                    };
                    let _ = child_process.send(payload).await;
                });
                continue;
            }
            if frame.kind == "search_tools" {
                let operation_id = frame.operation_id.ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Backend,
                        "PTC tool search request has no operation id",
                    )
                })?;
                let query = frame.query.unwrap_or_default();
                let max_results = frame.max_results;
                let child_process = worker.process.clone();
                let handler = handler.clone();
                tokio::spawn(async move {
                    let result = handler
                        .search_tools(PtcSearchToolsRequest {
                            operation_id: operation_id.clone(),
                            query,
                            max_results,
                        })
                        .await;
                    let payload = match result {
                        Ok(value) => serde_json::json!({
                            "type": "tool_result",
                            "operationId": operation_id,
                            "ok": true,
                            "value": value
                        }),
                        Err(error) => serde_json::json!({
                            "type": "tool_result",
                            "operationId": operation_id,
                            "ok": false,
                            "error": error.message,
                            "errorKind": error.kind
                        }),
                    };
                    let _ = child_process.send(payload).await;
                });
                continue;
            }
            if frame.kind == "complete" && frame.id == Some(id) {
                *worker.last_used.lock().await = Instant::now();
                if frame.ok {
                    return frame.result.ok_or_else(|| {
                        PortError::new(PortErrorKind::Backend, "PTC completion has no result")
                    });
                }
                let kind = match frame.error_kind.as_deref() {
                    Some("output_limit") => PortErrorKind::InvalidRequest,
                    Some("abort") => PortErrorKind::Cancelled,
                    _ => PortErrorKind::Backend,
                };
                return Err(PortError::new(
                    kind,
                    frame
                        .error
                        .unwrap_or_else(|| "PTC program failed".to_string()),
                ));
            }
        }
    }

    async fn execute_inner(
        &self,
        request: PtcExecutionRequest,
        handler: Arc<dyn PtcToolCallHandler>,
    ) -> PortResult<PtcExecutionResponse> {
        if request.operation_id.trim().is_empty() || request.source.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidRequest,
                "PTC execution request is incomplete",
            ));
        }
        let (executable, version) = self.runtime_version().await?;
        if !supports_node_runtime(&version) {
            return Err(PortError::new(
                PortErrorKind::NotAvailable,
                format!(
                    "Node.js {version} is too old for Code Mode PTC (requires Node.js 18 or newer)"
                ),
            ));
        }

        let worker_key = request
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|sid| !sid.is_empty())
            .map(|sid| WorkerKey {
                session_id: sid.to_string(),
                working_directory: request.working_directory.clone(),
            });

        if let Some(key) = worker_key {
            let (worker, restarted) = self.acquire_worker(&key, executable.as_ref()).await?;
            self.operations.lock().await.insert(
                request.operation_id.clone(),
                ActiveOperation {
                    process: worker.process.clone(),
                    worker_key: Some(key.clone()),
                },
            );
            let outcome = Self::run_on_worker(&worker, &request, handler.clone(), true).await;
            self.operations.lock().await.remove(&request.operation_id);

            match outcome {
                Ok(mut response) => {
                    if restarted {
                        response.logs.insert(
                            0,
                            "[Code Mode VM restarted; prior session variables were cleared]"
                                .to_string(),
                        );
                    }
                    Ok(response)
                }
                Err(error) if error.kind == PortErrorKind::NotAvailable => {
                    // The warm worker exited unexpectedly; discard and retry once on a clean worker.
                    self.discard_worker(&key, &worker).await;
                    let (fresh, _) = self.acquire_worker(&key, executable.as_ref()).await?;
                    self.operations.lock().await.insert(
                        request.operation_id.clone(),
                        ActiveOperation {
                            process: fresh.process.clone(),
                            worker_key: Some(key.clone()),
                        },
                    );
                    let retry = Self::run_on_worker(&fresh, &request, handler, true).await;
                    self.operations.lock().await.remove(&request.operation_id);
                    match retry {
                        Ok(mut response) => {
                            response.logs.insert(
                                0,
                                "[Code Mode VM restarted; prior session variables were cleared]"
                                    .to_string(),
                            );
                            Ok(response)
                        }
                        Err(retry_err) => {
                            if retry_err.kind == PortErrorKind::NotAvailable {
                                self.discard_worker(&key, &fresh).await;
                            }
                            Err(retry_err)
                        }
                    }
                }
                Err(error) => Err(error),
            }
        } else {
            // Ephemeral execution when no session_id is supplied.
            let worker = self
                .spawn_ready_worker(executable.as_ref(), &request.working_directory)
                .await?;
            self.operations.lock().await.insert(
                request.operation_id.clone(),
                ActiveOperation {
                    process: worker.process.clone(),
                    worker_key: None,
                },
            );
            let result = Self::run_on_worker(&worker, &request, handler, false).await;
            self.operations.lock().await.remove(&request.operation_id);
            worker.process.terminate().await;
            result
        }
    }
}

async fn read_frame<R>(reader: &mut BufReader<R>) -> PortResult<Frame>
where
    R: AsyncRead + Unpin,
{
    let mut bytes = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|error| PortError::new(PortErrorKind::NotAvailable, error.to_string()))?;
        if available.is_empty() {
            return Err(PortError::new(
                PortErrorKind::NotAvailable,
                "PTC runtime exited",
            ));
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let take = newline.unwrap_or(available.len());
        if bytes.len().saturating_add(take) > MAX_FRAME_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidRequest,
                "PTC frame exceeds the protocol limit",
            ));
        }
        bytes.extend_from_slice(&available[..take]);
        reader.consume(take + usize::from(newline.is_some()));
        if newline.is_some() {
            break;
        }
    }
    serde_json::from_slice(&bytes).map_err(|error| {
        PortError::new(
            PortErrorKind::Backend,
            format!("invalid PTC frame: {error}"),
        )
    })
}

async fn node_version(executable: &PathBuf) -> Result<String, String> {
    let output = openbitfun_services_core::process_manager::create_tokio_command(executable)
        .arg("--version")
        .output()
        .await
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err("Node.js version probe failed".to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn supports_node_runtime(version: &str) -> bool {
    let version = version.trim().trim_start_matches('v');
    let mut parts = version
        .split('.')
        .filter_map(|part| part.parse::<u64>().ok());
    let Some(major) = parts.next() else {
        return false;
    };
    major >= 18
}

#[cfg(test)]
fn supports_type_stripping(version: &str) -> bool {
    let version = version.trim().trim_start_matches('v');
    let mut parts = version
        .split('.')
        .filter_map(|part| part.parse::<u64>().ok());
    let Some(major) = parts.next() else {
        return false;
    };
    let minor = parts.next().unwrap_or(0);
    major > 22 || (major == 22 && minor >= 6)
}

#[async_trait]
impl PtcRuntime for NodePtcRuntime {
    fn capability(&self) -> RuntimeServiceCapability {
        RuntimeServiceCapability::PtcRuntime
    }

    async fn availability(&self) -> PtcRuntimeAvailability {
        match self.runtime_version().await {
            Ok((executable, version)) if supports_node_runtime(&version) => {
                PtcRuntimeAvailability::Available {
                    executable: executable
                        .map(|path| path.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "node (remote workspace)".to_string()),
                    version,
                }
            }
            Ok((_, version)) => PtcRuntimeAvailability::Unavailable {
                reason: format!(
                    "Node.js {version} is too old for Code Mode PTC (requires Node.js 18 or newer)"
                ),
            },
            Err(error) => PtcRuntimeAvailability::Unavailable {
                reason: error.message,
            },
        }
    }

    async fn execute(
        &self,
        request: PtcExecutionRequest,
        handler: Arc<dyn PtcToolCallHandler>,
    ) -> PortResult<PtcExecutionResponse> {
        let deadline = Duration::from_millis(
            request
                .timeout_ms
                .unwrap_or(DEFAULT_TIMEOUT.as_millis() as u64)
                .max(1),
        );
        match timeout(deadline, self.execute_inner(request.clone(), handler)).await {
            Ok(result) => result,
            Err(_) => {
                let _ = self.cancel(&request.operation_id).await;
                Err(PortError::new(
                    PortErrorKind::Timeout,
                    "PTC program timed out",
                ))
            }
        }
    }

    async fn cancel(&self, operation_id: &str) -> PortResult<()> {
        let active = self
            .operations
            .lock()
            .await
            .remove(operation_id)
            .ok_or_else(|| {
                PortError::new(PortErrorKind::NotFound, "PTC operation is not running")
            })?;
        if let Some(key) = active.worker_key {
            let removed = self.workers.lock().await.remove(&key);
            if let Some(worker) = removed {
                worker.process.terminate().await;
                return Ok(());
            }
        }
        active.process.terminate().await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{supports_node_runtime, supports_type_stripping, NodePtcRuntime};
    use async_trait::async_trait;
    use openbitfun_runtime_ports::{
        PtcExecutionRequest, PtcNestedToolCall, PtcRuntime, PtcSearchToolsRequest, PtcToolBinding,
        PtcToolCallHandler, PtcToolSpecRequest,
    };
    use serde_json::{json, Value};
    use std::sync::Arc;

    #[test]
    fn runtime_and_type_stripping_version_checks() {
        assert!(!supports_node_runtime("v16.20.0"));
        assert!(supports_node_runtime("v18.0.0"));
        assert!(supports_node_runtime("v22.6.0"));
        assert!(!supports_type_stripping("v22.5.1"));
        assert!(supports_type_stripping("v22.6.0"));
        assert!(supports_type_stripping("v23.0.0"));
        assert!(!supports_type_stripping("not-a-version"));
    }

    struct Handler;
    #[async_trait]
    impl PtcToolCallHandler for Handler {
        async fn call(
            &self,
            request: PtcNestedToolCall,
        ) -> openbitfun_runtime_ports::PortResult<Value> {
            Ok(json!({"tool": request.tool_name, "arguments": request.arguments}))
        }

        async fn get_tool_spec(
            &self,
            request: PtcToolSpecRequest,
        ) -> openbitfun_runtime_ports::PortResult<Value> {
            Ok(json!({
                "tool_name": request.tool_name,
                "catalog_generation": 7,
                "input_schema": {"type": "object"},
                "output_schema": {"type": "object"},
            }))
        }

        async fn search_tools(
            &self,
            request: PtcSearchToolsRequest,
        ) -> openbitfun_runtime_ports::PortResult<Value> {
            Ok(json!([
                {"name": "GenOfficeFile", "deferred": true, "about": format!("matched {}", request.query)}
            ]))
        }
    }

    #[tokio::test]
    async fn executes_program_and_dispatches_nested_tool_call_when_node_is_available() {
        let runtime = NodePtcRuntime::discover();
        if !matches!(
            runtime.availability().await,
            openbitfun_runtime_ports::PtcRuntimeAvailability::Available { .. }
        ) {
            return;
        }
        let request = PtcExecutionRequest {
            operation_id: "ptc-test".to_string(),
            source: "const result = await tools.Read({ path: 'src/lib.rs' }); return result;"
                .to_string(),
            bindings: vec![PtcToolBinding {
                name: "Read".to_string(),
            }],
            working_directory: std::env::current_dir()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            session_id: None,
            timeout_ms: Some(30_000),
            max_output_bytes: Some(1024 * 1024),
        };
        let response = runtime.execute(request, Arc::new(Handler)).await.unwrap();
        assert_eq!(response.value["tool"], "Read");
    }

    #[tokio::test]
    async fn persists_variables_supports_direct_globals_implicit_return_and_last_spill() {
        let runtime = NodePtcRuntime::discover();
        if !matches!(
            runtime.availability().await,
            openbitfun_runtime_ports::PtcRuntimeAvailability::Available { .. }
        ) {
            return;
        }
        let cwd = std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let sid = Some("persistent-test-session".to_string());

        // Call 1: direct global Read, persistent const + destructuring + function, auto-awaited returned object
        let r1 = runtime
            .execute(
                PtcExecutionRequest {
                    operation_id: "ptc-p1".to_string(),
                    source: r#"
                        const first = await Read({ file_path: 'a.rs' });
                        const { tool: picked } = first;
                        function tag(s) { return `tagged:${s}`; }
                        ({ direct: picked, second: Read({ file_path: 'b.rs' }), search: searchTools('office') })
                    "#
                    .to_string(),
                    bindings: vec![PtcToolBinding {
                        name: "Read".to_string(),
                    }],
                    working_directory: cwd.clone(),
                    session_id: sid.clone(),
                    timeout_ms: Some(30_000),
                    max_output_bytes: Some(1024 * 1024),
                },
                Arc::new(Handler),
            )
            .await
            .unwrap();
        assert_eq!(r1.value["direct"], "Read");
        assert_eq!(r1.value["second"]["arguments"]["file_path"], "b.rs");
        assert_eq!(r1.value["search"][0]["name"], "GenOfficeFile");

        // Call 2: reuse `first`, `picked`, `tag`, and trigger $last spill with >24 KiB payload
        let r2 = runtime
            .execute(
                PtcExecutionRequest {
                    operation_id: "ptc-p2".to_string(),
                    source: r#"
                        const big = { label: tag(picked), payload: 'x'.repeat(30000) };
                        big
                    "#
                    .to_string(),
                    bindings: vec![PtcToolBinding {
                        name: "Read".to_string(),
                    }],
                    working_directory: cwd.clone(),
                    session_id: sid.clone(),
                    timeout_ms: Some(30_000),
                    max_output_bytes: Some(1024 * 1024),
                },
                Arc::new(Handler),
            )
            .await
            .unwrap();
        assert_eq!(r2.value["__truncated"], true);
        assert!(r2.value["note"].as_str().unwrap().contains("$last"));

        // Call 3: slice $last without re-running tools + test preview()
        let r3 = runtime
            .execute(
                PtcExecutionRequest {
                    operation_id: "ptc-p3".to_string(),
                    source: r#"({ label: $last.label, len: $last.payload.length, short: preview($last.payload, 10) })"#
                        .to_string(),
                    bindings: vec![PtcToolBinding {
                        name: "Read".to_string(),
                    }],
                    working_directory: cwd,
                    session_id: sid.clone(),
                    timeout_ms: Some(30_000),
                    max_output_bytes: Some(1024 * 1024),
                },
                Arc::new(Handler),
            )
            .await
            .unwrap();
        assert_eq!(r3.value["label"], "tagged:Read");
        assert_eq!(r3.value["len"], 30000);
        assert!(r3.value["short"].as_str().unwrap().contains("30000 chars"));

        runtime.close_session("persistent-test-session").await;
    }

    #[tokio::test]
    async fn exposes_ptc_spec_loading_and_generic_call_api() {
        let runtime = NodePtcRuntime::discover();
        if !matches!(
            runtime.availability().await,
            openbitfun_runtime_ports::PtcRuntimeAvailability::Available { .. }
        ) {
            return;
        }
        let request = PtcExecutionRequest {
            operation_id: "ptc-spec-test".to_string(),
            source: "const spec = await tools.getToolSpec('Deferred'); const result = await tools.callTool('Deferred', { value: 1 }); return { spec, result };".to_string(),
            bindings: Vec::new(),
            working_directory: std::env::current_dir()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            session_id: None,
            timeout_ms: Some(30_000),
            max_output_bytes: Some(1024 * 1024),
        };
        let response = runtime.execute(request, Arc::new(Handler)).await.unwrap();
        assert_eq!(response.value["spec"]["tool_name"], "Deferred");
        assert_eq!(response.value["result"]["tool"], "Deferred");
    }

    #[tokio::test]
    async fn timeout_terminates_a_long_running_program() {
        let runtime = NodePtcRuntime::discover();
        if !matches!(
            runtime.availability().await,
            openbitfun_runtime_ports::PtcRuntimeAvailability::Available { .. }
        ) {
            return;
        }
        let request = PtcExecutionRequest {
            operation_id: "ptc-timeout-test".to_string(),
            source: "await new Promise((resolve) => setTimeout(resolve, 5000)); return 1;"
                .to_string(),
            bindings: Vec::new(),
            working_directory: std::env::current_dir()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            session_id: None,
            timeout_ms: Some(100),
            max_output_bytes: Some(1024 * 1024),
        };
        let error = runtime
            .execute(request, Arc::new(Handler))
            .await
            .expect_err("long-running PTC program should time out");
        assert_eq!(error.kind, openbitfun_runtime_ports::PortErrorKind::Timeout);
    }
}
