// Run against a built product Host. Each restart owns a fresh stdio connection.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveHostPath } from "../dist/sdk/typescript/src/internal/host-path.js";
import { createAgentClient } from "../dist/sdk/typescript/src/internal/client.js";

import { createChildScenario } from "./native-child-recovery.mjs";

const executable = process.argv[2] ? resolve(process.argv[2]) : resolveHostPath();
// Reuse the same process-kill boundaries for schema-bearing turns.
const outputSchema = { type: "object", properties: { tickets: { type: "integer", minimum: 1 } },
  required: ["tickets"], additionalProperties: false };
await exercise("children");
await exercise("children-twice");
await exercise("child-effect");
for (const tool of ["Write", "Edit", "Delete"]) await exercise("prefix", false, tool);
for (const cut of ["awaiting", "approved", "after-effect", "saved", "prefix", "prefix-effect", "twice", "legacy", "mismatch"]) await exercise(cut);

for (const cut of ["awaiting", "after-effect", "saved", "no-budget", "exhaust", "prefix", "twice", "correction-exit", "cancel-correction", "schema-mismatch", "budget-mismatch"]) {
  await exercise(cut, true);
}

async function exercise(cut, structured = false, prefixTool = "ExecCommand") {
  const childScenario = ["children", "children-twice", "child-effect"].includes(cut) ? createChildScenario(cut) : undefined;
  const fileMutation = prefixTool !== "ExecCommand";
  const savedWrite = structured && ["saved", "exhaust", "no-budget", "correction-exit", "cancel-correction"].includes(cut);
  const failedAnswer = cut === "exhaust" || cut === "no-budget";
  const expectedCorrections = Number(savedWrite && cut !== "no-budget");
  const contractMismatch = ["schema-mismatch", "budget-mismatch"].includes(cut);
  const label = (structured ? "structured " : "") + cut + (fileMutation ? " " + prefixTool : "");
  const ambiguous = cut === "after-effect" || cut === "prefix-effect";
  const root = await mkdtemp(join(tmpdir(), "native-recovery-"));
  const workspace = join(root, "workspace");
  const proof = join(workspace, "proof.txt");
  const tickets = join(workspace, "tickets");
  const config = join(workspace, ".openbitfun", "config");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "tool_permissions.json"), JSON.stringify({
    rules: [{ action: "read", resource: "*", effect: "ask" }],
  }));
  if (["Edit", "Delete"].includes(prefixTool)) await writeFile(tickets, "original");
  await writeFile(proof, "unique proof");
  await utimes(proof, new Date(2000, 0), new Date());
  const before = (await stat(proof)).atimeMs;
  let requests = 0, results = 0, approvals = 0, fault, child, exited;
  // Obstruct only the atomic dispatch write while delivering the approval.
  // This makes the approved-before-dispatch cut deterministic on every scheduler.
  let journal;
  async function journalPath(id) {
    const projects = join(root, "home", "projects");
    for (const project of await readdir(projects)) {
      const path = join(projects, project, "sessions", id, "native-tool-round.json");
      if (await stat(path).catch(() => undefined)) return path;
    }
    throw new Error("missing native journal for " + id);
  }
  let stopAtCheckpoint, stopAtCorrection;
  const correcting = new Promise(resolve => { stopAtCorrection = resolve; });
  const checkpoint = new Promise(resolve => { stopAtCheckpoint = resolve; });
  const server = createServer(async (req, res) => {
    try {
      let wire = "";
      for await (const part of req) wire += part;
      const body = JSON.parse(wire);
      let delta = { role: "assistant", content: "fixture reply" }, finish = "stop";
      const withTools = body.tools?.some(t => t.function.name === "Read");
      const formatted = body.response_format?.type === "json_schema";
      if (structured && (formatted || withTools)) {
        assert.deepEqual(body.response_format?.json_schema?.schema, outputSchema);
      }
      if (childScenario && withTools) {
        delta = childScenario.modelReply(body);
        if (delta.tool_calls) finish = "tool_calls";
      } else if (withTools || (structured && formatted)) {
        requests++;
        const result = body.messages.find(m => m.tool_call_id === "native-call");
        if (result) {
          results++;
          if ((cut === "saved" || savedWrite) && results === 1) { stopAtCheckpoint(); return; }
          if (cut === "prefix") {
            const tools = body.messages.filter(m => m.role === "tool");
            assert.deepEqual(tools.map(m => m.tool_call_id), ["native-call", "read-proof"]);
            assert.match(JSON.stringify(tools[1].content), /unique proof/);
          } else if (cut === "prefix-effect") {
            const tools = body.messages.filter(m => m.role === "tool");
            assert.deepEqual(tools.map(m => m.tool_call_id), ["read-first", "native-call"]);
            assert.match(JSON.stringify(tools[0].content), /unique proof/);
            assert.match(JSON.stringify(tools[1].content), /confirmed ticket/);
          } else if (!savedWrite) assert.match(JSON.stringify(result.content), /unique proof|confirmed ticket/);
          if (structured) {
            if (!withTools) {
              assert.ok(body.messages.some(m => JSON.stringify(m.content ?? "").includes("failed output validation")));
              if (cut === "correction-exit" || cut === "cancel-correction") { stopAtCorrection(); return; }
            }
            delta.content = JSON.stringify({ tickets: savedWrite && (withTools || cut === "exhaust") ? 0 : 1 });
          }
        } else {
          assert.equal(requests, 1, "model regenerated a recorded invocation");
          const effect = ambiguous || savedWrite;
          const command = "require('node:fs').appendFileSync('tickets', 'ticket')"
            + (ambiguous ? "; setTimeout(() => {}, 8000)" : "");
          const args = effect ? { cmd: `node -e "${command}"`, yield_time_ms: 10000 } : { file_path: "proof.txt" };
          delta = { role: "assistant", tool_calls: [{
            index: 0, id: "native-call", type: "function", function: {
              name: effect ? "ExecCommand" : "Read", arguments: JSON.stringify(args),
            },
          }] };
          if (cut === "prefix") {
            delta.tool_calls[0].function = { name: "ExecCommand",
              arguments: JSON.stringify({ cmd: "node -e \"require('node:fs').appendFileSync('tickets', 'ticket')\"" }) };
            if (prefixTool === "Write") delta.tool_calls[0].function = { name: "Write",
              arguments: JSON.stringify({ payload: "+++ tickets\nticket" }) };
            if (prefixTool === "Edit") delta.tool_calls[0].function = { name: "Edit",
              arguments: JSON.stringify({ file_path: "tickets", old_string: "original", new_string: "ticket" }) };
            if (prefixTool === "Delete") delta.tool_calls[0].function = { name: "Delete",
              arguments: JSON.stringify({ path: "tickets" }) };
            delta.tool_calls.push({ index: 1, id: "read-proof", type: "function",
              function: { name: "Read", arguments: JSON.stringify({file_path: "proof.txt"}) } });
          }
          if (cut === "prefix-effect") {
            delta.tool_calls[0].index = 1;
            delta.tool_calls.unshift({ index: 0, id: "read-first", type: "function",
              function: { name: "Read", arguments: JSON.stringify({file_path: "proof.txt"}) } });
          }
          finish = "tool_calls";
        }
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [part, reason] of [[delta, null], [{}, finish]]) {
        res.write("data: " + JSON.stringify({ id: "fixture", object: "chat.completion.chunk",
          model: "fixture", usage: structured && reason ? { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 } : undefined, choices: [{ index: 0, delta: part, finish_reason: reason }] }) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
    } catch (error) { fault = error; res.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const model = { provider: "openai", model: "fixture", apiKey: "fixture",
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1" };

  async function start() {
    const home = join(root, "home"), user = join(root, "user");
    child = spawn(executable, [], { cwd: workspace, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home,
        USERPROFILE: home, APPDATA: user, XDG_CONFIG_HOME: user, OPENBITFUN_E2E_STORAGE_GUARD: "1",
        OPENBITFUN_E2E_USER_ROOT: user, OPENBITFUN_E2E_HOME: home } });
    child.stderr.resume();
    exited = once(child, "exit");
    return createAgentClient({ readable: child.stdout, writable: child.stdin,
      close: async () => { child.stdin.end(); await exited; } }, { cwd: workspace, model });
  }

  let client, timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(fault ?? new Error("timed out at " + label)), 30000);
  });
  async function check() {
    client = await start();
    assert.equal(await client.supportsNativeToolBatchRecovery({ structuredOutput: structured, extendedTools: !!childScenario || fileMutation }), true);
    const original = await client.sessions.create({ sessionName: "native recovery" });
    const query = await original.startTurn({ prompt: "Exercise the recovery fixture",
      ...(structured ? { outputSchema, maxOutputRetries: cut === "no-budget" ? undefined : 1 } : {}) });
    if (childScenario) {
      await childScenario.verify({ query, originalId: original.id, tickets, journalPath, restart: async () => {
        child.kill("SIGKILL");
        await exited;
        await client.close().catch(() => {});
        client = await start();
        return client.sessions.resume(original.id);
      } });
      await client.close();
      console.log("native crash recovery (" + label + "): PASS");
      return;
    }
    const consume = async (query, interrupt) => {
      // Query's iterator.return() cancels the turn. Leave it attached until the
      // process is killed so this exercises a crash rather than a cancellation.
      const events = query[Symbol.asyncIterator]();
      for (;;) {
        const { done, value: item } = await events.next();
        if (done) return;
        if (item.type !== "permission_request") continue;
        approvals++;
        if (cut === "prefix" && item.toolCallId === "read-proof" && interrupt) {
          stopAtCheckpoint();
          return;
        }
        if (interrupt && (contractMismatch || ["awaiting","twice","legacy","mismatch"].includes(cut))) { stopAtCheckpoint(); return; }
        if (interrupt && cut === "approved") {
          journal = await journalPath(original.id);
          await rename(journal, journal + ".saved");
          await mkdir(journal);
          await writeFile(join(journal, "obstruction"), "");
        }
        await query.respondPermission(item.requestId, { decision: "allow_once" });
        if (interrupt && cut === "approved") { stopAtCheckpoint(); return; }
      }
    };
    const finished = query.result().catch(() => undefined);
    const draining = consume(query, true).catch(() => undefined);
    if (ambiguous) {
      while (!(await stat(tickets).catch(() => undefined))?.size) await delay(10);
    } else await checkpoint;
    child.kill("SIGKILL");
    await Promise.all([exited, draining, finished]);
    await client.close().catch(() => {});
    if (cut === "approved") {
      await rm(journal, { recursive: true });
      await rename(journal + ".saved", journal);
    }
    if (structured) {
      const path = await journalPath(original.id);
      journal = path;
      const record = JSON.parse(await readFile(path, "utf8"));
      assert.equal(record.version, 2);
      assert.deepEqual(record.output_schema, outputSchema);
      assert.equal(record.max_output_retries, cut === "no-budget" ? undefined : 1);
      if (contractMismatch) {
        if (cut === "schema-mismatch") record.output_schema = { type: "string" };
        else record.max_output_retries++;
        await writeFile(path, JSON.stringify(record));
      }
    }
    if (cut === "legacy") await rm(await journalPath(original.id));
    if (cut === "mismatch") {
      const path = await journalPath(original.id);
      const evidence = JSON.parse(await readFile(path, "utf8"));
      evidence.calls[0].arguments.file_path = "different.txt";
      await writeFile(path, JSON.stringify(evidence));
    }
    const interruptedApprovals = approvals;
    if (["awaiting","approved","twice","legacy","mismatch"].includes(cut)) assert.equal((await stat(proof)).atimeMs, before);
    if ((cut === "saved" && !savedWrite) || cut === "prefix-effect") {
      assert.notEqual((await stat(proof)).atimeMs, before);
      await utimes(proof, new Date(2000, 0), new Date());
    }
    if (cut === "approved") {
      // An intervening allow rule cannot consume the previous process's approval.
      await writeFile(join(config, "tool_permissions.json"), JSON.stringify({
        rules: [{ action: "read", resource: "*", effect: "allow" }],
      }));
    }
    const previousRequests = requests;
    client = await start();
    let session = await client.sessions.resume(original.id);
    if (contractMismatch) {
      await assert.rejects(session.toolRecovery(), /output contract does not match/);
      await assert.rejects(session.recoverToolTurn({ sessionId: original.id, turnId: query.turn.id,
        roundId: "altered", executionGeneration: 0 }), /output contract does not match/);
      assert.equal(requests, previousRequests);
      assert.equal((await stat(proof)).atimeMs, before);
      await client.close();
      console.log("native crash recovery (" + label + "): PASS");
      return;
    }
    if (cut === "legacy" || cut === "mismatch") {
      await assert.rejects(session.toolRecovery(), cut === "legacy" ? /no durable tool dispatch evidence/ : /arguments do not match/);
      assert.equal(previousRequests, requests);
      assert.equal((await stat(proof)).atimeMs, before);
      await client.close();
      console.log("native crash recovery (" + label + "): PASS");
      return;
    }
    let status = await session.toolRecovery();
    if (cut === "prefix") {
      if (prefixTool === "Delete") await assert.rejects(stat(tickets), { code: "ENOENT" });
      else assert.equal(await readFile(tickets, "utf8"), "ticket");
      assert.equal((await stat(proof)).atimeMs, before);
      if (fileMutation) await writeFile(tickets, "operator amendment");
      assert.deepEqual(status.awaitingApproval.map(call => call.toolCallId), ["read-proof"]);
      assert.equal(status.reconciliationRequired, null);
    }
    await assert.rejects(session.startTurn({ prompt: "Do not replace the unfinished turn" }), /requires recovery/);
    if (cut === "twice") {
      const old = status;
      const first = await session.recoverToolTurn(status);
      const interrupted = first.result().catch(() => undefined);
      const events = first[Symbol.asyncIterator]();
      for (;;) {
        const next = await events.next();
        assert.equal(next.done, false);
        if (next.value.type === "permission_request") break;
      }
      approvals++;
      child.kill("SIGKILL");
      await Promise.all([exited, interrupted]);
      await client.close().catch(() => {});
      client = await start();
      session = await client.sessions.resume(original.id);
      status = await session.toolRecovery();
      assert.equal(status.executionGeneration, old.executionGeneration + 1);
      await assert.rejects(session.recoverToolTurn(old), /stale/i);
    }
    await assert.rejects(session.recoverToolTurn({ ...status, roundId: "stale" }), /stale/i);
    assert.equal(status.turnId, query.turn.id);
    if (ambiguous) {
      assert.equal((await readFile(tickets, "utf8")).trim(), "ticket");
      assert.equal(status.reconciliationRequired.toolCallId, "native-call");
      await assert.rejects(session.recoverToolTurn(status), /reconcil/i);
      const wrong = { ...status.reconciliationRequired, toolCallId: "wrong" };
      await assert.rejects(session.reconcileToolResult(wrong, "confirmed ticket", false), /does not match/);
      await session.reconcileToolResult(status.reconciliationRequired, "confirmed ticket", false);
      await session.reconcileToolResult(status.reconciliationRequired, "confirmed ticket", false);
    }
    assert.equal(requests, previousRequests);
    const recovered = await session.recoverToolTurn(status);
    if (cut === "correction-exit") {
      const interrupted = recovered.result().catch(() => undefined);
      await correcting;
      child.kill("SIGKILL");
      await Promise.all([exited, interrupted]);
      await client.close().catch(() => {});
      client = await start();
      session = await client.sessions.resume(original.id);
      const beforeRecovery = requests;
      await assert.rejects(session.toolRecovery(), /no durable tool dispatch evidence/);
      await assert.rejects(session.recoverToolTurn(status), /no durable tool dispatch evidence/);
      assert.equal(requests, beforeRecovery);
      assert.equal(await readFile(tickets, "utf8"), "ticket");
      await client.close();
      console.log("native crash recovery (" + label + "): PASS");
      return;
    }
    if (cut === "cancel-correction") {
      await correcting;
      await recovered.cancel();
    }
    await consume(recovered, false);
    const result = await recovered.result();
    const expectedStatus = cut === "cancel-correction" ? "cancelled" : failedAnswer ? "failed" : "completed";
    assert.equal(result.status, expectedStatus, JSON.stringify(result));
    if (structured) {
      if (expectedStatus !== "completed") assert.equal(result.structuredOutput, undefined);
      else assert.deepEqual(result.structuredOutput, { tickets: 1 });
      assert.equal(result.usage?.totalTokens, 22 + (cut === "cancel-correction" ? 0 : 11 * expectedCorrections));
      const turn = JSON.parse(await readFile(join(dirname(journal), "turns", "turn-0000.json"), "utf8"));
      assert.equal(turn.turnId, query.turn.id);
      assert.equal(turn.status, failedAnswer ? "error" : expectedStatus);
      assert.equal(turn.tokenUsage?.totalTokens, result.usage.totalTokens);
    }
    assert.equal(result.turnId, query.turn.id);
    assert.equal(requests, previousRequests + 1 + expectedCorrections);
    assert.equal(approvals - interruptedApprovals, cut === "twice" ? 2 : ["awaiting","approved","prefix"].includes(cut) ? 1 : 0);
    if (ambiguous || savedWrite) assert.equal(await readFile(tickets, "utf8"), "ticket");
    else if (cut === "saved") assert.equal((await stat(proof)).atimeMs, before);
    else assert.notEqual((await stat(proof)).atimeMs, before);
    if (cut === "prefix-effect") assert.equal((await stat(proof)).atimeMs, before);
    if (cut === "prefix") assert.equal(await readFile(tickets, "utf8"), fileMutation ? "operator amendment" : "ticket");
    assert.equal(await session.toolRecovery(), null);
    await client.close();
    if (fault) throw fault;
    console.log("native crash recovery (" + label + "): PASS");
  }
  try {
    await Promise.race([check(), deadline]);
  } finally {
    clearTimeout(timer);
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    server.closeAllConnections();
    server.close();
    await rm(root, {recursive: true, force: true});
  }
}
