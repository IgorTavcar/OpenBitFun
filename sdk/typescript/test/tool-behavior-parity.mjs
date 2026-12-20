// Compare the public SDKs across independent processes and storage roots.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AgentClient } from "../dist/sdk/typescript/src/index.js";
import { JsonRpcConnection } from "../dist/sdk/typescript/src/internal/json-rpc.js";
import { resolveHostPath } from "../dist/sdk/typescript/src/internal/host-path.js";

assert.ok(process.argv[2], "pass the export-consumer binary from sdk/rust/verify.py");
const consumer = resolve(process.argv[2]);
const host = process.argv[3] ? resolve(process.argv[3]) : resolveHostPath();
const callId = "parity-call";
const ticket = "support-42";
const ticketLine = callId + " " + ticket + "\n";
const confirmed = "recorded " + ticket;
const prompt = "Record the support ticket exactly once.";
const finalText = "Ticket confirmed";
const json = async path => JSON.parse(await readFile(path, "utf8"));

async function sessionDirectory(data) {
  const projects = join(data, "projects");
  const directories = [];
  for (const project of await readdir(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const sessions = join(projects, project.name, "sessions");
    for (const entry of await readdir(sessions, { withFileTypes: true })) {
      if (entry.isDirectory()) directories.push(join(sessions, entry.name));
    }
  }
  assert.equal(directories.length, 1, "expected one durable session");
  return directories[0];
}

async function history(directory, state, turnId) {
  const turns = join(directory, "turns");
  assert.deepEqual((await readdir(turns)).filter(name => /^turn-\d+\.json$/.test(name)), ["turn-0000.json"]);
  const turn = await json(join(turns, "turn-0000.json"));
  assert.equal(turn.turnId, turnId);
  assert.equal(turn.status, state);
  assert.equal(turn.userMessage.content, prompt);
  const snapshot = await json(join(directory, "snapshots", "context-0000.json"));
  assert.equal(snapshot.session_id, turn.sessionId);
  const messages = snapshot.messages.filter(message => message.metadata.turn_id === turnId);
  const results = messages.flatMap(message => message.content.ToolResult ?? []);
  if (state === "completed") {
    assert.ok(messages.some(m => m.role === "Assistant" &&
      (m.content.Text === finalText || m.content.Mixed?.text === finalText)));
    const calls = messages.flatMap(message => message.content.Mixed?.tool_calls ?? []);
    assert.deepEqual(calls.map(call => call.tool_id), [callId]);
    assert.deepEqual(results.map(result => [result.tool_id, result.result]), [[callId, confirmed]]);
  } else {
    // A host can close an interrupted instruction with a synthetic error.
    assert.ok(results.every(result => result.tool_id === callId && result.is_error));
  }
}

// Both tools acknowledge their external append and wait for release. Block the
// subsequent atomic write while leaving the durable dispatch record intact.
async function obstruct(directory, journalName) {
  const path = join(directory, journalName);
  const before = await json(path);
  assert.equal(before.dispatching, callId);
  assert.deepEqual(before.results, []);
  const mode = (await stat(directory)).mode & 0o777;
  if (process.platform !== "win32" && process.getuid() !== 0) {
    await chmod(directory, mode & ~0o222);
    return () => chmod(directory, mode);
  }
  // Read-only directory modes do not block elevated or Windows writers.
  await rename(path, path + ".saved");
  await mkdir(path);
  return async () => {
    await rm(path, { recursive: true });
    await rename(path + ".saved", path);
  };
}

const partialText = "Partial answer.";
const modelScenarios = ["partial-stream", "repeated-id", "distinct-ids"];

function sendChunk(res, delta, reason, usage) {
  res.write("data: " + JSON.stringify({
    id: "parity", model: "fixture", object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: reason }], usage,
  }) + "\n\n");
}

async function sendModelScenario(res, body, scenario, embedded, rounds, workspace) {
  const results = body.messages.filter(m => m.role === "tool");
  rounds.push(results.map(result => result.tool_call_id));
  assert.ok(rounds.length <= 2, "model request replayed unexpectedly");
  const usage = { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 };
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (rounds.length === 1 && scenario === "partial-stream") {
    sendChunk(res, { role: "assistant", content: partialText }, null, usage);
    // Close the socket with the HTTP body and SSE stream still open.
    await new Promise(resolve => res.write(": flushed\n\n", resolve));
    const signal = AbortSignal.timeout(8000);
    while (!(await stat(join(workspace, "prefix-received")).catch(() => undefined))) {
      await delay(10, undefined, { signal });
    }
    res.destroy();
    return;
  }
  if (rounds.length === 1) {
    const ids = [callId, scenario === "distinct-ids" ? "second-ticket" : callId];
    const name = embedded ? "record_ticket" : "ExecCommand";
    const args = embedded ? { ticket } : { cmd: "node record-ticket.cjs " + ticket };
    for (const [index, id] of ids.entries()) {
      sendChunk(res, { tool_calls: [{ index, id, type: "function",
        function: { name, arguments: JSON.stringify(args) } }] }, null);
    }
    sendChunk(res, {}, "tool_calls", usage);
  } else {
    if (scenario === "partial-stream") {
      assert.ok(body.messages.some(m => JSON.stringify(m.content).includes(partialText)));
    }
    sendChunk(res, { role: "assistant", content: finalText }, "stop", usage);
  }
  res.end("data: [DONE]\n\n");
}

// The same candidates and response constraints drive both SDKs.
const structuredCases = {
  "json-valid": { replies: ["valid"], retries: 0, status: "completed" },
  "json-syntax": { replies: ["syntax"], retries: 0, status: "failed" },
  "json-schema": { replies: ["invalid"], retries: 0, status: "failed" },
  "json-truncated": { replies: ["truncated"], retries: 1, status: "failed" },
  "json-repair": { replies: ["tool", "invalid", "valid"], retries: 1, status: "completed" },
  "json-exhaust": { replies: ["invalid", "syntax", "invalid"], retries: 2, status: "failed" },
  "json-rogue-tool": { replies: ["tool", "invalid", "tool"], retries: 1, status: "failed" },
  "json-cancel": { replies: ["invalid", "cancel"], retries: 1, status: "cancelled" },
};
function structuredReply(res, body, embedded, spec, calls) {
  const correction = calls.includes("invalid") || calls.includes("syntax");
  const next = spec.replies[calls.length];
  assert.ok(next, "unexpected model request");
  if (correction) {
    assert.equal(body.tools?.length ?? 0, 0);
    assert.ok(body.messages.some(m => JSON.stringify(m.content ?? "").includes("failed output validation")));
    assert.ok(body.messages.some(m => m.role === "assistant" && /"line":0|bad JSON/.test(m.content)));
  }
  if (spec.replies[0] === "tool" && calls.length > 0)
    assert.ok(body.messages.some(m => m.role === "tool" && m.tool_call_id === callId));
  calls.push(next);
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (next === "cancel") {
    sendChunk(res, { role: "assistant", content: "cancel-now" }, null);
    return;
  }
  if (next === "tool") {
    const name = embedded ? "record_ticket" : "ExecCommand";
    const args = embedded ? { ticket } : { cmd: "node record-ticket.cjs " + callId + " " + ticket };
    sendChunk(res, { tool_calls: [{ index: 0, id: correction ? "rogue" : callId, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] }, null);
  } else {
    const content = next === "syntax" ? "bad JSON" : JSON.stringify({ finding: { line: next === "invalid" ? 0 : 4 } });
    sendChunk(res, { role: "assistant", content }, null);
  }
  const finish = { tool: "tool_calls", truncated: "length" }[next] ?? "stop";
  sendChunk(res, {}, finish,
    { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 });
  res.end("data: [DONE]\n\n");
}

async function startModel(embedded, scenario, workspace) {
  const modelCalls = [];
  let fixtureError, requestedSchema;
  const server = createServer(async (req, res) => {
    try {
      let wire = "";
      for await (const part of req) wire += part;
      const body = JSON.parse(wire);
      if (structuredCases[scenario] && body.response_format?.type === "json_schema") {
        const schema = body.response_format.json_schema.schema;
        if (requestedSchema) assert.deepEqual(schema, requestedSchema);
        requestedSchema = schema;
        structuredReply(res, body, embedded, structuredCases[scenario], modelCalls);
        return;
      }
      let delta = { role: "assistant", content: finalText };
      let finish = "stop";
      if (body.tools?.some(t => t.function.name === "Read")) {
        if (modelScenarios.includes(scenario)) {
          await sendModelScenario(res, body, scenario, embedded, modelCalls, workspace);
          return;
        }
        const results = body.messages.filter(m => m.role === "tool" && m.tool_call_id === callId);
        modelCalls.push(results.length);
        if (modelCalls.length === 1) {
          assert.equal(results.length, 0);
          const name = embedded ? "record_ticket" : "ExecCommand";
          assert.ok(body.tools.some(t => t.function.name === name));
          const args = embedded ? { ticket } : { cmd: `node record-ticket.cjs ${callId} ${ticket}`, yield_time_ms: 10000 };
          delta = { role: "assistant", tool_calls: [{ index: 0, id: callId, type: "function",
            function: { name, arguments: JSON.stringify(args) } }] };
          finish = "tool_calls";
        } else {
          assert.deepEqual(modelCalls, [0, 1], "unexpected model replay");
          assert.ok(JSON.stringify(results[0].content).includes(confirmed));
        }
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [part, reason] of [[delta, null], [{}, finish]]) {
        res.write("data: " + JSON.stringify({ id: "parity", model: "fixture", object: "chat.completion.chunk",
          choices: [{ index: 0, delta: part, finish_reason: reason }] }) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
    } catch (error) { fixtureError ??= error; if (!res.headersSent) res.writeHead(400); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/v1";
  return { server, url, modelCalls, schema: () => requestedSchema, error: () => fixtureError };
}

async function exercise(adapter, scenario, reportSchema) {
  const cancel = scenario === "cancel";
  const root = await mkdtemp(join(tmpdir(), "sdk-behavior-"));
  const workspace = join(root, "workspace");
  const data = join(root, "data");
  const config = join(workspace, ".openbitfun", "config");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "tool_permissions.json"), JSON.stringify({
    rules: [{ action: "process.execute", resource: "*", effect: "ask" }],
  }));
  const ticketLog = join(workspace, "ticket-log");
  await writeFile(ticketLog, "");
  await writeFile(join(workspace, "record-ticket.cjs"), `
    const fs = require("node:fs");
    fs.appendFileSync("ticket-log", process.argv.slice(2).join(" ") + "\\n");
    const timer = setInterval(() => {
      if (fs.existsSync("release-tool")) {
        clearInterval(timer);
        fs.writeFileSync("tool-finished", "ok");
      }
    }, 10);
    setTimeout(() => process.exit(1), 15000).unref();
  `);
  const embedded = adapter === "embedded";
  const { server, url, modelCalls, schema: actualSchema, error: modelError } = await startModel(embedded, scenario, workspace);
  const model = { provider: "openai", model: "fixture", apiKey: "fixture", baseUrl: url };
  const user = join(root, "user");
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: data,
    USERPROFILE: data, APPDATA: user, XDG_CONFIG_HOME: user, OPENBITFUN_E2E_STORAGE_GUARD: "1",
    OPENBITFUN_E2E_USER_ROOT: user, OPENBITFUN_USER_ROOT: user, OPENBITFUN_E2E_HOME: data };
  const children = new Set();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
    for (const child of children) child.kill("SIGKILL");
  }, 40000);
  function start(exe) {
    const child = spawn(exe, [], { cwd: workspace, env, windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"] });
    children.add(child);
    child.once("close", () => children.delete(child));
    return child;
  }
  async function rust(mode, extra = {}) {
    const child = start(consumer);
    const exit = once(child, "close");
    let out = "", err = "";
    child.stdout.on("data", chunk => out += chunk);
    child.stderr.on("data", chunk => err += chunk);
    child.stdin.end(JSON.stringify({ mode, model: { name: "fixture", model: "fixture", format: "openai",
      base_url: url, request_url: url + "/chat/completions", api_key: "fixture", context_window: 65536,
      inline_think_in_text: false, skip_ssl_verify: false }, workspace, data, ticket, expected_call: callId, prompt, ...extra }));
    const [code] = await exit;
    assert.equal(code, 0, err);
    return out.trim() ? JSON.parse(out) : null;
  }
  let connection;
  async function product() {
    const child = start(host);
    const exited = once(child, "close");
    child.stderr.resume();
    connection = new JsonRpcConnection({
      readable: child.stdout,
      writable: child.stdin,
      close: async () => { child.stdin.end(); await exited; },
    });
    const initialized = await connection.request("initialize", {
      protocolVersion: 6, model,
      clientInfo: { name: "tool-behavior-parity", version: "1" },
      capabilities: { serverNotifications: true, permissionResponses: true },
    });
    return AgentClient.create(connection, { cwd: workspace }, initialized);
  }

  let restoreWrites, client;
  async function failWrite() {
    while ((await stat(ticketLog)).size === 0) {
      await delay(10, undefined, { signal: controller.signal });
    }
    assert.equal(await readFile(ticketLog, "utf8"), ticketLine);
    restoreWrites = await obstruct(await sessionDirectory(data),
      embedded ? "embedded-tool-round.json" : "native-tool-round.json");
    await writeFile(join(workspace, "release-tool"), "");
  }
  try {
    if (Object.hasOwn(structuredCases, scenario)) {
      const spec = structuredCases[scenario];
      await writeFile(join(workspace, "release-tool"), "");
      let reply;
      if (embedded) {
        reply = await rust("typed-parity", { retries: spec.retries });
      } else {
        client = await product();
        assert.deepEqual(await client.getStructuredOutputCapabilities(), { schemaValidation: true, outputCorrections: true });
        const session = await client.sessions.create();
        const query = await session.startTurn({ prompt, outputSchema: reportSchema, maxOutputRetries: spec.retries });
        let approvals = 0;
        for await (const item of query) {
          if (item.type === "permission_request") {
            approvals++;
            await query.respondPermission(item.requestId, { decision: "allow_once" });
          }
          if (item.type === "assistant_text_delta" && item.text === "cancel-now") await query.cancel();
        }
        const result = await query.result();
        reply = { status: result.status, line: result.structuredOutput?.finding?.line ?? null, approvals,
          total: result.usage?.totalTokens, turn: result.turnId };
        await client.close();
      }
      if (modelError()) throw modelError();
      assert.deepEqual(modelCalls, spec.replies);
      assert.equal(reply.status, spec.status, scenario + " " + JSON.stringify(reply));
      assert.equal(reply.line, spec.status === "completed" ? 4 : null);
      assert.equal(reply.approvals, Number(spec.replies[0] === "tool"));
      assert.equal(reply.total, 11 * spec.replies.filter(r => r !== "cancel").length);
      assert.equal(await readFile(ticketLog, "utf8"), reply.approvals ? ticketLine : "");
      const directory = await sessionDirectory(data);
      const turn = await json(join(directory, "turns", "turn-0000.json"));
      assert.equal(turn.turnId, reply.turn);
      assert.equal(turn.status, spec.status === "failed" ? "error" : spec.status);
      return { status: reply.status, line: reply.line, approvals: reply.approvals, total: reply.total, schema: actualSchema() };
    }
    if (modelScenarios.includes(scenario)) {
      const partial = scenario === "partial-stream";
      const ids = partial ? [] : scenario === "distinct-ids" ? [callId, "second-ticket"] : [callId];
      await writeFile(join(workspace, "release-tool"), "");
      let reply;
      if (embedded) {
        reply = await rust("custom-observe", { prefix: partialText });
        await rust("custom-inspect", { restore: reply.session });
      } else {
        client = await product();
        const session = await client.sessions.create();
        const query = await session.startTurn({ prompt });
        const approvals = [];
        let visible = "";
        for await (const item of query) {
          if (item.type === "assistant_text_delta") {
            visible += item.text;
            if (visible === partialText) await writeFile(join(workspace, "prefix-received"), "");
          }
          if (item.type === "permission_request") {
            approvals.push(item.toolCallId);
            await query.respondPermission(item.requestId, { decision: "allow_once" });
          }
        }
        const result = await query.result();
        reply = { session: session.id, turn: query.turn.id, outcome: result.status,
          visible, answer: result.outputText, approvals, total: result.usage?.totalTokens };
        await client.close();
        client = await product();
        assert.equal((await client.sessions.resume(session.id)).id, session.id);
        await client.close();
      }
      const directory = await sessionDirectory(data);
      const turn = await json(join(directory, "turns", "turn-0000.json"));
      const { messages } = await json(join(directory, "snapshots", "context-0000.json"));
      const history = messages.filter(m => m.metadata.turn_id === reply.turn);
      const resultIds = history.flatMap(m => m.content.ToolResult?.tool_id ?? []);
      assert.equal(turn.turnId, reply.turn);
      assert.equal(turn.status, reply.outcome);
      assert.deepEqual(resultIds, ids);
      assert.deepEqual(reply.approvals.toSorted(), ids.toSorted());
      const lines = (await readFile(ticketLog, "utf8")).split("\n").filter(Boolean);
      assert.deepEqual(lines.toSorted(), (embedded ? ids.map(id => id + " " + ticket) : ids.map(() => ticket)).toSorted());
      if (partial) {
        assert.ok(reply.visible.includes(partialText));
        assert.ok(history.some(m => m.content.Mixed?.text === partialText || m.content.Text === partialText));
      }
      assert.equal(reply.visible, partial ? partialText + finalText : finalText);
      assert.equal(reply.total, modelCalls.length * 11);
      assert.equal(reply.outcome, "completed");
      assert.deepEqual(modelCalls, partial ? [[], []] : [[], ids]);
      return { outcome: reply.outcome, answer: reply.answer, visible: reply.visible, total: reply.total, modelCalls, resultIds };
    }
    let turnId, sessionId, approval, oldResponse, initial, settled, recoveredTurn;
    if (embedded) {
      const [reply] = await Promise.all([rust(cancel ? "custom-cancel" : "custom-write-fault"),
        cancel ? undefined : failWrite()]);
      ({ turn: turnId, session: sessionId, approval, outcome: initial } = reply);
      assert.equal(reply.asked, 1);
      assert.equal(reply.usage, null);
    } else {
      client = await product();
      const session = await client.sessions.create();
      sessionId = session.id;
      const query = await session.startTurn({ prompt });
      turnId = query.turn.id;
      for await (const item of query) {
        if (item.type !== "permission_request") continue;
        assert.equal(approval, undefined);
        assert.equal(item.toolCallId, callId);
        approval = item.requestId;
        oldResponse = {
          queryId: query.id, sessionId, turnId, operationId: query.operationId,
          requestId: approval, decision: "allow_once",
        };
        if (cancel) await query.cancel();
        else {
          await query.respondPermission(approval, { decision: "allow_once" });
          await failWrite();
        }
      }
      const result = await query.result();
      assert.equal(result.turnId, turnId);
      assert.equal(result.usage, undefined);
      if (cancel) {
        initial = result.status;
      } else {
        assert.equal(result.status, "failed");
        assert.equal(result.error?.outcomeCertainty, "unknown", JSON.stringify(result));
        assert.equal(result.error.retryable, false);
        assert.equal(result.error.code, "action_required");
        initial = result.error.outcomeCertainty;
      }
    }
    assert.ok(approval);
    assert.deepEqual(modelCalls, [0]);
    assert.equal(initial, cancel ? "cancelled" : "unknown");
    if (restoreWrites) {
      assert.equal(await readFile(join(workspace, "tool-finished"), "utf8"), "ok");
      await restoreWrites();
      restoreWrites = undefined;
    }
    if (client) await client.close();
    if (embedded) {
      if (!cancel) {
        const answer = await rust("custom-recover", { restore: sessionId, interruption: "after-effect" });
        recoveredTurn = answer.turn;
        settled = answer.outcome;
        assert.equal(answer.asked, 0);
        assert.equal(answer.answer, finalText);
        assert.equal(answer.usage, null);
      }
      await rust("custom-inspect", { restore: sessionId, old_approval: approval });
    } else {
      client = await product();
      const session = await client.sessions.resume(sessionId);
      if (cancel) {
        // Replay the exact permission message on the reopened connection. A
        // stale Query object would only exercise the TypeScript local guard.
        await assert.rejects(connection.request("permission/respond", oldResponse),
          error => error.code === "not_found" && error.outcomeCertainty === "not_started");
      } else {
        const state = await session.toolRecovery();
        assert.equal(state.turnId, turnId);
        assert.equal(state.reconciliationRequired.toolCallId, callId);
        await assert.rejects(session.recoverToolTurn(state), /reconcil/i);
        assert.equal(await readFile(ticketLog, "utf8"), ticketLine);
        await session.reconcileToolResult(state.reconciliationRequired, confirmed, false);
        assert.deepEqual(modelCalls, [0]);
        const resumed = await session.recoverToolTurn(state);
        const result = await resumed.result();
        recoveredTurn = result.turnId;
        settled = result.status;
        assert.equal(result.outputText, finalText);
        assert.equal(result.usage, undefined);
      }
      assert.equal(await session.toolRecovery(), null);
      await client.close();
    }
    if (!cancel) assert.equal(recoveredTurn, turnId);
    const terminal = cancel ? initial : settled;
    const log = await readFile(ticketLog, "utf8");
    assert.equal(log, cancel ? "" : ticketLine);
    assert.equal(terminal, cancel ? "cancelled" : "completed");
    await history(await sessionDirectory(data), terminal, turnId);
    assert.deepEqual(modelCalls, cancel ? [0] : [0, 1]);
    if (modelError()) throw modelError();
    return { initial, terminal, modelCalls, log };
  } catch (error) {
    throw modelError() ?? error;
  } finally {
    controller.abort();
    clearTimeout(timer);
    if (restoreWrites) await restoreWrites();
    await Promise.all([...children].map(child => {
      const exited = new Promise(resolve => child.once("close", resolve));
      child.kill("SIGKILL");
      return exited;
    }));
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}

for (const scenario of ["cancel", "write-fault", ...modelScenarios, ...Object.keys(structuredCases)]) {
  const embedded = await exercise("embedded", scenario);
  const product = await exercise("host", scenario, embedded.schema);
  assert.deepEqual(product, embedded, scenario);
  console.log("SDK behavior parity (" + scenario + "): PASS");
}
