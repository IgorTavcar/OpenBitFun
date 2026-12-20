// Desktop presence (tauri-gap §4.4, wave 22 P3): the desktop app's floating
// windows for desktop cards and the companion pet, and what phones and
// browsers show instead. The test plays the backend of the entry device
// (`desktop_cards` and the pet commands in the desktop crate) over a fleet
// entry; the windows open as real headless NSH windows
// (`fixtures/installTestPresence.ts` records them).

import { expect, open, test } from "nsh/test";
import {
  PET_BUBBLE_GAP,
  PET_BUBBLE_HEIGHT,
  PET_BUBBLE_MAX_WIDTH,
  PET_BUBBLE_STRIDE,
} from "../src/ui/companion";
import { stateBorderColorToken } from "../src/ui/fleet";
import { lookDirection, petCycleMs } from "../src/ui/petMotion";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, type Backend } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const PHONE = { width: 375, height: 812, platform: "macos" as const };
const PRESENCE = "./fixtures/presenceApp.tsx";

/** A 1×1 transparent PNG: the pet's stand-in spritesheet. */
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const BITBLOB = {
  id: "bitblob",
  displayName: "BitBlob",
  description: "Rounded lavender companion.",
  source: "builtin",
  packagePath: "builtin:bitblob",
  spritesheetPath: "builtin:bitblob/spritesheet.webp",
  spritesheetMimeType: "image/webp",
  spriteVersionNumber: 2,
};

const CAPY = {
  ...BITBLOB,
  id: "capy",
  displayName: "Capy",
  packagePath: "builtin:capy",
  spritesheetPath: "builtin:capy/spritesheet.webp",
  spriteVersionNumber: 1,
};

interface PresenceState {
  pet?: typeof BITBLOB;
  cards: Array<Record<string, unknown>>;
  petEnabled: boolean;
  attention: { revision: number; groups: Array<{ id: string; items: unknown[] }>; badge: number };
  configWrites: Array<{ path: string; value: unknown }>;
  stillReads: string[];
}

function cards(): Array<Record<string, unknown>> {
  return [
    {
      id: "card-a",
      title: "Ship 2.0",
      template: { kind: "checklist", items: [{ id: "i1", text: "Tag the release", done: false }] },
      position: { x: 900, y: 40 },
      size: { width: 300, height: 220 },
      visible: true,
      alwaysOnTop: true,
      origin: { sessionId: "s-1" },
    },
    {
      id: "card-b",
      title: "Build minutes",
      template: { kind: "metrics", items: [{ label: "Today", value: 42, format: "number" }] },
      visible: true,
      alwaysOnTop: false,
      desktopPinned: true,
    },
    { id: "card-c", title: "Hidden note", template: { kind: "note", text: "x" }, visible: false },
  ];
}

function withPresence(backend: Backend, state: PresenceState): Backend {
  const original = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action, request } = data as { action?: string; request?: Record<string, unknown> };
    const card = (id: unknown) => state.cards.find(item => item.id === id);
    switch (action) {
      case "desktop_card_list":
        return { ok: true, value: { enabled: true, desktopPinningSupported: true, cards: state.cards } };
      case "desktop_card_set_bounds":
        return { ok: true, value: null };
      case "desktop_card_set_visible": {
        const found = card(request?.cardId);
        if (!found) return { ok: false, error: "Desktop card not found" };
        found.visible = request?.visible === true;
        return { ok: true, value: found };
      }
      case "desktop_card_set_checklist_item":
        return { ok: true, value: card(request?.cardId) ?? null };
      case "fleet_attention":
        return { ok: true, value: state.attention };
      case "fleet_attention_mark_read":
        return { ok: true, value: null };
      case "list_agent_companion_pets":
        return { ok: true, value: { pets: [BITBLOB, CAPY], importOperationsVersion: 1, builtinImportVersion: 1 } };
      case "load_agent_companion_pet_spritesheet":
        return { ok: true, value: { mimeType: "image/png", base64: PIXEL } };
      case "load_agent_companion_pet_still":
        state.stillReads.push(String(request?.packagePath ?? ""));
        return { ok: true, value: { mimeType: "image/png", base64: PIXEL } };
      case "get_config": {
        const path = String(request?.path ?? "");
        if (path === "app.ai_experience.enable_agent_companion") return { ok: true, value: state.petEnabled };
        if (path === "app.ai_experience.agent_companion_pet") return { ok: true, value: state.pet ?? BITBLOB };
        if (path === "app.ai_experience.enable_desktop_cards") return { ok: true, value: true };
        return original(data);
      }
      case "set_config": {
        state.configWrites.push({ path: String(request?.path ?? ""), value: request?.value });
        if (request?.path === "app.ai_experience.enable_agent_companion") state.petEnabled = request?.value === true;
        return { ok: true, value: null };
      }
      default:
        return original(data);
    }
  };
  return backend;
}

function presenceHost(state: PresenceState) {
  const backend = withPresence(createBackend(), state);
  const posts: Array<Record<string, unknown>> = [];
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 1,
      full: true,
      devices: [fleetDeviceRow("dev-a", "MacBook", [], { hostKind: "desktop" })],
      removedDeviceIds: [],
      totals: { running: 0, waiting: 0, unread: 0 },
    },
  });
  host.handlers["openbitfun.presence"] = (data: unknown) => {
    posts.push(data as Record<string, unknown>);
    return null;
  };
  return { host, posts };
}

function freshState(petEnabled = false): PresenceState {
  return {
    cards: cards(),
    petEnabled,
    attention: { revision: 1, groups: [], badge: 0 },
    configWrites: [],
    stillReads: [],
  };
}

let eventSeq = 0;
/** One backend event of the entry device, as its fleet stream carries it. */
function eventFrame(event: string, payload: unknown): string {
  eventSeq += 1;
  return JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: eventSeq, event, payload, origin: "dev-a" } });
}

test("remounting the desktop shell restores its visible card windows", async () => {
  const { host, posts } = presenceHost(freshState());
  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });
  const card = "desktop-card-card-a";
  await app.waitUntil(() => app.window(card).state()?.visible === true);
  await app.host.send("openbitfun.presenceMounted", false);
  await app.waitUntil(() => posts.some(post => post.id === card && post.action === "close"));
  await app.host.send("openbitfun.presenceMounted", true);
  await app.waitUntil(() => posts.filter(post => post.id === card && post.action === "open").length === 2);
  await app.waitUntil(() => app.window(card).state()?.visible === true);
});

test("a visible card opens its window where the store placed it and a move goes back to desktop_card_set_bounds", async () => {
  const state = freshState();
  const { host, posts } = presenceHost(state);
  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });

  // Every card is read from this device, addressed to it.
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "desktop_card_list"));
  expect(host.fleetCalls.find(call => call.command === "desktop_card_list")?.target).toBe("dev-a");

  // Card a: its stored place and size, floating (keep on top).
  await app.waitUntil(() => posts.some(post => post.action === "open" && post.id === "desktop-card-card-a"));
  const openA = posts.find(post => post.action === "open" && post.id === "desktop-card-card-a")!;
  expect(openA.position).toEqual({ x: 900, y: 40 });
  expect(openA.size).toEqual({ width: 300, height: 220 });
  expect(openA.level).toBe("floating");
  expect(app.window("desktop-card-card-a").state()?.bounds.origin).toEqual({ x: 900, y: 40 });
  await app.waitFor("text:Ship 2.0");
  await app.waitFor("text:Tag the release");

  // Card b is pinned to the desktop layer; it had no place, so the one it got is stored.
  await app.waitUntil(() => posts.some(post => post.action === "open" && post.id === "desktop-card-card-b"));
  expect(posts.find(post => post.id === "desktop-card-card-b")?.level).toBe("desktopIcon");
  await app.waitUntil(() =>
    host.fleetCalls.some(call => call.command === "desktop_card_set_bounds" && (call.args.request as { cardId?: string }).cardId === "card-b"),
  );
  // A hidden card has no window.
  expect(posts.some(post => post.id === "desktop-card-card-c")).toBe(false);

  // The user moves card a: the settled bounds go to its device.
  await app.host.send("openbitfun.presenceMove", { id: "desktop-card-card-a", x: 1010, y: 64, width: 320, height: 240 });
  await app.waitUntil(() =>
    host.fleetCalls.some(call => call.command === "desktop_card_set_bounds" && (call.args.request as { cardId?: string }).cardId === "card-a"),
  );
  const move = host.fleetCalls.find(
    call => call.command === "desktop_card_set_bounds" && (call.args.request as { cardId?: string }).cardId === "card-a",
  );
  expect(move?.target).toBe("dev-a");
  expect(move?.args).toEqual({ request: { cardId: "card-a", x: 1010, y: 64, width: 320, height: 240 } });

  // The close button hides the card on its device; the change event closes the window.
  await app.press("label:card-close-card-a");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "desktop_card_set_visible"));
  expect(host.fleetCalls.find(call => call.command === "desktop_card_set_visible")?.args).toEqual({
    request: { cardId: "card-a", visible: false },
  });
  await app.waitUntil(() => posts.some(post => post.action === "close" && post.id === "desktop-card-card-a"));

  // Another client showed it again (an event from the device): the window comes back.
  state.cards[0].visible = true;
  await app.host.send("openbitfun.obpFrames", [
    eventFrame("desktop-card://changed", { cardId: "card-a", card: state.cards[0], deleted: false }),
  ]);
  await app.waitUntil(() => posts.filter(post => post.action === "open" && post.id === "desktop-card-card-a").length === 2);

  // Deleted elsewhere: the window goes.
  await app.host.send("openbitfun.obpFrames", [eventFrame("desktop-card://changed", { cardId: "card-b", card: null, deleted: true })]);
  await app.waitUntil(() => posts.some(post => post.action === "close" && post.id === "desktop-card-card-b"));
});

test("the pet window follows the fleet's attention and a press shows the main window", async () => {
  const state = freshState(true);
  const { host, posts } = presenceHost(state);
  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });

  await app.waitUntil(() => posts.some(post => post.action === "open" && post.id === "openbitfun-pet"));
  expect(posts.find(post => post.id === "openbitfun-pet")?.level).toBe("floating");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "load_agent_companion_pet_spritesheet") ||
    host.calls.some(call => call.command === "load_agent_companion_pet_spritesheet"));
  // Nothing waits and nothing runs: the pet rests and never pops a status helper on hover.
  await app.waitFor("id:pet-bitblob-idle");
  await app.hover("label:pet-show-main");
  await app.wait(800);
  expect(app.shows("text:Idle")).toBe(false);

  // A job on another device needs you: the first attention group wakes the pet.
  state.attention = {
    revision: 2,
    groups: [{ id: "needs_you", items: [{ itemId: "p1", kind: "permission", source: { deviceId: "dev-b" }, title: "run_command" }] }],
    badge: 1,
  };
  await app.host.send("openbitfun.obpFrames", [eventFrame("fleet://attention-changed", { revision: 2 })]);
  await app.waitFor("id:pet-bitblob-needs_you");

  // It failed instead.
  state.attention = {
    revision: 3,
    groups: [{ id: "failed", items: [{ itemId: "f1", kind: "failure", source: { deviceId: "dev-b" }, title: "Tests", unread: true }] }],
    badge: 0,
  };
  await app.host.send("openbitfun.obpFrames", [eventFrame("fleet://attention-changed", { revision: 3 })]);
  await app.waitFor("id:pet-bitblob-failed");

  await app.press("label:pet-show-main");
  await app.waitUntil(() => posts.some(post => post.action === "showMain"));
});

test("pet bubbles show the pending action, keep the session target, and shrink after a reply", async () => {
  const state = freshState(true);
  const { host, posts } = presenceHost(state);
  const source = { deviceId: "dev-b", workspaceId: "ws-b", sessionId: "checks" };
  const approval = {
    itemId: "p1", kind: "permission", source, title: "Run checks", detail: "Execute command",
    prompt: { kind: "permission", toolName: "Bash" },
  };
  const question = {
    itemId: "q1", kind: "question", source: { ...source, sessionId: "login" }, title: "Login",
    detail: "Which provider\nshould we use for the login page?",
  };
  const other = { itemId: "p2", kind: "unknown", source: { ...source, sessionId: "other" }, title: "Other" };
  state.attention = { revision: 1, groups: [{ id: "needs_you", items: [approval, question, other] }], badge: 3 };
  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("text:Awaiting approval · Bash");
  await app.waitFor("text:Awaiting answer · Which provider should we use for the login page?");
  expect(app.shows("text:Run checks")).toBe(true);
  expect(app.shows("text:Login")).toBe(true);
  for (const id of ["login", "checks"]) {
    expect(app.layout(`id:pet-bubble-${id}`)!.height).toBeGreaterThan(PET_BUBBLE_HEIGHT);
    expect(app.layout(`id:pet-bubble-prompt-${id}`)!.clipped).toBe(false);
    expect(app.layout(`id:pet-bubble-${id}`)!.width).toBeLessThanOrEqual(PET_BUBBLE_MAX_WIDTH);
  }
  await app.press("id:pet-bubble-checks");
  await app.waitUntil(() => posts.some(post => post.action === "openSession"));
  expect(posts.find(post => post.action === "openSession")?.target).toMatchObject(source);

  // The third, untyped request still needs a full second line when scrolled into view.
  expect(app.layout("id:pet-bubble-other")!.clipped).toBe(true);
  await app.scroll("id:pet-session-bubbles", PET_BUBBLE_STRIDE * 2);
  await app.waitUntil(() => app.layout("id:pet-bubble-other")?.clipped === false);
  expect(app.shows("id:pet-bubble-other >> text:Needs you")).toBe(true);

  const done = { itemId: "result", kind: "done", source, title: "Run checks", unread: true };
  state.attention = { revision: 2, groups: [{ id: "needs_you", items: [question] }, { id: "done", items: [done] }], badge: 1 };
  await app.host.send("openbitfun.obpFrames", [eventFrame("fleet://attention-changed", { revision: 2 })]);
  await app.waitUntil(() => !app.shows("id:pet-bubble-prompt-checks"));
  expect(app.layout("id:pet-bubble-checks")!.height).toBe(PET_BUBBLE_HEIGHT);
  expect(app.layout("id:pet-bubble-checks")!.clipped).toBe(false);
  expect(app.shows("id:pet-bubble-prompt-login")).toBe(true);
});

test("Petdex directions are clockwise from north and each strip keeps its own cycle", async () => {
  for (let i = 0; i < 16; i++) {
    const angle = i * Math.PI / 8;
    expect(lookDirection(100 * Math.sin(angle), -100 * Math.cos(angle))).toBe(i);
  }
  expect(lookDirection(0, 0)).toBe(null);
  expect(lookDirection(NaN, 1)).toBe(null);
  expect(Array.from({ length: 9 }, (_, row) => petCycleMs(row))).toEqual([2400, 960, 960, 1200, 1200, 1200, 1800, 1160, 1800]);
  expect(petCycleMs(0, true)).toBe(1440);
});

test("the pet plays a start and completion once and follows admitted thinking and parallel tools", async () => {
  const { host } = presenceHost(freshState(true));
  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });
  const send = (name: string, more = {}) => app.host.send("openbitfun.obpFrames", [
    eventFrame("agentic://" + name, { sessionId: "s-motion", turnId: "t1", roundId: "r1", ...more }),
  ]);
  const tool = (id: string, event: string) => send("tool-event", {
    toolEvent: { tool_id: id, tool_name: "Read", event_type: event },
  });
  await app.waitFor("id:pet-row-0");
  await send("dialog-turn-started");
  await app.waitFor("id:pet-row-4");
  await app.waitFor("id:pet-row-7");
  await send("text-chunk", { text: "plan", contentType: "thinking" });
  await app.waitFor("id:pet-row-8");
  await send("text-chunk", { text: "", isThinkingEnd: true, contentType: "thinking" });
  await app.waitFor("id:pet-row-7");
  await tool("a", "Started");
  await tool("b", "Started");
  await app.waitFor("id:pet-row-6");
  await tool("a", "Completed");
  await send("dialog-turn-completed", { turnId: "stale" });
  expect(app.shows("id:pet-row-6")).toBe(true);
  await tool("b", "Completed");
  await app.waitFor("id:pet-row-7");
  await send("dialog-turn-completed");
  await app.waitFor("id:pet-row-3");
  await app.waitFor("id:pet-row-0");
  await send("dialog-turn-started", { turnId: "t2" });
  await app.waitFor("id:pet-row-4");
  await send("dialog-turn-failed", { turnId: "t2" });
  await app.waitFor("id:pet-row-5");
});

test("v2 gaze expires, dragging reverses direction and releasing waves once", async () => {
  const { host, posts } = presenceHost(freshState(true));
  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("id:pet-row-0");
  const move = async (x: number, localX: number, down = false) => {
    await app.host.send("openbitfun.testPointer", { x, y: 40, localX, localY: 40, down });
    await app.wait(160);
  };
  // The first sample after layout is a baseline, not movement.
  await move(400, 400);
  for (let i = 0; i < 16; i++) {
    const angle = i * Math.PI / 8;
    const x = Math.round(500 * Math.sin(angle));
    const y = Math.round(-500 * Math.cos(angle));
    await app.host.send("openbitfun.testPointer", { x, y, localX: x + 56, localY: y + 56, down: false });
    await app.waitFor(`id:pet-look-${9 + Math.floor(i / 8)}-${i % 8}`);
  }
  await app.waitFor("id:pet-row-0");
  await move(40, 40, true);
  await move(60, 40, true);
  await app.waitFor("id:pet-row-1");
  await move(20, 40, true);
  await app.waitFor("id:pet-row-2");
  await move(20, 40);
  await app.waitFor("id:pet-row-3");
  await app.waitFor("id:pet-row-0");
  expect(posts.some(post => post.action === "showMain")).toBe(false);
});

test("v1 and reduced motion keep a neutral idle pose instead of reading look rows", async () => {
  for (const pet of [CAPY, BITBLOB]) {
    const { host } = presenceHost({ ...freshState(true), pet });
    const app = await open(PRESENCE, { ...DESKTOP, reducedMotion: pet === BITBLOB, host: { handlers: host.handlers } });
    await app.waitFor("id:pet-row-0");
    await app.wait(160);
    await app.host.send("openbitfun.testPointer", { x: 500, y: 40, localX: 500, localY: 40, down: false });
    await app.wait(250);
    expect(app.shows("id:pet-row-0")).toBe(true);
  }
});

test("a remote approval finishing waves once even while the result stays unread", async () => {
  const state = freshState(true);
  const source = { deviceId: "dev-b", sessionId: "remote-task" };
  state.attention = { revision: 1, groups: [{ id: "needs_you", items: [
    { itemId: "request", kind: "permission", source, title: "Approval" },
  ] }], badge: 1 };
  const { host } = presenceHost(state);
  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("id:pet-row-6");
  state.attention = { revision: 2, groups: [{ id: "done", items: [
    { itemId: "result", kind: "done", source, title: "Finished", unread: true },
  ] }], badge: 1 };
  await app.host.send("openbitfun.obpFrames", [eventFrame("fleet://attention-changed", { revision: 2 })]);
  await app.waitFor("id:pet-row-3");
  await app.waitFor("id:pet-row-0");
  expect(app.shows("id:pet-bubble-remote-task")).toBe(true);
  state.attention.revision++;
  await app.host.send("openbitfun.obpFrames", [eventFrame("fleet://attention-changed", { revision: 3 })]);
  await app.wait(200);
  expect(app.shows("id:pet-row-0")).toBe(true);
});

test("turning the pet off elsewhere closes its window", async () => {
  const state = freshState(true);
  const { host, posts } = presenceHost(state);
  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitUntil(() => posts.some(post => post.action === "open" && post.id === "openbitfun-pet"));

  // Turned off (the agent, another window): the window closes once the setting reads off.
  state.petEnabled = false;
  await app.host.send("openbitfun.obpFrames", [eventFrame("agentic://openbitfun-control-applied", {})]);
  await app.waitUntil(() => posts.some(post => post.action === "close" && post.id === "openbitfun-pet"));
  expect(app.window("openbitfun-pet").state()).toBe(null);
});

test("right-clicking the Windows pet can hide it", async () => {
  const state = freshState(true);
  const { host, posts } = presenceHost(state);
  const app = await open(PRESENCE, { ...DESKTOP, platform: "windows", host: { handlers: host.handlers } });

  await app.waitFor("label:pet-show-main");
  await app.press("label:pet-show-main");
  await app.waitUntil(() => posts.some(post => post.action === "showMain"));
  await app.rightClick("label:pet-show-main");
  await app.chooseMenuItem("Hide desktop avatar");

  await app.waitUntil(() => posts.some(post => post.action === "close" && post.id === "openbitfun-pet"));
  expect(state.petEnabled).toBe(false);
  expect(app.window("openbitfun-pet").state()).toBe(null);
});

test("a phone or a browser opens no window: cards show inline in Library and the pet page says Desktop only", async () => {
  const state = freshState(true);
  const { host } = presenceHost(state);
  const app = await open("./fixtures/obpApp.tsx", { ...PHONE, host: { handlers: host.handlers } });
  await app.waitFor("Library");
  await app.press("Library");
  await app.press("label:library-tab-spaces");
  // Library › Spaces › Cards (wave22-p4).
  await app.press("label:spaces-view-cards");
  await app.waitFor("label:cards-section");
  await app.waitFor("text:Ship 2.0");
  expect(app.shows("text:Build minutes")).toBe(true);
  expect(app.window("desktop-card-card-a").state()).toBe(null);
  expect(app.window("openbitfun-pet").state()).toBe(null);

  // Ticking a checklist item on the phone runs on the card's device.
  await app.press("label:card-check-card-a-i1");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "desktop_card_set_checklist_item"));
  const tick = host.fleetCalls.find(call => call.command === "desktop_card_set_checklist_item");
  expect(tick?.target).toBe("dev-a");
  expect(tick?.args).toEqual({ request: { cardId: "card-a", itemId: "i1", done: true } });
});

test("the same saved donut card renders in its desktop window and in the phone library", async () => {
  const state = freshState();
  state.cards = [{ id: "chart", title: "Build quota", visible: true, size: { width: 300, height: 240 },
    template: { kind: "chart", chart: "donut", itemsPath: "/samples", total: 20 },
    dataSource: { kind: "http" }, data: { samples: [["Old run", 6]] },
    lastData: { fetchedAtMs: 1_790_000_000_000, value: { samples: [["Current run", 10]] } } }];
  const desktopHost = presenceHost(state);
  const desktop = await open(PRESENCE, { ...DESKTOP, host: { handlers: desktopHost.host.handlers } });
  await desktop.waitUntil(() => desktop.window("desktop-card-chart").state() !== null);
  await desktop.waitFor("id:desktop-card-chart-ring");
  await desktop.waitFor("text:Current run");
  expect(desktop.shows("text:Old run")).toBe(false);

  const phoneHost = presenceHost(state);
  const phone = await open("./fixtures/obpApp.tsx", { ...PHONE, host: { handlers: phoneHost.host.handlers } });
  await phone.waitFor("Library");
  await phone.press("Library");
  await phone.press("label:library-tab-spaces");
  await phone.press("label:spaces-view-cards");
  await phone.waitFor("id:desktop-card-chart-ring");
  await phone.waitFor("text:Remaining");
  await phone.waitFor("text:Current run");
  expect(phone.window("desktop-card-chart").state()).toBe(null);
});

test("Settings › Pet on a browser is one Desktop only row", async () => {
  const state = freshState(true);
  const { host } = presenceHost(state);
  const app = await open("./fixtures/settingsApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("Interface language");
  await app.press("nav-settings-page-pet");
  await app.waitFor("label:desktop-companion-desktop-only");
  expect(app.shows("text:Desktop only")).toBe(true);
  expect(app.shows("label:pet-enabled")).toBe(false);
  expect(host.calls.some(call => call.command === "list_agent_companion_pets")).toBe(false);
});

/** The native desktop's wire (as `fixtures/installWire.ts` carries it), over the presence backend. */
function nativeHost(state: PresenceState) {
  const backend = withPresence(createBackend(), state);
  const invokes: Array<{ command: string; args: Record<string, unknown> }> = [];
  let seq = 0;
  let nextId = 500;
  const handlers: Record<string, (data: unknown) => unknown> = {
    "openbitfun.wireReady": () => JSON.stringify({ version: "9.8.7", platform: "macos", dataDir: "/tmp/openbitfun-test" }),
    "openbitfun.wirePickDirectory": () => "null",
    "openbitfun.wireInvoke": (data: unknown) => {
      const { command, argsJson } = data as { command: string; argsJson: string };
      const args = JSON.parse(argsJson) as Record<string, unknown>;
      invokes.push({ command, args });
      if (command === "host_shell_attach" || command === "host_shell_respond") return "null";
      const keys = Object.keys(args);
      const requestShape = keys.length === 0 || (keys.length === 1 && keys[0] === "request");
      const reply = backend.handlers["openbitfun.invoke"](
        requestShape ? { action: command, request: args.request ?? null } : { action: command, raw: args },
      ) as { ok: boolean; value?: unknown; error?: string };
      if (!reply.ok) throw new Error(reply.error ?? `${command} failed`);
      return JSON.stringify(reply.value ?? null);
    },
    "openbitfun.invoke": () => ({ ok: false, error: "the page host must not be used" }),
  };
  return {
    handlers,
    invokes,
    shellRequest(op: string, args: Record<string, unknown>): { batch: string; id: number } {
      const id = nextId++;
      seq += 1;
      return { batch: JSON.stringify([{ seq, event: "host://shell-request", payload: { id, op, args } }]), id };
    },
  };
}

test("local pet bubbles follow live permission and question events without fleet attention", async () => {
  const wire = nativeHost(freshState(true));
  const app = await open("./fixtures/nativeApp.tsx", { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:pet-bubble-session-2");
  const sessionId = "session-2";
  await app.host.send("openbitfun.wireEvents", JSON.stringify([{
    seq: 1, event: "permission://event",
    payload: { event: "asked", request: { requestId: "p1", sessionId, action: "write_file" } },
  }]));
  await app.waitFor("text:Awaiting approval · write_file");
  await app.host.send("openbitfun.wireEvents", JSON.stringify([
    { seq: 2, event: "permission://event", payload: { event: "replied", requestId: "p1" } },
    { seq: 3, event: "backend-event-toolawaitinguserinput", payload: {
      session_id: sessionId, tool_id: "q1", questions: { questions: [{ question: "Which theme?" }] },
    } },
  ]));
  await app.waitFor("text:Awaiting answer · Which theme?");
  expect(app.shows("text:Awaiting approval · write_file")).toBe(false);
});

test("the native desktop announces the pet operations, answers them, and Settings › Pet writes this device's settings", async () => {
  const state = freshState(true);
  const wire = nativeHost(state);
  const app = await open("./fixtures/nativeApp.tsx", { ...DESKTOP, host: { handlers: wire.handlers } });

  await app.waitUntil(() => wire.invokes.some(call => call.command === "host_shell_attach"));
  const ops = ((wire.invokes.find(call => call.command === "host_shell_attach")?.args.request ?? {}) as { ops?: string[] }).ops ?? [];
  for (const op of ["pet.show", "pet.hide", "pet.resize"]) expect(ops).toContain(op);

  // The pet menu opens Settings › Pet from any scene.
  await app.waitUntil(() => app.window("openbitfun-pet").state() !== null);
  expect(app.shows("label:pet-enabled")).toBe(false);
  await app.rightClick("label:pet-show-main");
  await app.chooseMenuItem("Desktop avatar settings…");
  await app.waitFor("label:pet-enabled");

  // The backend can ask the native desktop to close the floating window.
  const hide = wire.shellRequest("pet.hide", {});
  await app.host.send("openbitfun.wireEvents", hide.batch);
  await app.waitUntil(() =>
    wire.invokes.some(call => call.command === "host_shell_respond" && (call.args.request as { id?: number }).id === hide.id),
  );
  const reply = wire.invokes.find(
    call => call.command === "host_shell_respond" && (call.args.request as { id?: number }).id === hide.id,
  )?.args.request as { ok?: boolean };
  expect(reply.ok).toBe(true);
  await app.waitUntil(() => app.window("openbitfun-pet").state() === null);

  // Settings › Pet shows the switches and the character grid of this device.
  await app.waitFor("label:pet-choose-bitblob");
  await app.waitFor("label:pet-import");
  expect(app.shows("text:Built-in characters and packs imported from petdex.dev.")).toBe(true);
  const charLabelBox = app.layout("text:Character");
  const importBtnBox = app.layout("label:pet-import");
  expect(charLabelBox).not.toBeNull();
  expect(importBtnBox).not.toBeNull();
  // Import button sits on the right of the Character row header, not above the section card.
  expect(importBtnBox!.x).toBeGreaterThan(charLabelBox!.x);
  expect(Math.abs(importBtnBox!.y - charLabelBox!.y)).toBeLessThan(24);
  // Every character shows its still at once, the chosen one and the rest alike, with no hover.
  await app.waitFor("label:pet-still-image-bitblob");
  await app.waitFor("label:pet-still-image-capy");
  expect(state.stillReads.sort()).toEqual(["builtin:bitblob", "builtin:capy"]);
  // The picker never decodes a spritesheet for a tile.
  const sheetReads = wire.invokes.filter(call => call.command === "load_agent_companion_pet_spritesheet").length;
  await app.hover("label:pet-choose-capy");
  await app.wait(200);
  expect(wire.invokes.filter(call => call.command === "load_agent_companion_pet_spritesheet").length).toBe(sheetReads);
  await app.press("label:desktop-cards-enabled");
  await app.waitUntil(() => state.configWrites.some(write => write.path === "app.ai_experience.enable_desktop_cards"));
  expect(state.configWrites.find(write => write.path === "app.ai_experience.enable_desktop_cards")?.value).toBe(false);
});

test("the pet displays at most two session bubbles at once, scrolls to reveal more, and marks unread bubbles read", async () => {
  const state = freshState(true);
  const backend = withPresence(createBackend(), state);
  const posts: Array<Record<string, unknown>> = [];
  const baseMs = Date.now() - 10_000;
  const navigatorPayload = {
    revision: 1,
    full: true,
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "ws-1",
            name: "OpenBitFun",
            rootPath: "/repo",
            sessions: [
              { ...fleetSessionRow("dev-a", "ws-1", "s-idle", "Idle done", baseMs + 600), status: "idle", unread: false },
              { ...fleetSessionRow("dev-a", "ws-1", "s-run", "Hi", baseMs + 500), status: "running", unread: false },
              {
                ...fleetSessionRow(
                  "dev-a",
                  "ws-1",
                  "s-unread-1",
                  "A very long session title that must stay capped at the maximum bubble width",
                  baseMs + 400,
                ),
                status: "idle",
                unread: true,
              },
              { ...fleetSessionRow("dev-a", "ws-1", "s-unread-2", "Unread older", baseMs + 300), status: "idle", unread: true },
              { ...fleetSessionRow("dev-a", "ws-1", "s-unread-3", "Unread third", baseMs + 200), status: "idle", unread: true },
              { ...fleetSessionRow("dev-a", "ws-1", "s-unread-4", "Unread oldest", baseMs + 100), status: "idle", unread: true },
            ],
          },
        ],
        { hostKind: "desktop" },
      ),
      fleetDeviceRow("dev-b", "LinuxServer", [], { hostKind: "cli" }),
    ],
    removedDeviceIds: [] as string[],
    totals: { running: 1, waiting: 0, unread: 4 },
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: navigatorPayload,
  });
  host.handlers["openbitfun.presence"] = (data: unknown) => {
    posts.push(data as Record<string, unknown>);
    return null;
  };

  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitUntil(() => posts.some(post => post.action === "open" && post.id === "openbitfun-pet"));

  // At most 2 bubbles fit in the viewport at once (running first, then newest unread); idle session is never shown.
  await app.waitFor("id:pet-bubble-s-run");
  await app.waitFor("id:pet-bubble-s-unread-1");
  expect(app.shows("id:pet-bubble-s-idle")).toBe(false);

  // Bubbles sit on the left side of the pet sprite, vertically centered against it,
  // reusing `StateMark` as the right-side indicator with matching state border colors (no status text or device subtitle).
  expect(app.shows("text:Working")).toBe(false);
  expect(app.shows("text:Done")).toBe(false);
  expect(app.shows("text:Running")).toBe(false);
  expect(app.shows("text:Unread")).toBe(false);
  expect(app.shows("text:Needs you")).toBe(false);
  expect(app.shows("text:Failed")).toBe(false);
  expect(app.shows("MacBook")).toBe(false);
  expect(app.accessibility("id:pet-bubble-indicator-s-run")?.label).toBe("Working");
  expect(app.accessibility("id:pet-bubble-indicator-s-unread-1")?.label).toBe("Done");
  expect(stateBorderColorToken("working")).toBe("accentBorder");
  expect(stateBorderColorToken("needs_you")).toBe("warningBorder");
  expect(stateBorderColorToken("done")).toBe("successBorder");
  expect(stateBorderColorToken("done", true)).toBe("border");
  expect(stateBorderColorToken("failed")).toBe("dangerBorder");
  expect(stateBorderColorToken("idle")).toBe("border");
  const listLayout = app.layout("id:pet-session-bubbles");
  const bubbleLayout = app.layout("id:pet-bubble-s-run");
  const longBubbleLayout = app.layout("id:pet-bubble-s-unread-1");
  const thirdBubbleInitial = app.layout("id:pet-bubble-s-unread-2");
  const fourthBubbleInitial = app.layout("id:pet-bubble-s-unread-3");
  const longTitleLayout = app.layout("id:pet-bubble-title-s-unread-1");
  const titleLayout = app.layout("id:pet-bubble-title-s-run");
  const indicatorLayout = app.layout("id:pet-bubble-indicator-s-run");
  const petLayout = app.layout("label:pet-show-main");
  expect(listLayout).not.toBeNull();
  expect(bubbleLayout).not.toBeNull();
  expect(longBubbleLayout).not.toBeNull();
  expect(longTitleLayout).not.toBeNull();
  expect(thirdBubbleInitial).not.toBeNull();
  expect(fourthBubbleInitial).not.toBeNull();
  expect(titleLayout).not.toBeNull();
  expect(indicatorLayout).not.toBeNull();
  expect(petLayout).not.toBeNull();
  // No visible scrollbar beside the bubbles even when > 2 sessions make the list scrollable.
  expect(app.shows("label:pet-session-bubbles-scrollbar")).toBe(false);
  // Viewport height is capped to 2 bubbles even when 5 sessions are eligible.
  const compactHeight = PET_BUBBLE_HEIGHT + PET_BUBBLE_STRIDE;
  expect(listLayout!.height).toBe(compactHeight);
  expect(bubbleLayout!.clipped).toBe(false);
  expect(longBubbleLayout!.clipped).toBe(false);
  expect(thirdBubbleInitial!.clipped).toBe(true);
  expect(thirdBubbleInitial!.y).toBeGreaterThanOrEqual(listLayout!.y + listLayout!.height - 1);
  expect(fourthBubbleInitial!.clipped).toBe(true);
  expect(bubbleLayout!.x + bubbleLayout!.width).toBeLessThanOrEqual(petLayout!.x + 1);
  // Short bubbles hug the pet tightly (right-aligned) and shrink below the max width; long titles cap at max width.
  expect(petLayout!.x - (bubbleLayout!.x + bubbleLayout!.width)).toBeLessThanOrEqual(PET_BUBBLE_GAP + 2);
  expect(PET_BUBBLE_MAX_WIDTH).toBe(168);
  expect(bubbleLayout!.width).toBeGreaterThan(36);
  expect(bubbleLayout!.width).toBeLessThan(PET_BUBBLE_MAX_WIDTH);
  expect(longBubbleLayout!.width).toBeGreaterThan(bubbleLayout!.width);
  expect(longBubbleLayout!.width).toBeLessThanOrEqual(PET_BUBBLE_MAX_WIDTH);
  // Tight optically balanced horizontal padding preserves >= 130px for the title inside the 168px bubble.
  expect(longTitleLayout!.width).toBeGreaterThanOrEqual(130);
  expect(bubbleLayout!.x + bubbleLayout!.width - (indicatorLayout!.x + indicatorLayout!.width)).toBeLessThanOrEqual(6);
  expect(bubbleLayout!.height).toBe(PET_BUBBLE_HEIGHT);
  expect(indicatorLayout!.x).toBeGreaterThanOrEqual(titleLayout!.x + titleLayout!.width - 1);
  expect(
    Math.abs(listLayout!.y + listLayout!.height / 2 - (petLayout!.y + petLayout!.height / 2)),
  ).toBeLessThanOrEqual(1);
  // Hovering a bubble keeps an opaque card surface (never replaced by a translucent overlay) and lifts opacity to 1.
  await app.hover("id:pet-bubble-s-run");
  const hoveredCardStyle = app.viewStyle("id:pet-bubble-s-run");
  expect(hoveredCardStyle?.backgroundColor?.toLowerCase().endsWith("ff")).toBe(true);
  expect(hoveredCardStyle?.opacity).toBe(1);
  // Pet window stays compact (sized for at most 2 visible bubbles, not all 4).
  const petWinBounds = app.window("openbitfun-pet").state()?.bounds;
  expect(petWinBounds?.size.height).toBeLessThanOrEqual(Math.max(petLayout!.height, compactHeight) + 20);

  // Scrolling reveals the 3rd, 4th, and 5th sessions, which can be clicked to open.
  await app.scroll("id:pet-session-bubbles", PET_BUBBLE_STRIDE * 3);
  await app.waitUntil(() => {
    const fifth = app.layout("id:pet-bubble-s-unread-4");
    return fifth !== null && !fifth.clipped;
  });
  const fourthScrolled = app.layout("id:pet-bubble-s-unread-3");
  const fifthScrolled = app.layout("id:pet-bubble-s-unread-4");
  const firstScrolled = app.layout("id:pet-bubble-s-run");
  expect(fourthScrolled?.clipped).toBe(false);
  expect(fifthScrolled?.clipped).toBe(false);
  expect(firstScrolled?.clipped).toBe(true);

  await app.press("id:pet-bubble-s-unread-4");
  await app.waitUntil(() =>
    posts.some(post => post.action === "openSession" && (post.target as { sessionId?: string })?.sessionId === "s-unread-4"),
  );

  // Marking the scrolled-to bottom unread bubble as read sends mark_session_seen, clamps scroll, and keeps the rest visible.
  await app.rightClick("id:pet-bubble-s-unread-4");
  expect(app.menu()?.map(entry => [entry.label, entry.disabled])).toEqual([
    ["Mark as read", false],
    ["Mark all as read", false],
  ]);
  await app.chooseMenuItem("Mark as read");
  await app.waitUntil(() => !app.shows("id:pet-bubble-s-unread-4"));
  await app.waitUntil(() =>
    host.fleetCalls.some(
      call =>
        call.target === "dev-a" &&
        call.command === "mark_session_seen" &&
        (call.args.request as Record<string, unknown>)?.sessionId === "s-unread-4" &&
        (call.args.request as Record<string, unknown>)?.workspaceId === "ws-1",
    ),
  );
  await app.waitUntil(() => {
    const third = app.layout("id:pet-bubble-s-unread-2");
    const fourth = app.layout("id:pet-bubble-s-unread-3");
    return third !== null && !third.clipped && fourth !== null && !fourth.clipped;
  });

  // Scrolling back up brings the newest session back into view.
  await app.scroll("id:pet-session-bubbles", -PET_BUBBLE_STRIDE * 2);
  await app.waitUntil(() => {
    const first = app.layout("id:pet-bubble-s-run");
    return first !== null && !first.clipped;
  });

  // Left-clicking the top bubble opens that session.
  await app.press("id:pet-bubble-s-run");
  await app.waitUntil(() =>
    posts.some(post => post.action === "openSession" && (post.target as { sessionId?: string })?.sessionId === "s-run"),
  );
  const opened = posts.find(
    post => post.action === "openSession" && (post.target as { sessionId?: string })?.sessionId === "s-run",
  )?.target as Record<string, unknown>;
  expect(opened?.sessionId).toBe("s-run");
  expect(opened?.deviceId).toBe("dev-a");

  // A running session has no unread result of its own, but other bubbles can still be marked read.
  await app.rightClick("id:pet-bubble-s-run");
  expect(app.menu()?.map(entry => [entry.label, entry.disabled])).toEqual([
    ["Mark as read", true],
    ["Mark all as read", false],
  ]);

  // Right-clicking an unread bubble offers "Mark as read" and "Mark all as read".
  await app.rightClick("id:pet-bubble-s-unread-1");
  const menuLabels = (app.menu() ?? []).map(entry => entry.label);
  expect(menuLabels).toContain("Mark as read");
  expect(menuLabels).toContain("Mark all as read");
  await app.chooseMenuItem("Mark as read");

  // Marking s-unread-1 read removes it, notifies the host, and shifts s-unread-2 into the 2nd visible slot (with s-unread-3 still clipped below).
  await app.waitUntil(() => !app.shows("id:pet-bubble-s-unread-1"));
  await app.waitUntil(() =>
    host.fleetCalls.some(
      call =>
        call.target === "dev-a" &&
        call.command === "mark_session_seen" &&
        (call.args.request as Record<string, unknown>)?.sessionId === "s-unread-1",
    ),
  );
  await app.waitUntil(() => {
    const second = app.layout("id:pet-bubble-s-unread-2");
    return second !== null && !second.clipped;
  });
  expect(app.layout("id:pet-bubble-s-run")?.clipped).toBe(false);
  expect(app.layout("id:pet-bubble-s-unread-3")?.clipped).toBe(true);

  // Choosing "Mark all as read" clears every unread bubble (including off-screen ones) while leaving the active running bubble visible.
  await app.rightClick("id:pet-bubble-s-unread-2");
  await app.chooseMenuItem("Mark all as read");
  await app.waitUntil(() => !app.shows("id:pet-bubble-s-unread-2") && !app.shows("id:pet-bubble-s-unread-3"));
  expect(app.shows("id:pet-bubble-s-run")).toBe(true);
  expect(app.shows("id:pet-bubble-s-unread-1")).toBe(false);
  expect(app.shows("id:pet-bubble-s-unread-4")).toBe(false);
  for (const sid of ["s-unread-2", "s-unread-3"]) {
    await app.waitUntil(() =>
      host.fleetCalls.some(
        call =>
          call.target === "dev-a" &&
          call.command === "mark_session_seen" &&
          (call.args.request as Record<string, unknown>)?.sessionId === sid,
      ),
    );
  }
  expect(
    host.fleetCalls.some(
      call =>
        call.command === "mark_session_seen" &&
        (call.args.request as Record<string, unknown>)?.sessionId === "s-run",
    ),
  ).toBe(false);

  // With only a running bubble left, both bubble menu actions are disabled.
  await app.rightClick("id:pet-bubble-s-run");
  expect(app.menu()?.map(entry => [entry.label, entry.disabled])).toEqual([
    ["Mark as read", true],
    ["Mark all as read", true],
  ]);
  await app.rightClick("label:pet-show-main");
  expect((app.menu() ?? []).map(entry => entry.label)).not.toContain("Mark all as read");

  // A single visible bubble keeps the compact height and stays vertically centered against the pet.
  const singleBubbleLayout = app.layout("id:pet-bubble-s-run");
  const singleListLayout = app.layout("id:pet-session-bubbles");
  const singlePetLayout = app.layout("label:pet-show-main");
  expect(singleBubbleLayout).not.toBeNull();
  expect(singleListLayout).not.toBeNull();
  expect(singlePetLayout).not.toBeNull();
  expect(singleBubbleLayout!.height).toBe(PET_BUBBLE_HEIGHT);
  expect(singleListLayout!.height).toBe(PET_BUBBLE_HEIGHT);
  expect(
    Math.abs(singleListLayout!.y + singleListLayout!.height / 2 - (singlePetLayout!.y + singlePetLayout!.height / 2)),
  ).toBeLessThanOrEqual(1);

  // When the running session later finishes unread (and s-unread-1 gets a newer completion), they show up while earlier read sessions stay hidden.
  const finishedMs = Date.now() + 5_000;
  navigatorPayload.revision = 2;
  navigatorPayload.devices = [
    fleetDeviceRow(
      "dev-a",
      "MacBook",
      [
        {
          workspaceId: "ws-1",
          name: "OpenBitFun",
          rootPath: "/repo",
          sessions: [
            { ...fleetSessionRow("dev-a", "ws-1", "s-idle", "Idle done", baseMs + 600), status: "idle", unread: false },
            { ...fleetSessionRow("dev-a", "ws-1", "s-run", "Running build", finishedMs), status: "idle", unread: true },
            { ...fleetSessionRow("dev-a", "ws-1", "s-unread-1", "Unread newer", finishedMs - 100), status: "idle", unread: true },
            { ...fleetSessionRow("dev-a", "ws-1", "s-unread-2", "Unread older", baseMs + 300), status: "idle", unread: true },
            { ...fleetSessionRow("dev-a", "ws-1", "s-unread-3", "Unread third", baseMs + 200), status: "idle", unread: true },
            { ...fleetSessionRow("dev-a", "ws-1", "s-unread-4", "Unread oldest", baseMs + 100), status: "idle", unread: true },
          ],
        },
      ],
      { hostKind: "desktop" },
    ),
  ];
  navigatorPayload.totals = { running: 0, waiting: 0, unread: 5 };
  await app.host.send("openbitfun.obpFrames", [eventFrame("fleet://index-changed", { revision: 2, deviceIds: ["dev-a"] })]);
  await app.waitFor("id:pet-bubble-s-run");
  await app.waitFor("id:pet-bubble-s-unread-1");
  expect(app.shows("id:pet-bubble-s-unread-2")).toBe(false);

  // Right-clicking the pet offers "Mark all as read" and clears every newly unread bubble.
  await app.rightClick("label:pet-show-main");
  expect((app.menu() ?? []).map(entry => entry.label)).toContain("Mark all as read");
  await app.chooseMenuItem("Mark all as read");
  await app.waitUntil(() => !app.shows("id:pet-session-bubbles"));
  await app.waitUntil(() =>
    host.fleetCalls.some(
      call =>
        call.target === "dev-a" &&
        call.command === "mark_session_seen" &&
        (call.args.request as Record<string, unknown>)?.sessionId === "s-run",
    ),
  );
});

test("marking unread and failed pet bubbles read routes mark_session_seen per device and updates fleet attention", async () => {
  const state = freshState(true);
  const baseMs = Date.now() - 10_000;
  state.attention = {
    revision: 4,
    groups: [
      {
        id: "failed",
        items: [
          {
            itemId: "session:dev-b/s-remote-fail",
            kind: "failure",
            source: { deviceId: "dev-b", workspaceId: "ws-b", sessionId: "s-remote-fail" },
            title: "Remote build",
            unread: true,
          },
          {
            itemId: "job-fail-1",
            kind: "failure",
            source: { deviceId: "dev-b" },
            title: "Nightly check",
            unread: true,
          },
        ],
      },
    ],
    badge: 0,
  };
  const backend = withPresence(createBackend(), state);
  const posts: Array<Record<string, unknown>> = [];
  const navigatorPayload = {
    revision: 1,
    full: true,
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "ws-a",
            name: "Local",
            rootPath: "/repo",
            sessions: [
              { ...fleetSessionRow("dev-a", "ws-a", "s-local-done", "问候", baseMs + 200), status: "idle", unread: true },
            ],
          },
        ],
        { hostKind: "desktop", isClientDevice: true, state: "online" },
      ),
      fleetDeviceRow(
        "dev-b",
        "LinuxServer",
        [
          {
            workspaceId: "ws-b",
            name: "Srv",
            rootPath: "/srv",
            sessions: [
              {
                ...fleetSessionRow("dev-b", "ws-b", "s-remote-fail", "Remote build", baseMs + 300),
                status: "error",
                failed: true,
                unread: true,
              },
            ],
          },
        ],
        { hostKind: "cli", isClientDevice: false, state: "online" },
      ),
    ],
    removedDeviceIds: [] as string[],
    totals: { running: 0, waiting: 0, unread: 2 },
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: navigatorPayload,
  });
  host.handlers["openbitfun.presence"] = (data: unknown) => {
    posts.push(data as Record<string, unknown>);
    return null;
  };

  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("id:pet-bitblob-failed");
  await app.waitFor("id:pet-bubble-s-remote-fail");

  // Marking the remote failed session read routes mark_session_seen to dev-b with its workspaceId.
  await app.rightClick("id:pet-bubble-s-remote-fail");
  await app.chooseMenuItem("Mark as read");
  await app.waitUntil(() => !app.shows("id:pet-bubble-s-remote-fail"));
  await app.waitUntil(() =>
    host.fleetCalls.some(
      call =>
        call.target === "dev-b" &&
        call.command === "mark_session_seen" &&
        (call.args.request as Record<string, unknown>)?.sessionId === "s-remote-fail" &&
        (call.args.request as Record<string, unknown>)?.workspaceId === "ws-b",
    ),
  );
  // Another failed attention item remains, so the pet stays in failed state until all are marked read.
  expect(app.shows("id:pet-bitblob-failed")).toBe(true);

  // Marking all as read clears the remaining local session and attention item, calls fleet_attention_mark_read, and rests the pet.
  await app.rightClick("label:pet-show-main");
  await app.chooseMenuItem("Mark all as read");
  await app.waitUntil(() => !app.shows("id:pet-session-bubbles"));
  await app.waitFor("id:pet-bitblob-idle");
  await app.waitUntil(() =>
    host.fleetCalls.some(
      call =>
        call.target === "dev-a" &&
        call.command === "mark_session_seen" &&
        (call.args.request as Record<string, unknown>)?.sessionId === "s-local-done" &&
        (call.args.request as Record<string, unknown>)?.workspaceId === "ws-a",
    ),
  );
  await app.waitUntil(() =>
    host.calls.some(
      call =>
        call.command === "fleet_attention_mark_read" &&
        (call.args.request as Record<string, unknown>)?.revision === 4,
    ),
  );
});

test("marking a pet bubble read also clears the session's unread mark in the main window sidebar", async () => {
  const state = freshState(true);
  const wire = nativeHost(state);
  const app = await open("./fixtures/nativeApp.tsx", { ...DESKTOP, host: { handlers: wire.handlers } });

  await app.waitFor("id:sidebar-session-session-2");
  await app.waitFor("id:pet-bubble-session-2");
  expect(app.shows("id:sidebar-session-session-2 >> label:Done")).toBe(true);

  await app.rightClick("id:pet-bubble-session-2");
  await app.chooseMenuItem("Mark as read");

  await app.waitUntil(() => !app.shows("id:pet-bubble-session-2"));
  await app.waitUntil(() => !app.shows("id:sidebar-session-session-2 >> label:Done"));
  await app.waitUntil(() =>
    wire.invokes.some(
      call =>
        call.command === "mark_session_seen" &&
        (call.args.request as Record<string, unknown>)?.sessionId === "session-2",
    ),
  );
});

test("offline, unreachable, and stale peer devices never show pet bubbles or wake the pet", async () => {
  const state = freshState(true);
  const baseMs = Date.now() - 10_000;
  state.attention = {
    revision: 1,
    groups: [
      {
        id: "needs_you",
        items: [
          {
            itemId: "att-off",
            kind: "permission",
            source: { deviceId: "dev-offline", workspaceId: "ws-off", sessionId: "s-off-perm" },
            title: "Offline approval",
            unread: true,
          },
        ],
      },
      {
        id: "done",
        items: [
          {
            itemId: "att-stale",
            kind: "done",
            source: { deviceId: "dev-stale", workspaceId: "ws-stale", sessionId: "s-stale-done" },
            title: "Stale done",
            unread: true,
          },
        ],
      },
    ],
    badge: 1,
  };
  const backend = withPresence(createBackend(), state);
  const posts: Array<Record<string, unknown>> = [];
  const navigatorPayload = {
    revision: 1,
    full: true,
    devices: [
      fleetDeviceRow("dev-a", "MacBook", [], { hostKind: "desktop", isClientDevice: true, state: "online" }),
      fleetDeviceRow(
        "dev-offline",
        "Ubuntu",
        [
          {
            workspaceId: "ws-off",
            name: "OpenBitFun",
            rootPath: "/repo",
            sessions: [
              { ...fleetSessionRow("dev-offline", "ws-off", "s-off-unread", "Ping测试", baseMs + 300), status: "idle", unread: true },
              { ...fleetSessionRow("dev-offline", "ws-off", "s-off-run", "Offline running", baseMs + 200), status: "running", unread: false },
            ],
          },
        ],
        { hostKind: "cli", isClientDevice: false, state: "offline" },
      ),
      fleetDeviceRow(
        "dev-unreachable",
        "RemoteBox",
        [
          {
            workspaceId: "ws-unreach",
            name: "Server",
            rootPath: "/srv",
            sessions: [
              { ...fleetSessionRow("dev-unreachable", "ws-unreach", "s-unreach-fail", "Unreachable failed", baseMs + 100), status: "error", failed: true, unread: true },
            ],
          },
        ],
        { hostKind: "cli", isClientDevice: false, state: "unreachable" },
      ),
      fleetDeviceRow(
        "dev-stale",
        "StaleBox",
        [
          {
            workspaceId: "ws-stale",
            name: "Repo",
            rootPath: "/stale",
            sessions: [
              { ...fleetSessionRow("dev-stale", "ws-stale", "s-stale-done", "Stale done", baseMs + 50), status: "idle", unread: true },
            ],
          },
        ],
        { hostKind: "cli", isClientDevice: false, state: "stale" },
      ),
    ],
    removedDeviceIds: [] as string[],
    totals: { running: 1, waiting: 1, unread: 3 },
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: navigatorPayload,
  });
  host.handlers["openbitfun.presence"] = (data: unknown) => {
    posts.push(data as Record<string, unknown>);
    return null;
  };

  const app = await open(PRESENCE, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitUntil(() => posts.some(post => post.action === "open" && post.id === "openbitfun-pet"));
  // Wait for navigator and attention to hydrate; pet stays idle and shows no offline device bubbles.
  await app.waitFor("id:pet-bitblob-idle");
  expect(app.shows("id:pet-session-bubbles")).toBe(false);
  expect(app.shows("id:pet-bubble-s-off-unread")).toBe(false);
  expect(app.shows("id:pet-bubble-s-off-run")).toBe(false);
  expect(app.shows("id:pet-bubble-s-off-perm")).toBe(false);
  expect(app.shows("id:pet-bubble-s-unreach-fail")).toBe(false);
  expect(app.shows("id:pet-bubble-s-stale-done")).toBe(false);

  // When Ubuntu comes back online, its unread/running sessions appear; when it goes offline again, they clear.
  navigatorPayload.revision = 2;
  navigatorPayload.devices[1] = { ...navigatorPayload.devices[1], state: "online" };
  await app.host.send("openbitfun.obpFrames", [eventFrame("fleet://index-changed", { revision: 2, deviceIds: ["dev-offline"] })]);
  await app.waitFor("id:pet-bubble-s-off-unread");
  await app.waitFor("id:pet-bitblob-needs_you");

  navigatorPayload.revision = 3;
  navigatorPayload.devices[1] = { ...navigatorPayload.devices[1], state: "offline" };
  await app.host.send("openbitfun.obpFrames", [eventFrame("fleet://index-changed", { revision: 3, deviceIds: ["dev-offline"] })]);
  await app.waitUntil(() => !app.shows("id:pet-session-bubbles"));
  await app.waitFor("id:pet-bitblob-idle");
});
