// Live session title synchronization across workbench tabs, header, and sidebar:
// - stale in-flight `fleet_navigator` snapshots or late `agentic://session-created`
//   events never revert a generated title back to "新会话";
// - background session tabs and peer-device sessions update immediately on
//   `session_title_generated`;
// - non-fleet in-flight session catalog reads cannot revert a generated title.

import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const ZH_LOCALE_STORAGE = { "openbitfun.nsh.locale.v1": "zh-CN" };
const ENTRY = { protocol: 1, cursorState: {}, deviceId: "dev-a" };

function fleetNav(
  revision: number,
  devASessions: Array<Record<string, unknown>>,
  devBSessions: Array<Record<string, unknown>>,
) {
  return {
    revision,
    full: true,
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "workspace-1",
            name: "openbitfun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: devASessions,
          },
        ],
        { isClientDevice: true },
      ),
      fleetDeviceRow(
        "dev-b",
        "linux-box",
        [
          {
            workspaceId: "workspace-2",
            name: "infra",
            rootPath: "/srv/infra",
            sessions: devBSessions,
          },
        ],
        { hostKind: "cli" },
      ),
    ],
  };
}

test("fleet mode: stale fleet_navigator and late session-created never revert a generated title back to 新会话", async () => {
  let navRevision = 2;
  let seq = 10;
  let currentNav = fleetNav(
    navRevision,
    [fleetSessionRow("dev-a", "workspace-1", "session-1", "已有会话")],
    [fleetSessionRow("dev-b", "workspace-2", "peer-session-1", "新会话")],
  );
  let holdNextNavigator = false;
  let heldNavigatorReply: { id: unknown; result: unknown } | null = null;
  let createdId = "";

  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-1",
        sessionName: "已有会话",
        workspaceId: "workspace-1",
        lastActiveAt: 1763519300000,
        messageCount: 1,
        status: "active",
        agentType: "Standard",
      },
    ],
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string };
    if (args.action === "create_session") {
      const reply = baseInvoke(data) as { ok: boolean; value?: { sessionId?: string; sessionName?: string } };
      createdId = reply.value?.sessionId ?? "";
      navRevision += 1;
      currentNav = fleetNav(
        navRevision,
        [
          fleetSessionRow("dev-a", "workspace-1", createdId, "新会话"),
          fleetSessionRow("dev-a", "workspace-1", "session-1", "已有会话"),
        ],
        [fleetSessionRow("dev-b", "workspace-2", "peer-session-1", "新会话")],
      );
      holdNextNavigator = true;
      return reply;
    }
    return baseInvoke(data);
  };

  const host = fleetObpHost(backend, { fleet: ENTRY, navigator: currentNav });
  const baseObpSend = host.handlers["openbitfun.obpSend"]!;
  host.handlers["openbitfun.obpSend"] = (data: unknown) => {
    const frame = JSON.parse((data as { frame: string }).frame) as {
      id?: unknown;
      method?: string;
      params?: { command?: string };
    };
    if (frame.method === "call" && frame.params?.command === "fleet_navigator") {
      if (holdNextNavigator) {
        holdNextNavigator = false;
        heldNavigatorReply = { id: frame.id, result: currentNav };
        return [];
      }
      return [JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: currentNav })];
    }
    return baseObpSend(data);
  };

  const app = await open("./fixtures/obpApp.tsx", {
    ...DESKTOP,
    storage: ZH_LOCALE_STORAGE,
    host: { handlers: host.handlers },
  });

  const pushEvent = (origin: string, event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.obpFrames", [
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { seq: ++seq, origin, event, payload },
      }),
    ]);

  await app.waitFor("id:sidebar-session-session-1");
  await app.press("id:sidebar-session-session-1");
  await app.waitFor("text:已有会话");

  // Create a new session ("新会话") while the follow-up `fleet_navigator` read
  // stays in flight with the stale pre-title snapshot.
  await app.hover("id:sidebar-workspace-row-workspace-1");
  await app.press("label:sidebar-new-session-workspace-1");
  await app.waitUntil(() => Boolean(createdId) && heldNavigatorReply !== null);
  await app.waitFor(`id:workbench-session-dev-a/${createdId}`);
  expect(app.shows(`id:workbench-session-dev-a/${createdId} >> text:新会话`)).toBe(true);

  // Title auto-generation finishes and emits `session_title_generated` before
  // the in-flight `fleet_navigator` resolves.
  await pushEvent("dev-a", "session_title_generated", {
    sessionId: createdId,
    title: "排查标题残留问题",
    method: "ai",
    timestamp: Date.now(),
  });
  await app.waitFor(`id:workbench-session-dev-a/${createdId} >> text:排查标题残留问题`);
  expect(app.shows(`id:workbench-session-dev-a/${createdId} >> text:新会话`)).toBe(false);

  // Release the stale in-flight `fleet_navigator` (carrying title: "新会话")
  // and deliver a late `agentic://session-created` (also carrying "新会话").
  const pendingReply = heldNavigatorReply!;
  await app.host.send("openbitfun.obpFrames", [
    JSON.stringify({ jsonrpc: "2.0", id: pendingReply.id, result: pendingReply.result }),
  ]);
  await pushEvent("dev-a", "agentic://session-created", {
    sessionId: createdId,
    sessionName: "新会话",
    workspaceId: "workspace-1",
    agentType: "Standard",
  });

  // Both sidebar and active workbench tab keep the generated title without reverting.
  await app.waitFor(`id:sidebar-session-${createdId} >> text:排查标题残留问题`);
  expect(app.shows(`id:sidebar-session-${createdId} >> text:新会话`)).toBe(false);
  expect(app.shows(`id:workbench-session-dev-a/${createdId} >> text:排查标题残留问题`)).toBe(true);
  expect(app.shows(`id:workbench-session-dev-a/${createdId} >> text:新会话`)).toBe(false);
});

test("fleet mode: background workbench tab and peer-device session update on session_title_generated", async () => {
  let seq = 10;
  const nav = fleetNav(
    2,
    [
      fleetSessionRow("dev-a", "workspace-1", "session-1", "已有会话"),
      fleetSessionRow("dev-a", "workspace-1", "session-2", "新会话"),
    ],
    [fleetSessionRow("dev-b", "workspace-2", "peer-session-1", "新会话")],
  );
  const backend = createBackend();
  const host = fleetObpHost(backend, { fleet: ENTRY, navigator: nav });

  const app = await open("./fixtures/obpApp.tsx", {
    ...DESKTOP,
    storage: ZH_LOCALE_STORAGE,
    host: { handlers: host.handlers },
  });

  const pushEvent = (origin: string, event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.obpFrames", [
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { seq: ++seq, origin, event, payload },
      }),
    ]);

  await app.waitFor("id:sidebar-session-session-2");
  await app.press("id:sidebar-session-session-2");
  await app.press("id:sidebar-session-session-1");
  await app.waitFor("id:workbench-session-dev-a/session-1");
  await app.waitFor("id:workbench-session-dev-a/session-2 >> text:新会话");

  // Emit `session_title_generated` for the inactive background tab on dev-a
  // AND for a session on peer device dev-b while dev-a is the active device context.
  await pushEvent("dev-a", "session_title_generated", {
    sessionId: "session-2",
    title: "后台标签新标题",
    method: "ai",
    timestamp: Date.now(),
  });
  await pushEvent("dev-b", "session_title_generated", {
    sessionId: "peer-session-1",
    title: "远端设备新标题",
    method: "ai",
    timestamp: Date.now(),
  });

  await app.waitFor("id:workbench-session-dev-a/session-2 >> text:后台标签新标题");
  expect(app.shows("id:workbench-session-dev-a/session-2 >> text:新会话")).toBe(false);
  await app.waitFor("id:sidebar-session-session-2 >> text:后台标签新标题");

  await app.waitFor("id:sidebar-session-peer-session-1 >> text:远端设备新标题");
  expect(app.shows("id:sidebar-session-peer-session-1 >> text:新会话")).toBe(false);

  // Opening the peer-device session shows its generated title in the workbench tab, not "新会话".
  await app.press("id:sidebar-session-peer-session-1");
  await app.waitFor("id:workbench-session-dev-b/peer-session-1 >> text:远端设备新标题");
  expect(app.shows("id:workbench-session-dev-b/peer-session-1 >> text:新会话")).toBe(false);
});

test("non-fleet mode: in-flight list_persisted_sessions_page never reverts a live generated title", async () => {
  let seq = 10;
  let holdNextList = false;
  let heldListFrame: string | null = null;
  let createdId = "";

  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-1",
        sessionName: "已有会话",
        workspaceId: "workspace-1",
        lastActiveAt: 1763519300000,
        messageCount: 1,
        status: "active",
        agentType: "Standard",
      },
    ],
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string };
    if (args.action === "create_session") {
      const reply = baseInvoke(data) as { ok: boolean; value?: { sessionId?: string } };
      createdId = reply.value?.sessionId ?? "";
      holdNextList = true;
      return reply;
    }
    return baseInvoke(data);
  };

  const host = fleetObpHost(backend, { fleet: null });
  const baseObpSend = host.handlers["openbitfun.obpSend"]!;
  host.handlers["openbitfun.obpSend"] = (data: unknown) => {
    const frame = JSON.parse((data as { frame: string }).frame) as {
      method?: string;
      params?: { command?: string };
    };
    if (frame.method === "call" && frame.params?.command === "list_persisted_sessions_page" && holdNextList) {
      holdNextList = false;
      const replies = baseObpSend(data) as string[];
      heldListFrame = replies[0] ?? null;
      return [];
    }
    return baseObpSend(data);
  };

  const app = await open("./fixtures/obpApp.tsx", {
    ...DESKTOP,
    storage: ZH_LOCALE_STORAGE,
    host: { handlers: host.handlers },
  });

  await app.waitFor("id:sidebar-session-session-1");
  await app.press("id:sidebar-session-session-1");
  await app.hover("id:sidebar-workspace-row-workspace-1");
  await app.press("label:sidebar-new-session-workspace-1");
  await app.waitUntil(() => Boolean(createdId) && heldListFrame !== null);
  await app.waitFor(`id:workbench-session-/${createdId} >> text:新会话`);

  await app.host.send("openbitfun.obpFrames", [
    JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: {
        seq: ++seq,
        event: "session_title_generated",
        payload: { sessionId: createdId, title: "单机模式新标题", method: "ai", timestamp: Date.now() },
      },
    }),
  ]);
  await app.waitFor(`id:workbench-session-/${createdId} >> text:单机模式新标题`);

  // Release the stale in-flight `list_persisted_sessions_page` response carrying "新会话".
  await app.host.send("openbitfun.obpFrames", [heldListFrame!]);
  await app.waitFor(`id:sidebar-session-${createdId} >> text:单机模式新标题`);
  expect(app.shows(`id:sidebar-session-${createdId} >> text:新会话`)).toBe(false);
  expect(app.shows(`id:workbench-session-/${createdId} >> text:单机模式新标题`)).toBe(true);
  expect(app.shows(`id:workbench-session-/${createdId} >> text:新会话`)).toBe(false);
});

test("hovering and pressing workbench-new-tab leaves no residual 新会话 tooltip or text after title updates", async () => {
  let seq = 10;
  let createdId = "";
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-1",
        sessionName: "已有会话",
        workspaceId: "workspace-1",
        lastActiveAt: 1763519300000,
        messageCount: 1,
        status: "active",
        agentType: "Standard",
      },
      {
        sessionId: "session-2",
        sessionName: "另一个会话",
        workspaceId: "workspace-1",
        lastActiveAt: 1763519200000,
        messageCount: 1,
        status: "active",
        agentType: "Standard",
      },
    ],
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string };
    if (args.action === "create_session") {
      const reply = baseInvoke(data) as { ok: boolean; value?: { sessionId?: string } };
      createdId = reply.value?.sessionId ?? "";
      return reply;
    }
    return baseInvoke(data);
  };
  const host = fleetObpHost(backend, { fleet: null });
  const app = await open("./fixtures/obpApp.tsx", {
    ...DESKTOP,
    storage: ZH_LOCALE_STORAGE,
    host: { handlers: host.handlers },
  });

  await app.waitFor("id:sidebar-session-session-1");
  await app.press("id:sidebar-session-session-1");
  await app.press("id:sidebar-session-session-2");
  await app.waitFor("id:workbench-new-tab");

  // Hover `+` until its "新会话" tooltip shows, then press `+` to create a new session.
  await app.hover("id:workbench-new-tab");
  await app.waitFor("text:新会话");
  await app.press("id:workbench-new-tab");
  await app.waitUntil(() => Boolean(createdId));
  await app.waitFor(`id:workbench-session-/${createdId} >> text:新会话`);

  // Auto-generate the title and verify zero residual "新会话" text remains anywhere on screen.
  await app.host.send("openbitfun.obpFrames", [
    JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: {
        seq: ++seq,
        event: "session_title_generated",
        payload: { sessionId: createdId, title: "自动生成的新标题", method: "ai", timestamp: Date.now() },
      },
    }),
  ]);
  await app.waitFor(`id:workbench-session-/${createdId} >> text:自动生成的新标题`);
  await new Promise(resolve => setTimeout(resolve, 550));
  expect(app.shows("text:新会话")).toBe(false);
});
