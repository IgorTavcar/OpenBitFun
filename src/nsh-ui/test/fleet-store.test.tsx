// The fleet store: the navigator and prompt views as the entry answers them,
// refreshed on `fleet://index-changed` / `fleet://prompts-changed` with
// `{sinceRevision}`. A delta replaces the changed devices by id; a delta that
// could change the backend's order (a new device, a state or name change) is
// followed by one full read. Nothing is sorted, merged or counted here.

import { expect, test } from "nsh/test";
import type { BackendConnection, BackendEvent } from "../src/backendConnection";
import { installBackendConnection } from "../src/bridge";
import {
  fleetDevices,
  fleetNavigator,
  fleetPromptList,
  fleetSessionOwner,
  fleetSessionRow as readFleetSessionRow,
  fleetTotals,
  fleetUnavailable,
  noteLiveSessionTitle,
  patchFleetSessionTitle,
  refreshFleetNavigator,
  refreshFleetPrompts,
  resetFleetStore,
  startFleetStore,
} from "../src/fleetStore";
import type { FleetHelloAnswer, FleetNavigator } from "../src/fleetTypes";
import { fleetDeviceRow, fleetSessionRow } from "./support";

type Answer = (command: string, request: Record<string, unknown>) => unknown;

interface ScriptedEntry extends BackendConnection {
  requests: Array<{ command: string; request: Record<string, unknown> }>;
  push(batch: BackendEvent[]): void;
}

function scriptedEntry(fleet: FleetHelloAnswer | null, answer: Answer): ScriptedEntry {
  const requests: ScriptedEntry["requests"] = [];
  const subscribers = new Set<(events: readonly BackendEvent[]) => void>();
  return {
    kind: "websocket",
    requests,
    async invoke(command, args) {
      const request = ((args ?? {}) as { request?: Record<string, unknown> }).request ?? {};
      requests.push({ command, request });
      return answer(command, request);
    },
    subscribe(onEvents) {
      subscribers.add(onEvents);
      return () => subscribers.delete(onEvents);
    },
    ready: async () => ({ version: "9.9.9", platform: "linux", dataDir: null, ...(fleet ? { fleet } : {}) }),
    state: () => "connected",
    error: () => "",
    lastSeq: () => null,
    fleet: () => fleet,
    push(batch) {
      for (const subscriber of [...subscribers]) subscriber(batch);
    },
  };
}

const ENTRY: FleetHelloAnswer = { protocol: 1, cursorState: {}, deviceId: "dev-a" };
const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

function device(id: string, name: string, sessions: string[], extra: Record<string, unknown> = {}) {
  return fleetDeviceRow(
    id,
    name,
    [{ workspaceId: "ws-1", name: "repo", rootPath: "/repo", sessions: sessions.map(s => fleetSessionRow(id, "ws-1", s, s)) }],
    extra,
  ) as unknown as FleetNavigator["devices"][number];
}

function view(revision: number, devices: FleetNavigator["devices"], full = true, removed: string[] = []): FleetNavigator {
  return { revision, full, devices, removedDeviceIds: removed, totals: { running: revision, waiting: 0, unread: 1 } };
}

function navigatorReads(entry: ScriptedEntry) {
  return entry.requests.filter(item => item.command === "fleet_navigator").map(item => item.request);
}

test("deltas replace changed devices in place and keep the backend's order and totals", async () => {
  // Answers by `sinceRevision`, the way the entry's projection does.
  const answers: Record<string, FleetNavigator> = {
    full: view(1, [
      device("dev-a", "Studio", ["s1"], { hostCapabilities: undefined }),
      device("dev-b", "builder", ["s2"], { hostCapabilities: ["model_routing_v1"] }),
      device("dev-c", "nas", []),
    ]),
    "1": view(2, [device("dev-b", "builder", ["s2", "s3"], { hostCapabilities: null })], false),
    "2": view(3, [], false, ["dev-c"]),
  };
  const entry = scriptedEntry(ENTRY, (command, request) => {
    if (command === "fleet_prompts") return { revision: 1, prompts: [] };
    if (command !== "fleet_navigator") return null;
    const since = request.sinceRevision;
    return answers[since === undefined ? "full" : String(since)] ?? view(Number(since), [], false);
  });
  installBackendConnection(entry);
  await entry.ready();
  resetFleetStore();
  startFleetStore();
  await refreshFleetNavigator({ full: true });
  expect(fleetDevices().map(item => item.deviceId)).toEqual(["dev-a", "dev-b", "dev-c"]);
  expect(fleetUnavailable()).toBe(null);
  expect(fleetDevices()[0]!.hostCapabilities).toEqual([]);
  expect(fleetDevices()[1]!.hostCapabilities).toEqual(["model_routing_v1"]);

  entry.requests.length = 0;
  entry.push([{ event: "fleet://index-changed", payload: { revision: 2, deviceIds: ["dev-b"] } }]);
  await tick();
  expect(navigatorReads(entry)).toEqual([{ sinceRevision: 1 }]);
  // dev-b was replaced where it stood; the totals are the delta's, not recounted.
  expect(fleetDevices().map(item => item.deviceId)).toEqual(["dev-a", "dev-b", "dev-c"]);
  expect(fleetDevices()[1]!.workspaces[0]!.sessions.map(item => item.sessionId)).toEqual(["s2", "s3"]);
  expect(fleetDevices()[1]!.hostCapabilities).toEqual([]);
  expect(fleetTotals()).toEqual({ running: 2, waiting: 0, unread: 1 });
  expect(fleetNavigator()?.revision).toBe(2);
  expect(fleetSessionOwner("s3")).toBe("dev-b");

  // A removal drops the device.
  entry.push([{ event: "fleet://index-changed", payload: { revision: 3, deviceIds: ["dev-c"] } }]);
  await tick();
  expect(fleetDevices().map(item => item.deviceId)).toEqual(["dev-a", "dev-b"]);

  // A hint for a revision already held is not read again.
  entry.requests.length = 0;
  entry.push([{ event: "fleet://index-changed", payload: { revision: 3, deviceIds: [] } }]);
  await tick();
  expect(navigatorReads(entry)).toEqual([]);
});

test("a delta that could reorder devices (new device, state change) is followed by a full read", async () => {
  let fullReads = 0;
  const entry = scriptedEntry(ENTRY, (command, request) => {
    if (command === "fleet_prompts") return { revision: 1, prompts: [] };
    if (command !== "fleet_navigator") return null;
    if (request.sinceRevision === undefined) {
      fullReads += 1;
      return fullReads === 1
        ? view(10, [device("dev-a", "Studio", []), device("dev-b", "builder", [])])
        : fullReads === 2
          ? // The backend put the new device first: its order is kept as sent.
            view(11, [device("dev-new", "alpha", []), device("dev-a", "Studio", []), device("dev-b", "builder", [])])
          : view(12, [device("dev-a", "Studio", []), device("dev-new", "alpha", []), device("dev-b", "builder", [], { state: "offline" })]);
    }
    if (request.sinceRevision === 10) return view(11, [device("dev-new", "alpha", [])], false);
    if (request.sinceRevision === 11) return view(12, [device("dev-b", "builder", [], { state: "offline" })], false);
    return view(Number(request.sinceRevision), [], false);
  });
  installBackendConnection(entry);
  await entry.ready();
  resetFleetStore();
  startFleetStore();
  await refreshFleetNavigator({ full: true });
  expect(fullReads).toBe(1);

  entry.push([{ event: "fleet://index-changed", payload: { revision: 11, deviceIds: ["dev-new"] } }]);
  await tick();
  expect(fullReads).toBe(2);
  expect(fleetDevices().map(item => item.deviceId)).toEqual(["dev-new", "dev-a", "dev-b"]);

  entry.push([{ event: "fleet://index-changed", payload: { revision: 12, deviceIds: ["dev-b"] } }]);
  await tick();
  expect(fullReads).toBe(3);
  expect(fleetDevices().map(item => `${item.deviceId}:${item.state}`)).toEqual([
    "dev-a:online",
    "dev-new:online",
    "dev-b:offline",
  ]);
});

test("prompts are re-read on prompts-changed, in the backend's order", async () => {
  let revision = 1;
  const prompts = () => ({
    revision,
    prompts: [
      { deviceId: "dev-b", workspaceId: "ws-1", sessionId: "s2", kind: "permission", promptId: `p${revision}`, revision, title: "Run tests", payloadTruncated: false, answerable: true },
      { deviceId: "dev-a", workspaceId: "ws-1", sessionId: "s1", kind: "question", promptId: "q1", revision: 1, title: "Ship it?", payloadTruncated: false, answerable: false, unanswerableReason: "question_answer_unsupported" },
    ],
  });
  const entry = scriptedEntry(ENTRY, command => {
    if (command === "fleet_prompts") return prompts();
    if (command === "fleet_navigator") return view(1, []);
    return null;
  });
  installBackendConnection(entry);
  await entry.ready();
  resetFleetStore();
  startFleetStore();
  await refreshFleetPrompts();
  expect(fleetPromptList().map(item => item.promptId)).toEqual(["p1", "q1"]);
  revision = 2;
  entry.push([{ event: "fleet://prompts-changed", payload: { revision: 2, deviceId: "dev-b" } }]);
  await tick();
  expect(fleetPromptList().map(item => `${item.deviceId}:${item.promptId}`)).toEqual(["dev-b:p2", "dev-a:q1"]);
  expect(fleetPromptList()[1]!.unanswerableReason).toBe("question_answer_unsupported");
});

test("an older entry has no fleet view and is never asked for one", async () => {
  const entry = scriptedEntry(null, () => null);
  installBackendConnection(entry);
  await entry.ready();
  resetFleetStore();
  startFleetStore();
  await refreshFleetNavigator({ full: true });
  await refreshFleetPrompts();
  entry.push([{ event: "fleet://index-changed", payload: { revision: 9, deviceIds: [] } }]);
  await tick();
  expect(fleetNavigator()).toBe(null);
  expect(fleetUnavailable()).toBe("entry_without_fleet");
  expect(entry.requests.filter(item => item.command.startsWith("fleet_"))).toEqual([]);
});

test("an index-changed hint satisfied by an in-flight navigator read does not trigger a duplicate read", async () => {
  const deltaGate: { release: (() => void) | null } = { release: null };
  let deltaStarted = false;
  const entry = scriptedEntry(ENTRY, (command, request) => {
    if (command === "fleet_prompts") return { revision: 1, prompts: [] };
    if (command !== "fleet_navigator") return null;
    if (request.sinceRevision === undefined) {
      return view(1, [device("dev-a", "Studio", ["s1"])]);
    }
    if (request.sinceRevision === 1) {
      deltaStarted = true;
      return new Promise<FleetNavigator>(resolve => {
        deltaGate.release = () => resolve(view(2, [device("dev-a", "Studio", ["s1", "s2"])], false));
      });
    }
    return view(Number(request.sinceRevision), [], false);
  });
  installBackendConnection(entry);
  await entry.ready();
  resetFleetStore();
  startFleetStore();
  await refreshFleetNavigator({ full: true });

  entry.requests.length = 0;
  const inFlight = refreshFleetNavigator();
  await tick(5);
  expect(deltaStarted).toBe(true);
  // While the delta read is already in flight, the matching revision-2 event arrives.
  entry.push([{ event: "fleet://index-changed", payload: { revision: 2, deviceIds: ["dev-a"] } }]);
  deltaGate.release?.();
  await inFlight;
  await tick();

  expect(navigatorReads(entry)).toEqual([{ sinceRevision: 1 }]);
  expect(fleetNavigator()?.revision).toBe(2);
  expect(fleetDevices()[0]!.workspaces[0]!.sessions.map(item => item.sessionId)).toEqual(["s1", "s2"]);
});

test("a hint ahead of the entry does not repeatedly pull the same navigator revision", async () => {
  let rev = 3;
  let pulls = 0;
  const entry = scriptedEntry(ENTRY, (command, request) => {
    if (command !== "fleet_navigator") return { revision: 0, prompts: [] };
    if (request.sinceRevision !== undefined && ++pulls > 2) throw new Error("Unexpected extra pull");
    return view(rev, [], request.sinceRevision === undefined);
  });
  installBackendConnection(entry);
  await entry.ready();
  resetFleetStore();
  startFleetStore();
  await refreshFleetNavigator({ full: true });
  await refreshFleetNavigator({ minRevision: 10 });
  expect(pulls).toBe(1);
  rev = 11;
  await refreshFleetNavigator({ minRevision: 11 });
  expect(fleetNavigator()?.revision).toBe(11);
});

test("join shares an in-flight full navigator read without queuing a second round trip", async () => {
  const gate: { release: (() => void) | null } = { release: null };
  const entry = scriptedEntry(ENTRY, (command, request) => {
    if (command !== "fleet_navigator") return { revision: 0, prompts: [] };
    if (request.sinceRevision === undefined) {
      return new Promise<FleetNavigator>(resolve => {
        gate.release = () => resolve(view(5, [device("dev-a", "Studio", ["s1"])]));
      });
    }
    return view(Number(request.sinceRevision), [], false);
  });
  installBackendConnection(entry);
  await entry.ready();
  resetFleetStore();
  startFleetStore();
  entry.requests.length = 0;

  const first = refreshFleetNavigator({ full: true });
  const joined = refreshFleetNavigator({ join: true });
  const joinedFull = refreshFleetNavigator({ full: true, join: true });
  await tick(5);
  gate.release?.();
  await Promise.all([first, joined, joinedFull]);
  await tick();

  expect(navigatorReads(entry)).toEqual([{}]);
  expect(fleetNavigator()?.revision).toBe(5);
});

test("live session title guard protects fleet_navigator from stale snapshots and clears once confirmed", async () => {
  const deviceWithTitle = (id: string, name: string, sessionId: string, title: string) =>
    fleetDeviceRow(
      id,
      name,
      [{ workspaceId: "ws-1", name: "repo", rootPath: "/repo", sessions: [fleetSessionRow(id, "ws-1", sessionId, title)] }],
    ) as unknown as FleetNavigator["devices"][number];

  let nextAnswer: FleetNavigator = view(1, [
    deviceWithTitle("dev-a", "Studio", "s1", "新会话"),
    deviceWithTitle("dev-b", "Builder", "s2", "Old peer"),
  ]);
  const entry = scriptedEntry(ENTRY, command => {
    if (command === "fleet_prompts") return { revision: 1, prompts: [] };
    if (command !== "fleet_navigator") return null;
    return nextAnswer;
  });
  installBackendConnection(entry);
  await entry.ready();
  resetFleetStore();
  startFleetStore();
  await refreshFleetNavigator({ full: true });
  expect(readFleetSessionRow("dev-a", "s1")?.title).toBe("新会话");

  // Live event arrives before the coalesced digest catches up: patch in place
  // without changing the backend revision.
  noteLiveSessionTitle("dev-a", "s1", "排查标题残留问题", ["新会话"], entry);
  expect(patchFleetSessionTitle("dev-a", "s1", "排查标题残留问题")).toBe(true);
  expect(fleetNavigator()?.revision).toBe(1);
  expect(readFleetSessionRow("dev-a", "s1")?.title).toBe("排查标题残留问题");

  // A delta touching only another device must not prematurely clear dev-a's guard.
  nextAnswer = view(2, [deviceWithTitle("dev-b", "Builder", "s2", "Updated peer")], false);
  await refreshFleetNavigator();
  expect(readFleetSessionRow("dev-a", "s1")?.title).toBe("排查标题残留问题");
  expect(readFleetSessionRow("dev-b", "s2")?.title).toBe("Updated peer");

  // A stale pre-title delta for dev-a (still carrying "新会话") must not revert the title.
  nextAnswer = view(3, [deviceWithTitle("dev-a", "Studio", "s1", "新会话")], false);
  await refreshFleetNavigator();
  expect(fleetNavigator()?.revision).toBe(3);
  expect(readFleetSessionRow("dev-a", "s1")?.title).toBe("排查标题残留问题");

  // Once the backend digest confirms the generated title, the guard clears so a
  // later explicit rename back to "新会话" is accepted.
  nextAnswer = view(4, [deviceWithTitle("dev-a", "Studio", "s1", "排查标题残留问题")], false);
  await refreshFleetNavigator();
  expect(readFleetSessionRow("dev-a", "s1")?.title).toBe("排查标题残留问题");

  nextAnswer = view(5, [deviceWithTitle("dev-a", "Studio", "s1", "新会话")], false);
  await refreshFleetNavigator();
  expect(readFleetSessionRow("dev-a", "s1")?.title).toBe("新会话");
});
