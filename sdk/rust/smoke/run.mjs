// Run from the independent consumer directory after building its binary.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binary = resolve(process.argv[2]);
const root = await mkdtemp(join(tmpdir(), "openbitfun-export-smoke-"));
const workspace = join(root, "workspace");
const proof = join(workspace, "proof.txt");
const marker = randomUUID();
const ticket = randomUUID();
const callId = "export-read";
await mkdir(workspace);
await writeFile(proof, marker);

let mode, requests, fault, stopAfterCheckpoint, batch;
function typedReply(body) {
  ++requests;
  const prompt = body.messages.findLast(m => m.role === "user")?.content;
  if (prompt === "plain") {
    assert.equal(body.response_format, undefined);
    return [{ content: "plain reply" }, "stop"];
  }
  const format = body.response_format;
  assert.equal(format.type, "json_schema");
  const schema = format.json_schema.schema;
  assert.equal(schema.properties.finding.$ref, "#/$defs/Finding");
  assert.equal(schema.$defs.Finding.properties.line.minimum, 2);
  if (mode === "typed-recover-correct" && requests === 2) {
    assert.equal(body.tools?.length ?? 0, 0);
    assert.ok(body.messages.some(m => m.role === "tool" && m.tool_call_id === callId));
    return [{ content: '{"finding":{"line":4}}' }, "stop"];
  }
  assert.ok(body.tools.some(t => t.function.name === "Read"));
  if (prompt === "typed-batch") {
    const result = body.messages.at(-1);
    if (result.role !== "tool") {
      assert.equal(mode, "typed-crash");
      return [{ content: "I will record the ticket.", tool_calls: [{ index: 0, id: callId, type: "function",
        function: { name: "record_ticket", arguments: JSON.stringify({ ticket }) } }] }, "tool_calls"];
    }
    assert.equal(result.tool_call_id, callId);
    assert.ok(result.content.includes(ticket));
    stopAfterCheckpoint?.();
    if (mode === "typed-recover-correct") return [{ content: '{"finding":{"line":3}}' }, "stop"];
  }
  if (prompt === "duplicate-field") return [{ content: '{"finding":{"line":2,"line":4}}' }, "stop"];
  if (prompt === "invalid-json") return [{ content: "not JSON" }, "stop"];
  const lines = { "schema-mismatch": 0, "decode-error": 3, valid: 4, partial: 4, "typed-batch": 4 };
  assert.ok(Object.hasOwn(lines, prompt), prompt);
  return [{ content: JSON.stringify({ finding: { line: lines[prompt] } }) }, prompt === "partial" ? "length" : "stop"];
}

function modelReply(body) {
  assert.equal(body.model, "local-fixture");
  if (mode.startsWith("typed-")) return typedReply(body);
  if (mode.startsWith("custom-")) {
    const tool = body.tools.find(t => t.function.name === "record_ticket");
    assert.deepEqual(tool.function.parameters.required, ["ticket"]);
    assert.ok(body.messages.some(m => m.role === "system" && m.content === "Handle a support ticket."));
    if (++requests === 1 && !["custom-resume", "custom-recover"].includes(mode)) {
      const args = { ticket: mode === "custom-invalid" ? 42 : ticket };
      const ids = batch ? [callId, "second-ticket"] : [callId];
      return [{ role: "assistant", tool_calls: ids.map((id, index) => ({
        index, id, type: "function", function: { name: "record_ticket", arguments: JSON.stringify(args) },
      })) }, "tool_calls"];
    }
    if (batch) {
      assert.deepEqual(body.messages.filter(m => m.role === "tool").map(m => m.tool_call_id), [callId, "second-ticket"]);
    }
    const result = body.messages.find(m => m.role === "tool" && m.tool_call_id === callId);
    assert.ok(result);
    if (stopAfterCheckpoint) stopAfterCheckpoint();
    if (mode === "custom-reject") assert.match(result.content, /record_ticket rejected/);
    else if (mode === "custom-invalid") assert.match(result.content, /invalid type/);
    else assert.ok(result.content.includes(`recorded ${ticket}`));
    return [{ role: "assistant", content: `verified ${mode}` }, "stop"];
  }
  if (++requests === 1 && mode !== "resume") {
    assert.ok(body.tools.some(tool => tool.function.name === "Read"));
    assert.ok(!JSON.stringify(body.messages).includes(marker));
    const call = {
      index: 0, id: callId, type: "function",
      function: { name: "Read", arguments: JSON.stringify({ file_path: "proof.txt" }) },
    };
    return [{ role: "assistant", tool_calls: [call] }, "tool_calls"];
  }
  assert.equal(requests, mode === "resume" ? 1 : 2);
  const result = body.messages.find(m => m.role === "tool" && m.tool_call_id === callId);
  assert.ok(result, "missing correlated tool result");
  assert.equal(JSON.stringify(result.content).includes(marker), mode !== "reject");
  if (mode === "reject") assert.match(JSON.stringify(result.content), /Read rejected/);
  return [{ role: "assistant", content: `verified ${mode}` }, "stop"];
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, "/v1/chat/completions");
    let wire = "";
    for await (const chunk of req) wire += chunk;
    const [delta, finish] = modelReply(JSON.parse(wire));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunks = [];
    if (mode === "custom-allow" && requests === 1) chunks.push([{ reasoning_content: "fixture reasoning" }, null]);
    for (const [part, reason] of [...chunks, [delta, null], [{}, finish]]) {
      const chunk = {
        id: "reply", object: "chat.completion.chunk", model: "local-fixture",
        choices: [{ index: 0, delta: part, finish_reason: reason }],
      };
      if ((mode.startsWith("custom-") || mode.startsWith("typed-")) && reason) {
        chunk.usage = { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 };
      }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  } catch (error) {
    fault = error;
    res.writeHead(500);
    res.end(String(error));
  }
});

function runConsumer(config) {
  const child = spawn(binary, [], {
    cwd: workspace, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, OPENBITFUN_USER_ROOT: root, HOME: root, USERPROFILE: root },
  });
  return new Promise((resolve, reject) => {
    if (config.cut === "saved") stopAfterCheckpoint = () => child.kill("SIGKILL");
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      stopAfterCheckpoint = undefined;
      if (config.cut === "saved" && signal === "SIGKILL" && !fault) resolve("crashed");
      else if (fault) reject(fault);
      else if (config.cut && code === 86) resolve("crashed");
      else if (code === 0) resolve(stdout);
      else reject(new Error(stderr || `exit ${code}/${signal}`));
    });
    child.stdin.end(JSON.stringify(config));
  });
}

// Pass a built product host as argv[3] when running from the product checkout.
async function checkProductHandoff(data, model, sessionId, interrupted) {
  if (!process.argv[3]) return;
  Object.assign(process.env, {
    OPENBITFUN_HOME: data, OPENBITFUN_E2E_HOME: data,
    OPENBITFUN_USER_ROOT: root, OPENBITFUN_E2E_USER_ROOT: root,
    OPENBITFUN_E2E_STORAGE_GUARD: "1", HOME: data, USERPROFILE: data,
    APPDATA: root, XDG_CONFIG_HOME: root,
  });
  const { AgentClient } = await import("../../typescript/dist/sdk/typescript/src/index.js");
  const client = await AgentClient.start({
    cwd: workspace, hostPath: resolve(process.argv[3]),
    model: { provider: "openai", model: model.model, baseUrl: model.base_url, apiKey: model.api_key },
  });
  try {
    if (interrupted) {
      await assert.rejects(client.sessions.resume(sessionId), error => {
        assert.match(error.message, /requires tool recovery in the originating embedded application/);
        assert.equal(error.code, "action_required");
        return true;
      });
    } else {
      assert.equal((await client.sessions.resume(sessionId)).id, sessionId);
    }
  } finally {
    await client.close();
  }
}

try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  const model = {
    name: "local-fixture", model: "local-fixture", format: "openai",
    base_url: url, request_url: url + "/chat/completions", api_key: "local-fixture",
    context_window: 65536, inline_think_in_text: false, skip_ssl_verify: false,
  };
  let previous;
  for (mode of ["allow", "resume", "reject", "cancel"]) {
    requests = 0;
    // The positive control checks that this volume records reads. Backdating
    // only atime also works on relatime mounts. No fixture code reads the file.
    await utimes(proof, new Date("2000-01-01"), new Date());
    const before = (await stat(proof)).atimeMs;
    const reply = JSON.parse(await runConsumer({
      model, workspace, data: join(root, "data"), mode,
      restore: mode === "resume" ? previous : null,
    }));
    assert.equal(reply.usage, null);
    const accessed = (await stat(proof)).atimeMs !== before;
    assert.equal(accessed, mode === "allow", "unexpected file access or unavailable access timestamps");
    assert.equal(reply.asked, mode === "resume" ? 0 : 1);
    assert.equal(reply.answer, mode === "cancel" ? "" : `verified ${mode}`);
    assert.equal(requests, ["resume", "cancel"].includes(mode) ? 1 : 2);
    if (mode === "allow") previous = reply.session;
    if (mode === "resume") assert.equal(reply.session, previous);
    console.log(`export consumer (${mode}): PASS`);
  }
  await runConsumer({ model, workspace, data: join(root, "injected-data"), mode: "injected" });
  console.log("export consumer (injected model and settlement failures): PASS");
  await runConsumer({ model, workspace, data: join(root, "handle-data"), mode: "handle" });
  console.log("export consumer (turn handle isolation, cancellation, argument snapshots and lag): PASS");
  const ticketLog = join(workspace, "ticket-log");
  await writeFile(ticketLog, "");
  mode = "typed-suite";
  requests = 0;
  const typedData = join(root, mode);
  const typedSession = (await runConsumer({ model, workspace, data: typedData, mode })).trim();
  assert.equal(requests, 7);
  const [project] = await readdir(join(typedData, "projects"));
  const turns = join(typedData, "projects", project, "sessions", typedSession, "turns");
  const statuses = [];
  for (const file of (await readdir(turns)).sort()) {
    statuses.push(JSON.parse(await readFile(join(turns, file), "utf8")).status);
  }
  assert.deepEqual(statuses, ["error", "error", "error", "error", "error", "completed", "completed"]);
  console.log("export consumer (typed JSON, schema, deserialization, truncation and durable outcomes): PASS");
  for (const cut of ["awaiting", "after-effect", "saved"]) {
    mode = "typed-crash";
    requests = 0;
    const data = join(root, "typed-" + cut);
    await writeFile(ticketLog, "");
    assert.equal(await runConsumer({ model, workspace, data, mode, ticket, cut }), "crashed");
    const restore = await readFile(join(workspace, "crash-session"), "utf8");
    assert.equal(await readFile(ticketLog, "utf8"), cut === "awaiting" ? "" : `${callId} ${ticket}\n`);
    const [project] = await readdir(join(data, "projects"));
    const journal = join(data, "projects", project, "sessions", restore, "embedded-tool-round.json");
    const bytes = await readFile(journal);
    const record = JSON.parse(bytes);
    assert.equal(record.version, 2);
    assert.equal(record.output_schema.properties.finding.$ref, "#/$defs/Finding");
    if (cut === "awaiting") {
      delete record.output_schema;
      await writeFile(journal, JSON.stringify(record));
      await assert.rejects(runConsumer({ model, workspace, data, mode: "typed-recover", ticket, restore }),
        /unsupported tool recovery version/);
      await writeFile(journal, bytes);
      assert.equal(await readFile(ticketLog, "utf8"), "");
    }
    await checkProductHandoff(data, model, restore, true);
    mode = cut === "saved" ? "typed-recover-correct" : "typed-recover";
    requests = 0;
    const approvals = await runConsumer({ model, workspace, data, mode, ticket, restore });
    assert.equal(Number(approvals.trim()), cut === "awaiting" ? 1 : 0);
    assert.equal(requests, cut === "saved" ? 2 : 1);
    assert.equal(await readFile(ticketLog, "utf8"), `${callId} ${ticket}\n`);
    await checkProductHandoff(data, model, restore, false);
    console.log(`export consumer (typed tool recovery: ${cut}): PASS`);
  }
  await writeFile(ticketLog, "");
  let firstTurn;
  for (mode of ["custom-reject", "custom-cancel", "custom-invalid", "custom-allow", "custom-resume"]) {
    requests = 0;
    const resume = mode === "custom-resume";
    const reply = JSON.parse(await runConsumer({
      model, workspace, data: join(root, "data"), mode, ticket: mode === "custom-invalid" ? 42 : ticket,
      restore: resume ? previous : null,
    }));
    const executed = mode === "custom-allow" || resume;
    assert.equal(await readFile(ticketLog, "utf8"), executed ? `${callId} ${ticket}\n` : "");
    assert.equal(reply.asked, resume || mode === "custom-invalid" ? 0 : 1);
    assert.equal(reply.answer, mode === "custom-cancel" ? "" : `verified ${mode}`);
    assert.equal(requests, resume || mode === "custom-cancel" ? 1 : 2);
    assert.equal(reply.usage.total_tokens, requests * 11);
    if (mode === "custom-allow") {
      assert.ok(reply.trace.includes("thinking-end"));
      assert.deepEqual(reply.trace.filter(x => x !== "thinking-end"),
        ["thinking", "detected", "arguments", "asked", "resolved", "started", "progress", "completed", "text"]);
    }
    if (mode === "custom-reject") assert.deepEqual(reply.trace,
      ["detected", "arguments", "asked", "resolved", "rejected", "text"]);
    if (mode === "custom-allow") { previous = reply.session; firstTurn = reply.turn; }
    if (resume) { assert.equal(reply.session, previous); assert.notEqual(reply.turn, firstTurn); }
    console.log(`export consumer (${mode}): PASS`);
  }
  for (const cut of ["awaiting", "approved", "after-effect", "saved", "prefix"]) {
    batch = cut === "prefix";
    await writeFile(ticketLog, "");
    mode = "custom-crash";
    requests = 0;
    const data = join(root, cut);
    assert.equal(await runConsumer({model, workspace, data, mode, ticket, cut}), "crashed");
    const restore = await readFile(join(workspace, "crash-session"), "utf8");
    assert.equal(await readFile(ticketLog, "utf8"), ["after-effect", "saved", "prefix"].includes(cut) ? `${callId} ${ticket}\n` : "");
    if (cut === "after-effect") {
      // Older sessions have no dispatch evidence. Corrupt or missing evidence
      // must never authorize another execution.
      const projects = join(data, "projects");
      const [project] = await readdir(projects);
      const journal = join(projects, project, "sessions", restore, "embedded-tool-round.json");
      const bytes = await readFile(journal);
      await rm(journal);
      const config = {model, workspace, data, mode: "custom-recover", ticket, restore};
      await assert.rejects(runConsumer(config), /interrupted turn requiring recovery/);
      const mismatch = JSON.parse(bytes);
      mismatch.calls[0].arguments.ticket = "different ticket";
      await writeFile(journal, JSON.stringify(mismatch));
      await assert.rejects(runConsumer(config), /tool recovery arguments do not match/);
      await writeFile(journal, bytes);
      assert.equal(await readFile(ticketLog, "utf8"), `${callId} ${ticket}\n`);
    }
    await checkProductHandoff(data, model, restore, true);
    mode = "custom-recover";
    requests = 0;
    const reply = JSON.parse(await runConsumer({model, workspace, data, mode, ticket, restore, interruption: cut, expected_call: batch ? "second-ticket" : callId}));
    assert.equal(reply.usage.total_tokens, 22);
    assert.equal(requests, 1);
    assert.equal(reply.asked, ["awaiting", "approved", "prefix"].includes(cut) ? 1 : 0);
    assert.equal(reply.answer, "verified custom-recover");
    assert.equal(reply.trace.filter(e => e === "started").length, reply.asked);
    assert.equal(reply.trace.filter(e => e === "recorded").length, ["saved", "after-effect", "prefix"].includes(cut) ? 1 : 0);
    const expected = `${callId} ${ticket}\n` + (batch ? `second-ticket ${ticket}\n` : "");
    assert.equal(await readFile(ticketLog, "utf8"), expected);
    await checkProductHandoff(data, model, restore, false);
    console.log(`export consumer (crash recovery: ${cut}): PASS`);
  }
} finally {
  server.close();
  await rm(root, { recursive: true, force: true });
}
