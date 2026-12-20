import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Two background children share a parent Turn. One settles before every crash.
export function createChildScenario(cut) {
  const childEffect = cut === "child-effect";
  const childRuns = { finished: 0, held: 0, launch: 0, wait: 0 };
  function modelReply(body) {
    const user = body.messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content)).join(" ");
    const results = body.messages.filter(m => m.role === "tool");
    const call = (index, id, name, args) => ({ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } });
    const calls = (...tool_calls) => ({ role: "assistant", tool_calls });
    if (user.includes("FINISHED_BRANCH")) {
      childRuns.finished++;
      return { role: "assistant", content: "Completed sibling evidence" };
    }
    if (user.includes("HELD_BRANCH")) {
      if (results.some(m => ["branch-read", "branch-write"].includes(m.tool_call_id))) {
        assert.match(JSON.stringify(results.at(-1).content), childEffect ? /verified child ticket/ : /unique proof/);
        return { role: "assistant", content: "Recovered sibling evidence" };
      }
      childRuns.held++;
      if (childEffect) return calls(call(0, "branch-write", "ExecCommand", {
        cmd: "node -e \"require('node:fs').appendFileSync('tickets','ticket'); setTimeout(()=>{},8000)\"", yield_time_ms: 10000,
      }));
      return calls(call(0, "branch-read", "Read", { file_path: "proof.txt" }));
    }
    const waited = results.find(m => m.tool_call_id === "join");
    if (waited) {
      assert.match(JSON.stringify(waited.content), /Completed sibling evidence/);
      assert.match(JSON.stringify(waited.content), /Recovered sibling evidence/);
      return { role: "assistant", content: "Both siblings completed" };
    }
    if (results.some(m => m.tool_call_id === "fork-held")) {
      childRuns.wait++;
      return calls(call(0, "join", "AgentWait", {}));
    }
    childRuns.launch++;
    return calls(call(0, "spawn-done", "AgentSpawn", { agent_id: "finished", agent_type: "GeneralPurpose", model_id: "inherit", prompt: "FINISHED_BRANCH" }),
      call(1, "fork-held", "AgentFork", { agent_id: "held", prompt: "HELD_BRANCH" }));
  }

  async function verify({ query, originalId, tickets, journalPath, restart }) {
    let heldPermission, approvals = 0;
    let stopAtCheckpoint;
    const checkpoint = new Promise(resolve => { stopAtCheckpoint = resolve; });
    const observe = async (query, beforeCrash) => {
      const iterator = query[Symbol.asyncIterator]();
      for (;;) {
        const { done, value } = await iterator.next();
        if (done) return;
        if (value.type !== "permission_request") continue;
        if (value.toolCallId === "branch-read" && beforeCrash) {
          heldPermission = value.requestId;
          stopAtCheckpoint();
          continue;
        }
        if (value.toolCallId === "branch-read") {
          assert.notEqual(value.requestId, heldPermission);
          approvals++;
        }
        await query.respondPermission(value.requestId, { decision: "allow_once" });
      }
    };
    const drain = observe(query, true).catch(() => {});
    const done = query.result().catch(() => {});
    if (childEffect) {
      while (!(await stat(tickets).catch(() => undefined))?.size) await delay(10);
    } else await checkpoint;
    // The parent must already be waiting and its other child durably completed.
    const dir = dirname(await journalPath(originalId));
    let childTurnPath, childTurn;
    for (;;) {
      const journal = JSON.parse(await readFile(join(dir, "native-tool-round.json"), "utf8"));
      const siblings = (await readdir(dirname(dir))).filter(id => id !== originalId);
      const turns = await Promise.all(siblings.map(async id => {
        const path = join(dirname(dir), id, "turns", "turn-0000.json");
        return [path, await readFile(path, "utf8").then(JSON.parse).catch(() => null)];
      }));
      if (journal.calls[0].tool_id === "join" && turns.some(([,t]) => t?.status === "completed")) {
        [childTurnPath, childTurn] = turns.find(([,t]) => t?.status === "inprogress") ?? [];
        if (childTurn) break;
      }
      await delay(15);
    }
    let session = await restart();
    await Promise.all([drain, done]);
    let evidence = await session.toolRecovery();
    if (childEffect) {
      const uncertain = evidence.reconciliationRequired;
      assert.equal(uncertain.toolCallId, "branch-write");
      assert.equal(uncertain.turnId, childTurn.turnId);
      assert.notEqual(uncertain.sessionId, originalId);
      await assert.rejects(session.recoverToolTurn(evidence), /reconcil/i);
      await assert.rejects(session.reconcileToolResult({ ...uncertain, sessionId: "unrelated" }, "invalid", false));
      assert.equal(await readFile(tickets, "utf8"), "ticket");
      await session.reconcileToolResult(uncertain, "verified child ticket", false);
      evidence = await session.reconcileToolResult(uncertain, "verified child ticket", false);
    }
    assert.equal(evidence.reconciliationRequired, null);
    assert.deepEqual(evidence.awaitingApproval.map(c => c.toolCallId), childEffect ? ["join"] : ["join", "branch-read"]);
    if (cut === "children-twice") {
      const first = await session.recoverToolTurn(evidence);
      const stopped = first.result().catch(() => {});
      const events = first[Symbol.asyncIterator]();
      for (;;) {
        const { value, done } = await events.next();
        assert.equal(done, false);
        if (value.type !== "permission_request") continue;
        if (value.toolCallId === "branch-read") {
          assert.notEqual(value.requestId, heldPermission);
          heldPermission = value.requestId;
          break;
        }
        await first.respondPermission(value.requestId, { decision: "allow_once" });
      }
      session = await restart();
      await stopped;
      await assert.rejects(session.recoverToolTurn(evidence), /stale/i);
      evidence = await session.toolRecovery();
    }
    const resumed = await session.recoverToolTurn(evidence);
    await observe(resumed, false);
    assert.equal((await resumed.result()).status, "completed");
    const settledChild = JSON.parse(await readFile(childTurnPath, "utf8"));
    assert.equal(settledChild.turnId, childTurn.turnId);
    assert.equal(settledChild.status, "completed");
    assert.equal(approvals, childEffect ? 0 : 1);
    if (childEffect) assert.equal(await readFile(tickets, "utf8"), "ticket");
    assert.deepEqual(childRuns, { finished: 1, held: 1, launch: 1, wait: 1 });
    assert.equal(await session.toolRecovery(), null);
  }

  return { modelReply, verify };
}
