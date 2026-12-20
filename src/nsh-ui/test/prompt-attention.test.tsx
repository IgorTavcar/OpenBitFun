// Shared PromptAttention and `answerPrompt` routing across devices:
// runtime permission requests (`respond_permission`), AskUserQuestion prompts
// (`submit_user_answers`), Detached Dispatch permission/question mailboxes
// (`dispatch_target_answer`), card placement, and unanswerable prompts.
import { expect, open, test } from "nsh/test";
import type { FleetPrompt } from "../src/fleetTypes";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, type Backend } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const APP = "./fixtures/promptAttentionApp.tsx";

function navigator() {
  const device = (id: string, name: string, hostKind: string, session: string, title: string) =>
    fleetDeviceRow(
      id,
      name,
      [{ workspaceId: "ws-1", name: "openbitfun", rootPath: "/repo", sessions: [fleetSessionRow(id, "ws-1", session, title)] }],
      { hostKind },
    );
  return {
    revision: 3,
    full: true,
    devices: [
      device("dev-a", "mac-mini", "desktop", "s-a1", "Test release 1.2"),
      device("dev-b", "linux-box", "cli", "s-b1", "Fix lexer"),
      device("dev-c", "win-pc", "desktop", "s-c1", "Test on Windows"),
    ],
    removedDeviceIds: [],
    totals: { running: 1, waiting: 3, unread: 0 },
  };
}

function prompts(): { revision: number; prompts: FleetPrompt[] } {
  return {
    revision: 7,
    prompts: [
      {
        deviceId: "dev-a",
        workspaceId: "ws-1",
        sessionId: "s-a1",
        kind: "permission",
        promptId: "perm-1",
        revision: 1,
        title: "run_command",
        payload: { action: "run_command", resources: ["pnpm e2e"] },
        payloadTruncated: false,
        answerable: true,
      },
      {
        deviceId: "dev-b",
        workspaceId: "ws-1",
        sessionId: "s-b1",
        kind: "question",
        promptId: "tool-q1",
        revision: 1,
        title: "Which branch should I start from?",
        toolName: "AskUserQuestion",
        payload: {
          questions: [
            {
              question: "Which branch should I start from?",
              header: "Branch",
              multiSelect: false,
              options: [{ label: "main" }, { label: "release/1.2" }],
            },
          ],
        },
        payloadTruncated: false,
        answerable: true,
      },
      {
        deviceId: "dev-c",
        workspaceId: "ws-1",
        sessionId: "s-c1",
        kind: "permission",
        promptId: "perm-9",
        revision: 1,
        title: "execute",
        payload: { action: "execute", resources: ["cargo test --workspace"] },
        payloadTruncated: false,
        answerable: true,
        answerRoute: "dispatch",
        jobId: "job-7",
      },
    ],
  };
}

function withAnswers(backend: Backend): Backend {
  const original = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const action = (data as { action?: string }).action;
    if (action === "dispatch_target_answer") return { ok: true, value: { accepted: true } };
    if (action === "submit_user_answers") return { ok: true, value: null };
    if (action === "fleet_attention") return { ok: true, value: { revision: 1, groups: [], badge: 0 } };
    return original(data);
  };
  return backend;
}

function promptHost(customPrompts: { revision: number; prompts: FleetPrompt[] } = prompts()) {
  const backend = withAnswers(createBackend());
  return fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: navigator(),
    prompts: customPrompts,
  });
}

test("prompts from three devices route answers to the device that asked", async () => {
  const host = promptHost();
  const app = await open(APP, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("id:prompt-item-dev-a/perm-1");
  expect(app.shows("id:prompt-item-dev-a/perm-1 >> text:mac-mini")).toBe(true);
  expect(app.shows("id:prompt-item-dev-a/perm-1 >> text:Wants to run")).toBe(true);
  expect(app.shows("id:prompt-item-dev-a/perm-1 >> text:pnpm e2e")).toBe(true);
  expect(app.shows("id:prompt-item-dev-b/tool-q1 >> text:Which branch should I start from?")).toBe(true);

  await app.press("id:prompt-item-dev-a/perm-1 >> label:allow-once-perm-1");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "respond_permission"));
  const permission = host.fleetCalls.find(call => call.command === "respond_permission");
  expect(permission?.target).toBe("dev-a");
  expect(permission?.args).toEqual({ request: { requestId: "perm-1", reply: "once" } });
  await app.waitFor("id:prompt-item-dev-a/perm-1 >> text:Answered on mac-mini");

  await app.press("id:prompt-item-dev-b/tool-q1 >> label:release/1.2");
  expect(host.fleetCalls.some(call => call.command === "submit_user_answers")).toBe(false);
  await app.press("id:prompt-item-dev-b/tool-q1 >> id:question-send-tool-q1");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "submit_user_answers"));
  const question = host.fleetCalls.find(call => call.command === "submit_user_answers");
  expect(question?.target).toBe("dev-b");
  expect(question?.args).toEqual({ toolId: "tool-q1", answers: { "0": "release/1.2" }, sessionId: "s-b1" });

  await app.press("id:prompt-item-dev-c/perm-9 >> label:deny-perm-9");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "dispatch_target_answer"));
  const dispatch = host.fleetCalls.find(call => call.command === "dispatch_target_answer");
  expect(dispatch?.target).toBe("dev-c");
  expect(dispatch?.args).toEqual({ jobId: "job-7", requestId: "perm-9", reply: "reject" });
});

test("a Detached Dispatch job's question is answered through its job's question mailbox", async () => {
  const customPrompts = {
    revision: 8,
    prompts: [
      {
        deviceId: "dev-c",
        workspaceId: "ws-1",
        sessionId: "s-c1",
        kind: "question" as const,
        promptId: "tool-dq",
        revision: 1,
        title: "Which database?",
        toolName: "AskUserQuestion",
        payload: {
          questions: [
            {
              question: "Which database?",
              header: "Database",
              multiSelect: false,
              options: [{ label: "sqlite" }, { label: "postgres" }],
            },
          ],
        },
        payloadTruncated: false,
        answerable: true,
        answerRoute: "dispatch" as const,
        jobId: "job-q",
      },
    ],
  };
  const host = promptHost(customPrompts);
  const app = await open(APP, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("id:prompt-item-dev-c/tool-dq >> text:Which database?");
  await app.press("id:prompt-item-dev-c/tool-dq >> label:postgres");
  expect(host.fleetCalls.some(call => call.command === "dispatch_target_answer")).toBe(false);
  await app.press("id:prompt-item-dev-c/tool-dq >> id:question-send-tool-dq");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "dispatch_target_answer"));
  const answer = host.fleetCalls.find(call => call.command === "dispatch_target_answer");
  expect(answer?.target).toBe("dev-c");
  expect(answer?.args).toEqual({ jobId: "job-q", requestId: "tool-dq", answers: { "0": "postgres" } });
  expect(host.fleetCalls.some(call => call.command === "submit_user_answers")).toBe(false);
});

test("a job card draws the same prompt without its header and answers it the same way", async () => {
  const host = promptHost();
  const app = await open(APP, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("id:card-prompt");
  expect(app.shows("id:card-prompt >> text:win-pc")).toBe(false);
  expect(app.shows("id:card-prompt >> text:Wants to run")).toBe(true);
  expect(app.shows("id:card-prompt >> text:cargo test --workspace")).toBe(true);
  await app.press("id:card-prompt >> label:allow-always-perm-9");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "dispatch_target_answer"));
  expect(host.fleetCalls.find(call => call.command === "dispatch_target_answer")?.args).toEqual({
    jobId: "job-7",
    requestId: "perm-9",
    reply: "always",
  });
  await app.waitFor("id:prompt-item-dev-c/perm-9 >> text:Answered on win-pc");
});

test("an unanswerable prompt shows its reason and keeps only Open", async () => {
  const host = promptHost({
    revision: 9,
    prompts: [
      {
        deviceId: "dev-b",
        workspaceId: "ws-1",
        sessionId: "s-b1",
        kind: "permission",
        promptId: "perm-x",
        revision: 1,
        title: "write_file",
        payload: { action: "write_file", resources: ["src/lexer.rs", "src/token.rs"] },
        payloadTruncated: false,
        answerable: false,
        unanswerableReason: "linux-box needs an update to do this.",
      },
    ],
  });
  const app = await open(APP, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("id:prompt-item-dev-b/perm-x");
  expect(app.shows("id:prompt-item-dev-b/perm-x >> text:Can't answer here: linux-box needs an update to do this.")).toBe(true);
  expect(app.shows("id:prompt-item-dev-b/perm-x >> text:Allow once")).toBe(false);
  expect(app.shows("id:prompt-item-dev-b/perm-x >> label:Open")).toBe(true);
  expect(app.shows("id:prompt-item-dev-b/perm-x >> text:Wants to edit 2 files")).toBe(true);
});
