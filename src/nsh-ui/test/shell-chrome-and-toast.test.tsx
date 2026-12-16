// Bottom-left Settings button toggle/borderless behavior and unified
// bottom-left 10-second auto-dismissing ToastHost.
import { expect, open, test } from "nsh/test";
import { dateKeyOf } from "../src/routinesStore";
import { getAppearancePreset, layout, macWindowControlsInset, macWindowTitleBarHeight, space } from "../src/theme";
import { createBackend, fleetDeviceRow, fleetObpHost, openSession, openToolScene } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const PHONE = { width: 375, height: 812, platform: "macos" as const };

test("a failed turn sends one system notification for both terminal events", async () => {
  const backend = createBackend();
  backend.handlers["openbitfun.windowFocused"] = () => ({ ok: true, value: false });
  const app = await open("../App.tsx", { ...DESKTOP, platform: "windows", host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  const send = (event: string, turnId: string, success?: boolean) => app.host.send("openbitfun.event", {
    event: `agentic://dialog-turn-${event}`,
    payload: { sessionId: "session-1", turnId, success },
  });
  await send("failed", "turn-a");
  await send("completed", "turn-a", false);
  await send("completed", "turn-b", false);
  await send("failed", "turn-b");
  // A following successful turn still notifies, including on hosts that omit success.
  await send("completed", "turn-c");

  const titles = () => backend.calls.filter(call => call.action === "send_system_notification")
    .map(call => (call.request as { title: string }).title);
  await app.waitUntil(() => titles().includes("OpenBitFun task finished"));
  expect(titles()).toEqual(["OpenBitFun task stopped", "OpenBitFun task stopped", "OpenBitFun task finished"]);
});

test("the docked sidebar shares its resize edge with the conversation", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  const sidebar = "id:docked-sidebar";
  const handle = "nav-split-handle";
  await app.waitFor(handle);
  expect(app.layout(sidebar)?.width).toBe(300 - layout.canvasInset);
  expect(app.layout("id:shell-canvas")?.x).toBe(300);
  await app.drag(handle, { x: 40, y: 0 });
  expect(app.layout(sidebar)?.width).toBe(340 - layout.canvasInset);
  expect(app.layout("id:shell-canvas")?.x).toBe(340);
});

for (const setting of [
  { page: "permissions", control: "permission-mode-control",
    notice: "Permission mode selector disabled in the composer.",
    nextNotice: "Permission mode selector enabled in the composer." },
  { page: "input", control: "mid-turn-policy-immediate",
    notice: "Saved Steer now", nextControl: "mid-turn-policy-queue", nextNotice: "Saved Queue" },
]) {
  test(`settings ${setting.page} notifications do not replay when reopening the page`, async () => {
    const backend = createBackend();
    const app = await open("../App.tsx", { ...DESKTOP, clock: {}, host: { handlers: backend.handlers } });
    await app.press("Settings");
    await app.press(`nav-settings-page-${setting.page}`);
    await app.waitFor(setting.control);
    await app.press(setting.control);
    await app.waitFor(`text:${setting.notice}`);
    const writes = backend.settingsWrites.length;

    // Leave before the toast expires, then reopen without making another edit.
    await app.press("Settings");
    await openSession(app, "NSH skeleton");
    await app.waitFor("composer");
    await app.press("Settings");
    await app.press(`nav-settings-page-${setting.page}`);
    await app.waitFor(setting.control);
    expect(app.shows(`text:${setting.notice}`)).toBe(false);
    expect(backend.settingsWrites.length).toBe(writes);

    // A new edit still notifies, and switching settings pages also consumes it.
    await app.press(setting.nextControl ?? setting.control);
    await app.waitFor(`text:${setting.nextNotice}`);
    await app.press("nav-settings-page-general");
    await app.waitFor("auto-update");
    await app.press(`nav-settings-page-${setting.page}`);
    await app.waitFor(setting.control);
    expect(app.shows(`text:${setting.nextNotice}`)).toBe(false);
  });
}

test("ToastHost follows the selected appearance after mounting", async () => {
  const darkOverlay = "#26262af7";
  const lightOverlay = "#fffffff5";
  const app = await open("./fixtures/toastFixture.tsx", { ...DESKTOP, colorScheme: "dark", clock: {} });
  await app.press("push-success");
  const toast = "label:Saved settings";
  await app.waitFor(toast);
  expect(app.viewStyle(toast)?.backgroundColor).toBe(darkOverlay);

  await app.setColorScheme("light");
  expect(app.viewStyle(toast)?.backgroundColor).toBe(lightOverlay);
  await app.press("push-error");
  expect(app.viewStyle("label:Action failed")?.backgroundColor).toBe(lightOverlay);

  await app.press("open-modal");
  await app.press("validate");
  const modalToast = "label:Validation failed";
  expect(app.viewStyle(modalToast)?.backgroundColor).toBe(lightOverlay);
  await app.setColorScheme("dark");
  expect(app.viewStyle(modalToast)?.backgroundColor).toBe(darkOverlay);
});

test("ToastHost appears at the bottom-left on desktop and auto-dismisses all notifications after 10s", async () => {
  const app = await open("./fixtures/toastFixture.tsx", { ...DESKTOP, clock: {} });

  await app.press("label:push-success");
  await app.waitFor("text:Saved settings");
  const pos = app.layout("text:Saved settings");
  expect(pos).not.toBeNull();
  expect(pos!.x).toBeLessThan(DESKTOP.width / 3);
  expect(pos!.y).toBeGreaterThan(DESKTOP.height / 2);

  // Still visible just before 10s, then auto-dismisses once 10s elapses.
  await app.wait(9500);
  expect(app.shows("text:Saved settings")).toBe(true);
  await app.wait(1000);
  expect(app.shows("text:Saved settings")).toBe(false);

  // Error toasts, unified option-object toasts, and FloatingNotice share the same 10s timer.
  await app.press("label:push-error");
  await app.press("label:push-options");
  await app.press("label:show-deleted-notice");
  await app.waitFor("text:Action failed");
  await app.waitFor("text:Deleted item via options");
  await app.waitFor("text:Deleted item via notice");
  await app.wait(8500);
  expect(app.shows("text:Action failed")).toBe(true);
  expect(app.shows("text:Deleted item via options")).toBe(true);
  expect(app.shows("text:Deleted item via notice")).toBe(true);
  await app.wait(2000);
  expect(app.shows("text:Action failed")).toBe(false);
  expect(app.shows("text:Deleted item via options")).toBe(false);
  expect(app.shows("text:Deleted item via notice")).toBe(false);

  // FloatingNotice with action={undefined} or actionLabel (non-persistent) also auto-dismisses after 10s,
  // while explicit persistent notices stay until closed.
  await app.press("label:show-undefined-action");
  await app.press("label:show-scoped");
  await app.press("label:show-persistent");
  await app.waitFor("undefined-action-notice");
  await app.waitFor("scoped-notice");
  await app.waitFor("persistent-notice");
  await app.wait(10500);
  expect(app.shows("undefined-action-notice")).toBe(false);
  expect(app.shows("scoped-notice")).toBe(false);
  expect(app.shows("persistent-notice")).toBe(true);
});

test("unified notifications expire after 10s even when inactive/background, and pause only on active hover", async () => {
  const app = await open("./fixtures/toastFixture.tsx", { ...DESKTOP, clock: {} });

  await app.setLifecycle("background");
  await app.press("label:push-success");
  await app.press("label:push-error");
  await app.press("label:show-deleted-notice");
  await app.waitFor("text:Saved settings");
  await app.waitFor("text:Action failed");
  await app.waitFor("text:Deleted item via notice");
  await app.wait(10500);
  expect(app.shows("text:Saved settings")).toBe(false);
  expect(app.shows("text:Action failed")).toBe(false);
  expect(app.shows("text:Deleted item via notice")).toBe(false);

  await app.setLifecycle("active");
  await app.press("label:push-success");
  await app.hover("text:Saved settings");
  await app.wait(10500);
  expect(app.shows("text:Saved settings")).toBe(true);
  await app.hover("label:push-success");
  await app.wait(10500);
  expect(app.shows("text:Saved settings")).toBe(false);

  // Losing active lifecycle while hovered clears the hover pause so the toast still expires.
  await app.press("label:show-deleted-notice");
  await app.waitFor("text:Deleted item via notice");
  await app.hover("text:Deleted item via notice");
  await app.wait(5000);
  expect(app.shows("text:Deleted item via notice")).toBe(true);
  await app.setLifecycle("inactive");
  await app.wait(10500);
  expect(app.shows("text:Deleted item via notice")).toBe(false);
});

test("ToastHost stays anchored at the bottom-left on compact viewports too", async () => {
  const app = await open("./fixtures/toastFixture.tsx", { ...PHONE, clock: {} });

  await app.press("label:push-success");
  await app.waitFor("text:Saved settings");
  const pos = app.layout("text:Saved settings");
  expect(pos).not.toBeNull();
  expect(pos!.x).toBeLessThan(PHONE.width / 3);
  expect(pos!.y).toBeGreaterThan(PHONE.height / 2);
});

test("Windows toast shows its copy button on hover and copies the full error", async () => {
  const app = await open("./fixtures/toastFixture.tsx", { ...DESKTOP, platform: "windows" });
  const message = `Failed to open folder: ${"long-directory/".repeat(24)}missing-folder`;
  const toast = `label:${message}`;
  const copy = `${toast} >> id:toast-copy`;

  await app.press("push-long-error");
  await app.waitFor(toast);
  expect(app.viewStyle(copy)?.effectiveOpacity ?? 0).toBe(0);
  const before = app.layout(toast);
  const body = toast + " >> id:toast-message";
  const restingWidth = app.layout(body)!.width;

  await app.hover(body);
  expect(app.viewStyle(copy)?.effectiveOpacity).toBe(1);
  expect(app.layout(toast)).toEqual(before);
  expect(restingWidth - app.layout(body)!.width).toBeGreaterThanOrEqual(app.layout(copy)!.width);
  await app.hover("push-long-error");
  expect(app.viewStyle(copy)?.effectiveOpacity ?? 0).toBe(0);
  expect(app.layout(body)!.width).toBe(restingWidth);
  await app.hover(body);
  // Crossing the gap between the message and the button keeps the action visible.
  await app.hover(`${toast} >> id:toast-copy-gap`);
  expect(app.viewStyle(copy)?.effectiveOpacity).toBe(1);
  await app.hover(copy);
  expect(app.viewStyle(copy)?.effectiveOpacity).toBe(1);
  await app.press(copy);
  await app.waitUntil(() => app.clipboard() === message);
  await app.waitFor("label:Copied");

  await app.press(`${toast} >> id:toast-dismiss`);
  await app.waitFor(toast, { state: "gone" });
  await app.press("push-success");
  const shortClose = "label:Saved settings >> id:toast-dismiss";
  await app.waitFor(shortClose);
  const closePosition = app.layout(shortClose);
  await app.hover(shortClose);
  expect(app.layout(shortClose)).toEqual(closePosition);
  await app.press(shortClose);
  await app.waitFor("label:Saved settings", { state: "gone" });
});

for (const size of [DESKTOP, PHONE]) {
  test(`notifications float and leave the content bounds unchanged at width ${size.width}`, async () => {
    const app = await open("./fixtures/toastFixture.tsx", { ...size, clock: {} });
    const content = () => app.layout("id:content-after-notice");
    const before = content();
    expect(before!.height).toBeGreaterThan(100);
    await app.press("show-scoped");
    await app.waitFor("scoped-notice");
    await app.press("push-success");
    const scoped = app.layout("scoped-notice")!;
    const toast = app.layout("label:Saved settings")!;
    expect(scoped.x).toBe(toast.x);
    expect(scoped.x).toBeLessThan(32);
    expect(scoped.y + scoped.height).toBeLessThanOrEqual(toast.y);
    expect(Math.abs(size.height - toast.y - toast.height)).toBeLessThan(32);
    expect(content()).toEqual(before);
    await app.press("label:Saved settings >> id:toast-dismiss");
    await app.waitUntil(() => !app.shows("text:Saved settings"));
    expect(content()).toEqual(before);
    await app.press("Resolve");
    await app.waitUntil(() => !app.shows("scoped-notice"));
    expect(content()).toEqual(before);
  });
}

test("a notification from a dialog stays actionable over the backdrop and preserves the dialog geometry", async () => {
  const app = await open("./fixtures/toastFixture.tsx", DESKTOP);
  await app.press("push-success");
  await app.press("open-modal");
  await app.waitFor("validate");
  const before = app.layout("id:modal-content");
  await app.press("validate");
  await app.waitFor("Try again");
  expect(app.layout("id:modal-content")).toEqual(before);
  await app.press("Try again");
  await app.waitUntil(() => !app.shows("Validation failed"));
  expect(app.layout("id:modal-content")).toEqual(before);
});

test("phone notifications stay above the modal footer and leave its buttons clickable", async () => {
  const app = await open("./fixtures/toastFixture.tsx", { ...PHONE, clock: {} });
  await app.press("push-success");
  await app.press("open-modal");
  await app.waitFor("close-modal");
  const footer = app.layout("id:modal-footer")!;
  const toast = app.layout("label:Saved settings")!;
  expect(toast.y + toast.height).toBeLessThanOrEqual(footer.y);
  await app.press("close-modal");
  await app.waitUntil(() => !app.shows("id:modal-content"));
  // Closing the dialog leaves the active notification with the window host.
  expect(app.shows("text:Saved settings")).toBe(true);
});

test("bottom-left Settings button highlights without a border and toggles Settings closed on second press", async () => {
  const host = fleetObpHost(createBackend(), {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 1,
      full: true,
      devices: [fleetDeviceRow("dev-a", "MacBook", [], { hostKind: "desktop" })],
      removedDeviceIds: [],
      totals: { running: 0, waiting: 0, unread: 0 },
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("Settings");

  // First click enters Settings; the button highlights with an active background and selected state.
  await app.press("Settings");
  await app.waitFor("Interface language");
  expect(app.accessibility("Settings")?.selected).toBe(true);
  expect(app.viewStyle("Settings")?.backgroundColor).toBeDefined();

  // Second click exits Settings back to the prior scene.
  await app.press("Settings");
  await app.waitUntil(() => !app.shows("Interface language"));
  expect(app.accessibility("Settings")?.selected).toBe(false);
});

test("Windows keeps navigation in the system caption row above the workbench", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    platform: "windows", width: 1440, height: 900, host: { handlers: backend.handlers },
  });
  await app.waitFor("toggle-drawer");
  const titleBar = app.layout("id:windows-title-bar")!;
  expect(titleBar.x).toBe(0);
  expect(titleBar.y).toBe(0);
  expect(titleBar.width).toBe(1440);
  expect(titleBar.height).toBe(layout.windowsTitleBarHeight);
  const canvas = app.layout("id:shell-canvas")!;
  expect(canvas.y).toBe(titleBar.height);
  expect(canvas.height).toBe(900 - titleBar.height);
  const toggle = app.layout("toggle-drawer")!;
  expect(toggle.y + toggle.height).toBeLessThanOrEqual(titleBar.height);
  expect(app.layout("topbar-nav-forward")!.x).toBeGreaterThan(toggle.x);
  expect(app.shows("nav-back")).toBe(false);

  await openSession(app, "NSH skeleton");
  await app.waitFor("id:session-title");
  expect(app.layout("id:session-title")!.width).toBeGreaterThan(0);
  await app.press("id:session-split-toggle");
  await app.waitFor("session-pane-close-1");
  expect(app.layout("id:session-header")!.y).toBe(titleBar.height);
  expect(app.layout("id:secondary-session-header")!.y).toBe(titleBar.height);
  expect(app.shows("id:window-caption-divider")).toBe(false);
  await app.press("session-pane-close-1");
  await app.waitUntil(() => !app.shows("id:secondary-session-header"));
  expect(app.shows("id:window-caption-divider")).toBe(false);

  await app.press("Settings");
  await app.waitFor("nav-settings-page-general");
  expect(app.layout("settings-scope-list")!.y).toBe(titleBar.height + space.sm);
  expect(app.layout("settings-scope-list")!.x).toBe(0);
  expect(app.layout("id:settings-caption-drag-strip")!.y).toBe(titleBar.height);
  expect(app.shows("id:window-caption-divider")).toBe(false);
  await app.press("toggle-drawer");
  await app.waitFor("topbar-nav-back");
  expect(app.layout("toggle-drawer")).toEqual(toggle);
  expect(app.layout("topbar-nav-back")!.y).toBeLessThan(titleBar.height);
  expect(app.shows("id:scene-top-bar")).toBe(false);
  expect(app.layout("id:shell-canvas")!.x).toBe(0);
  await app.press("toggle-drawer");
  await app.press("id:nav-settings-button");
  await app.press("global-search-trigger");
  await app.type("global-search-input", ">agents");
  await app.press("id:global-search-item-command:agents");
  await app.setViewport(960, 800);
  expect(app.shows("id:windows-title-bar")).toBe(true);
  expect(app.layout("id:windows-title-bar")!.width).toBe(960);
});

test("Windows keeps the tool picker label at its natural width when the inspector narrows", async () => {
  const cases = [
    ["zh-CN", "更改", 14],
    ["zh-TW", "瀏覽器", 20],
    ["en-US", "Whiteboard", 14],
    ["en-US", "Whiteboard", 20],
  ] as const;
  for (const [language, label, fontSize] of cases) {
    const backend = createBackend({
      configs: { app: { language } },
      fontPreference: { uiSize: { level: "custom", customPx: fontSize } },
    });
    const app = await open("./fixtures/windowsCaptionApp.tsx", {
      platform: "windows", width: 1440, height: 900, host: { handlers: backend.handlers },
      storage: { "openbitfun.nsh.locale.v1": language },
    });
    await openSession(app, "NSH skeleton");
    await app.press("id:session-tools-toggle");
    await app.waitFor("aux-split-handle-right");
    await app.drag("aux-split-handle-right", { x: 100 });
    await app.waitFor("id:aux-tab-picker");
    await app.press("id:aux-tab-picker");
    await app.press(`role:listbox >> label:${label}`);
    const text = `id:aux-tab-picker >> text:${label}`;
    await app.waitFor(text);
    const naturalWidth = app.layout(text)!.width;
    expect(naturalWidth).toBeGreaterThan(fontSize);
    await app.drag("aux-split-handle-right", { x: 400 });
    expect(app.layout(text)!.width).toBeGreaterThanOrEqual(naturalWidth - 1);
    const picker = app.layout("id:aux-tab-picker")!;
    expect(picker.x + picker.width).toBeLessThanOrEqual(app.layout("aux-dock-toggle")!.x);
    const close = app.layout("aux-close")!;
    expect(close.x + close.width).toBeLessThanOrEqual(1440);
  }
});

test("desktop workbench tabs keep leading icons aligned as close buttons and dividers appear", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    platform: "windows", width: 1440, height: 900, host: { handlers: backend.handlers },
  });
  const first = "id:workbench-session-/session-1";
  const second = "id:workbench-session-/session-2";
  const home = "id:workbench-scene-overview";
  const board = "id:workbench-scene-task-board";
  await openSession(app, "NSH skeleton");
  await openSession(app, "Terminal migration");
  await app.press("nav-overview");
  await app.press("nav-task-board");
  await app.waitFor(board);
  await app.hover("nav-task-board");

  const tabFrames = () => [first, second, home, board].map(tab => app.layout(tab));
  const dividerOpacities = () => [second, home, board].map(tab => app.viewStyle(`${tab}-divider`)?.opacity);
  const frames = tabFrames();
  expect(app.layout(home)!.width).toBeLessThan(app.layout(second)!.width);
  expect(app.shows(`${first}-divider`)).toBe(false);
  expect(dividerOpacities()).toEqual([1, 1, 0]);

  const homeTab = app.layout(home)!;
  const homeIcon = app.layout(`${home}-leading`)!;
  const homeLabel = `${home} >> text:Home`;
  const homeTitle = app.layout(homeLabel)!;
  const leadingOffsets = () => [first, second, home, board].map(tab =>
    app.layout(`${tab}-leading`)!.x - app.layout(tab)!.x);
  expect(leadingOffsets()).toEqual([8, 8, 8, 8]);
  expect(homeTab.width).toBe(135);
  expect([homeIcon.width, homeIcon.height]).toEqual([12, 12]);
  expect(app.spanStyle(homeLabel).fontSize).toBe(12);
  expect(app.layout("id:workbench-new-tab")!.height).toBe(homeTab.height);
  expect(homeIcon.x + homeIcon.width).toBeLessThan(homeTitle.x);
  expect(homeTitle.x - (homeIcon.x + homeIcon.width)).toBeLessThanOrEqual(10);
  await app.hover(home);
  const close = app.layout(`${home}-close`)!;
  expect(close.x).toBeGreaterThan(homeTitle.x + homeTitle.width);
  expect(close.x + close.width).toBeLessThan(homeTab.x + homeTab.width);
  const leadingInset = homeIcon.x - homeTab.x;
  const closeGlyphInset = (homeTab.x + homeTab.width) - (close.x + close.width) + (close.width - homeIcon.width) / 2;
  expect(Math.abs(leadingInset - closeGlyphInset)).toBeLessThanOrEqual(1);
  expect(app.viewStyle(`${home}-close`)?.effectiveOpacity).toBe(1);
  expect(app.layout(`${home}-leading`)).toEqual(homeIcon);
  expect(app.layout(homeLabel)).toEqual(homeTitle);

  await app.hover(second);
  expect(dividerOpacities()).toEqual([0, 0, 0]);
  expect(tabFrames()).toEqual(frames);
  await app.hover(first);
  expect(dividerOpacities()).toEqual([0, 1, 0]);
  await app.hover("nav-task-board");
  expect(dividerOpacities()).toEqual([1, 1, 0]);

  await app.press(second);
  await app.waitFor("Port the terminal.");
  await app.hover("nav-task-board");
  expect(dividerOpacities()).toEqual([0, 0, 1]);
  expect(leadingOffsets()).toEqual([8, 8, 8, 8]);
  expect(tabFrames().map(frame => frame?.width)).toEqual(frames.map(frame => frame?.width));
});

test("desktop workbench tabs compress before overflowing, auto-scroll the active tab, and recover cleanly when widened back", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    platform: "windows", width: 1440, height: 900, reducedMotion: true, host: { handlers: backend.handlers },
  });
  const strip = "id:workbench-tab-scroll";
  const left = "id:workbench-scroll-left";
  const right = "id:workbench-scroll-right";
  const plus = "id:workbench-new-tab";
  const first = "id:workbench-session-/session-1";
  const second = "id:workbench-session-/session-2";
  const home = "id:workbench-scene-overview";
  const board = "id:workbench-scene-task-board";
  const files = "id:workbench-scene-files";
  const library = "id:workbench-library-agents";
  await openSession(app, "NSH skeleton");
  await openSession(app, "Terminal migration");
  await app.press("nav-overview");
  await openToolScene(app, "files");
  await app.waitFor(files);
  await app.press("nav-task-board");
  await app.waitFor(board);
  expect(app.shows(left)).toBe(false);
  expect(app.shows(right)).toBe(false);
  const fullWidth = app.layout(second)!.width;

  // Moderate narrowing compresses all 5 tabs evenly instead of immediately clipping them into scroll mode.
  await app.setViewport(960, 900);
  await app.waitUntil(() => (app.layout(second)?.width ?? fullWidth) < fullWidth);
  const compressed = [first, second, home, files, board].map(id => app.layout(id)!);
  expect(compressed.every(frame => frame.width < fullWidth)).toBe(true);
  expect(compressed.every(frame => !frame.clipped)).toBe(true);
  expect(app.shows(left)).toBe(false);
  expect(app.shows(right)).toBe(false);

  // Adding a 6th tab exceeds the readable compression floor, auto-scrolls the active tab into view,
  // and places scroll buttons cleanly outside the tab scroll viewport without overlap.
  await app.press("global-search-trigger");
  await app.type("global-search-input", ">agents");
  await app.press("id:global-search-item-command:agents");
  await app.waitFor(library);
  await app.waitFor(left);
  expect(app.shows(right)).toBe(false);
  expect(app.layout(library)?.clipped).toBe(false);
  const tabViewport = app.layout(strip)!;
  const tab = app.layout(library)!;
  const leftButton = app.layout(left)!;
  expect(leftButton.y).toBe(tab.y);
  expect(leftButton.height).toBe(tab.height);
  expect(leftButton.width).toBe(tab.height);
  expect(leftButton.height).toBeLessThanOrEqual(tabViewport.height);
  expect(leftButton.x + leftButton.width).toBeLessThanOrEqual(tabViewport.x);

  // Scrolling left exposes earlier tabs and shows the right scroll button cleanly outside the scroll viewport.
  await app.press(left);
  await app.waitFor(right);
  expect(app.shows(left)).toBe(false);
  const rightViewport = app.layout(strip)!;
  const rightButton = app.layout(right)!;
  expect(rightButton.x).toBeGreaterThanOrEqual(rightViewport.x + rightViewport.width);
  expect(app.layout(first)?.clipped).toBe(false);
  expect(app.shows(plus)).toBe(true);

  // Scrolling right brings the rightmost tab back into view.
  await app.press(right);
  await app.waitFor(right, { state: "gone" });
  expect(app.shows(left)).toBe(true);
  expect(app.layout(library)?.clipped).toBe(false);

  // Widening back removes both overflow scroll buttons and recovers the first tab cleanly to the leading edge.
  await app.setViewport(1440, 900);
  await app.waitFor(left, { state: "gone" });
  expect(app.shows(right)).toBe(false);
  const wideStrip = app.layout(strip)!;
  const wideFirst = app.layout(first)!;
  const wideLast = app.layout(library)!;
  const widePlus = app.layout(plus)!;
  expect(wideFirst.clipped).toBe(false);
  expect(app.layout(second)?.clipped).toBe(false);
  expect(wideLast.clipped).toBe(false);
  expect(Math.abs((wideFirst.x - wideStrip.x) - space.xs)).toBeLessThanOrEqual(1);
  expect(widePlus.x - (wideLast.x + wideLast.width)).toBeLessThanOrEqual(space.xs * 2 + 2);

  // Narrowing again keeps the active rightmost tab visible and shows left scroll affordance.
  await app.setViewport(960, 900);
  await app.waitFor(left);
  expect(app.layout(library)?.clipped).toBe(false);
});

test("narrowing the conversation pane beside docked Files compresses two tabs cleanly and recovers after overflow", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    platform: "macos", width: 1280, height: 900, reducedMotion: true, host: { handlers: backend.handlers },
  });
  const strip = "id:workbench-tab-scroll";
  const left = "id:workbench-scroll-left";
  const first = "id:workbench-session-/session-1";
  const second = "id:workbench-session-/session-2";
  const plus = "id:workbench-new-tab";

  await openSession(app, "NSH skeleton");
  await openSession(app, "Terminal migration");
  await app.press(first);
  await app.waitFor("Port the session list.");

  await app.press("id:session-tools-toggle");
  await app.waitFor("id:session-panel-docked-pane");
  await app.press("Files");
  await app.drag("aux-split-handle-right", { x: -500, y: 0 });

  // Two tabs compress evenly inside the narrow left conversation pane without clipping or scroll buttons.
  const narrowFirst = app.layout(first)!;
  const narrowSecond = app.layout(second)!;
  expect(narrowFirst.clipped).toBe(false);
  expect(narrowSecond.clipped).toBe(false);
  expect(narrowFirst.width).toBe(narrowSecond.width);
  expect(narrowFirst.width).toBeLessThan(150);
  expect(app.shows(left)).toBe(false);

  // Opening a 3rd session tab while narrow enters scroll mode cleanly; widening back recovers tab 1 completely.
  await app.press(plus);
  await app.waitFor(left);
  expect(app.layout(first)?.clipped).toBe(true);

  await app.drag("aux-split-handle-right", { x: 450, y: 0 });
  await app.waitFor(left, { state: "gone" });

  const recoveredStrip = app.layout(strip)!;
  const recoveredFirst = app.layout(first)!;
  const recoveredSecond = app.layout(second)!;
  const recoveredPlus = app.layout(plus)!;
  expect(recoveredFirst.clipped).toBe(false);
  expect(recoveredSecond.clipped).toBe(false);
  expect(Math.abs((recoveredFirst.x - recoveredStrip.x) - space.xs)).toBeLessThanOrEqual(1);
  expect(recoveredPlus.x - (recoveredStrip.x + recoveredStrip.width)).toBeLessThanOrEqual(space.xs + 1);
});

for (const action of ["archive", "delete"] as const) {
  test(`sidebar ${action} closes the background session tab and keeps the current conversation open`, async () => {
    const backend = createBackend();
    const app = await open("./fixtures/windowsCaptionApp.tsx", {
      platform: "windows", width: 1440, height: 900, host: { handlers: backend.handlers },
    });
    const first = "id:workbench-session-/session-1";
    const second = "id:workbench-session-/session-2";
    await openSession(app, "NSH skeleton");
    await app.waitFor(first);
    await openSession(app, "Terminal migration");
    await app.waitFor(second);

    async function removeFromSidebar(sessionId: string) {
      await app.hover(`id:sidebar-session-${sessionId} >> nth=0`);
      await app.press(`sidebar-session-actions-${sessionId}`);
      await app.press(`session-menu-${action}-${sessionId}`);
      if (action === "delete") await app.press("session-delete-confirm");
    }
    await removeFromSidebar("session-1");
    await app.waitFor(first, { state: "gone" });
    expect(app.shows(second)).toBe(true);
    expect(app.shows("Port the terminal.")).toBe(true);

    await removeFromSidebar("session-2");
    await app.waitFor(second, { state: "gone" });
  });
}

test("desktop workbench tabs keep sessions, Home, and Routines reachable from the caption", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: unknown };
    if (action !== "list_cron_jobs" && action !== "preview_cron_occurrences") return invoke(data);
    backend.calls.push({ action, request, raw: false });
    return { ok: true, value: action === "list_cron_jobs" ? [] : { jobs: [] }, transport: "dev" };
  };
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    platform: "windows", width: 1440, height: 900, host: { handlers: backend.handlers },
  });
  const first = "id:workbench-session-/session-1";
  const second = "id:workbench-session-/session-2";
  await openSession(app, "NSH skeleton");
  await app.waitFor(first);
  await openSession(app, "Terminal migration");
  await app.waitFor(second);
  await app.press(first);
  await app.waitFor("Port the session list.");
  await app.rightClick(second);
  await app.press("workbench-pin-tab");
  expect(app.layout(second)!.x).toBeLessThan(app.layout(first)!.x);
  await app.rightClick(second);
  await app.waitFor("Unpin");
  await app.press("workbench-pin-tab");

  await app.press("nav-overview");
  await app.waitFor("id:personal-overview");
  await app.waitUntil(() => backend.calls.some(call => call.action === "get_personal_overview"));
  const overviewTabY = app.layout("id:workbench-scene-overview")!.y;
  expect(overviewTabY).toBeGreaterThanOrEqual(layout.windowsTitleBarHeight);
  expect(overviewTabY).toBeLessThan(layout.windowsTitleBarHeight + layout.topBarHeight);
  await app.press("id:overview-agents");
  await app.waitFor("id:workbench-library-agents");
  await app.waitFor("agents-toolbar");
  await app.press("id:workbench-scene-overview");

  await app.press("nav-task-board");
  await app.waitFor("routines-new");
  await app.waitFor("No routines yet");
  await app.waitUntil(() => backend.calls.some(call => call.action === "list_cron_jobs"));
  await app.press("routines-cal-next");
  await app.press("routines-cal-today");
  const today = dateKeyOf(new Date());
  await app.press(`label:routines-day-${today}`);
  await app.waitFor("task-board-clear-day");
  await app.press("task-board-clear-day");
  await app.waitFor("task-board-clear-day", { state: "gone" });
  await app.press("routines-new");
  await app.waitFor("routine-name-input");
  await app.press("routine-cancel");
  const board = "id:workbench-scene-task-board";
  await app.hover(board);
  await app.press(`${board}-close`);
  await app.press("id:workbench-scene-overview");
  await app.waitFor("id:personal-overview");
  await app.waitFor(board, { state: "gone" });
  await app.press(second);
  await app.waitFor("Port the terminal.");
});

test("Home resource buttons fill their tiles within the centered content column", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    platform: "windows", width: 1440, height: 1300, host: { handlers: backend.handlers },
  });
  await app.press("nav-overview");
  await app.waitFor("id:overview-agents");

  const group = app.layout("id:overview-agent-resources")!;
  const agents = app.layout("id:overview-agents")!;
  const assistants = app.layout("id:overview-assistants")!;
  expect(agents.x).toBe(group.x);
  expect(assistants.x + assistants.width).toBe(group.x + group.width);
  expect(assistants.x).toBe(agents.x + agents.width);
  expect([agents.y, agents.height]).toEqual([group.y, group.height]);
  expect([assistants.y, assistants.height]).toEqual([group.y, group.height]);
  expect(Math.abs(agents.width - assistants.width)).toBeLessThanOrEqual(1);
  const dividerId = "id:overview-assistants-divider";
  const divider = app.layout(dividerId)!;
  expect([divider.x, divider.width, divider.height]).toEqual([assistants.x, 1, space.x6l]);
  expect(Math.abs((divider.y - assistants.y) * 2 + divider.height - assistants.height)).toBeLessThanOrEqual(1);
  const dividerOpacity = () => app.viewStyle(dividerId)?.opacity;
  expect(dividerOpacity()).toBe(1);
  await app.hover("id:overview-agents");
  expect(dividerOpacity()).toBe(0);
  await app.hover("id:overview-assistants");
  expect(dividerOpacity()).toBe(0);
  await app.hover("id:overview-apps");
  expect(dividerOpacity()).toBe(1);

  await app.waitFor("id:overview-activity");
  expect(app.texts()).toContain("Total tokens · 30 days");
  expect(app.texts()).toContain("Requests · 30 days");
  expect(app.texts()).toContain("42");
  const usageLabels = () => ["Total tokens · 30 days", "Requests · 30 days", "Daily token peak"]
    .map(label => app.layout(`text:${label}`)!);
  const [tokens, requests, peak] = usageLabels();
  expect(tokens.height).toBe(peak.height);
  expect(tokens.y).toBe(requests.y);
  expect(tokens.y).toBe(peak.y);
  expect(app.viewStyle("id:overview-activity")?.backgroundColor ?? null).toBeNull();

  const scene = app.layout("id:personal-overview")!;
  const column = app.layout("id:overview-content")!;
  expect(column.width).toBe((layout.conversationWidth + space.x3l * 2) * 3 / 4);
  expect(Math.abs((column.x - scene.x) * 2 + column.width - scene.width)).toBeLessThanOrEqual(1);

  for (const [resource, destination, edge] of [
    ["agents", "id:workbench-library-agents", "end"],
    ["assistants", "id:workbench-library-assistants", "start"],
    ["apps", "id:workbench-library-spaces", "end"],
    ["discover-skills", "label:skills-tab-marketplace", "start"],
    ["installed-skills", "label:skills-tab-installed", "end"],
  ]) {
    const selector = `id:overview-${resource}`;
    const tile = app.layout(selector)!;
    await app.press(selector, { position: { x: edge === "start" ? 0.5 : tile.width - 1, y: tile.height / 2 } });
    await app.waitFor(destination);
    if (resource.endsWith("skills")) {
      expect(app.accessibility(destination)?.selected).toBe(true);
    }
    await app.press("id:workbench-scene-overview");
    await app.waitFor("id:overview-agents");
  }

  await app.setViewport(375, 1300);
  const [narrowTokens, narrowRequests, narrowPeak] = usageLabels();
  expect(narrowTokens.y).toBe(narrowRequests.y);
  expect(narrowPeak.y).toBeGreaterThan(narrowRequests.y + narrowRequests.height);
  await app.setViewport(340, 1300);
  const narrowScene = app.layout("id:personal-overview")!;
  expect(app.layout("id:overview-content")?.width).toBe(narrowScene.width);
  const stackedAgents = app.layout("id:overview-agents")!;
  const stackedAssistants = app.layout("id:overview-assistants")!;
  expect(stackedAgents.x).toBe(stackedAssistants.x);
  expect(stackedAgents.width).toBe(stackedAssistants.width);
  expect(stackedAssistants.y).toBe(stackedAgents.y + stackedAgents.height);
  const stackedDivider = app.layout(dividerId)!;
  expect([stackedDivider.y, stackedDivider.width, stackedDivider.height]).toEqual([stackedAssistants.y, space.x6l, 1]);
  expect(Math.abs((stackedDivider.x - stackedAssistants.x) * 2 + stackedDivider.width - stackedAssistants.width)).toBeLessThanOrEqual(1);
});

test("Home metrics keep narrow labels and large numbers on the same row", async () => {
  for (const [language, customPx, requests] of [
    ["en-US", 20, "Requests · 30 days"],
    ["zh-CN", 14, "请求数 · 30 天"],
    ["zh-TW", 20, "請求數 · 30 天"],
  ] as const) {
    const backend = createBackend({ configs: { app: { language } }, fontPreference: { uiSize: { level: "custom", customPx } } });
    const app = await open("./fixtures/windowsCaptionApp.tsx", {
      platform: "windows", width: 1440, height: 900, host: { handlers: backend.handlers },
    });
    await app.press("nav-overview");
    await app.waitFor(`text:${requests}`);
    for (const width of [340, 320]) {
      await app.setViewport(width, 1300);
      const label = app.layout(`text:${requests}`)!;
      const value = app.layout("text:42")!;
      expect(label.x + label.width).toBeLessThan(value.x);
      expect(value.x + value.width).toBeLessThan(width);
      expect(Math.abs(label.y + label.height / 2 - value.y - value.height / 2)).toBeLessThanOrEqual(1);
    }
  }
});

test("Windows scene and sidebar follow the active appearance's surface colors", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    platform: "windows", width: 1440, height: 900, host: { handlers: backend.handlers },
  });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("id:appearance-builtin-theme-select");
  for (const id of ["openbitfun-dark", "openbitfun-light", "openbitfun-monochrome", "openbitfun-tokyo-night"] as const) {
    await app.press("id:appearance-builtin-theme-select");
    await app.press(`appearance-theme-${id}`);
    const palette = getAppearancePreset(id).palette;
    await app.waitUntil(() => app.viewStyle("id:docked-sidebar")?.backgroundColor === palette.chromeBg + "ff");
    expect(app.viewStyle("id:shell-canvas")?.backgroundColor).toBe(palette.canvas + "ff");
  }
  await app.press("id:appearance-builtin-theme-select");
  await app.press("appearance-theme-system");
  await app.waitUntil(() => backend.calls.some(call => call.action === "set_config" &&
    (call.request as { path?: string; value?: string }).path === "appearance.selection" &&
    (call.request as { value?: string }).value === "system"));
});

test("workbench and AuxPane active tabs share a canvas selection across appearances", async () => {
  const presets = [
    "openbitfun-dark",
    "openbitfun-light",
    "openbitfun-monochrome",
    "openbitfun-china-style",
    "openbitfun-tokyo-night",
  ] as const;

  for (const id of presets) {
    const backend = createBackend();
    const expected = getAppearancePreset(id).palette;
    const app = await open("./fixtures/windowsCaptionApp.tsx", {
      platform: "windows",
      width: 1600,
      height: 900,
      reducedMotion: true,
      storage: {
        "openbitfun.nsh.appearance-id.v1": id,
        "openbitfun.nsh.shell-layout.v1": JSON.stringify({ auxPaneWidth: 680 }),
      },
      host: { handlers: backend.handlers },
    });
    const first = "id:workbench-session-/session-1";
    const second = "id:workbench-session-/session-2";
    await openSession(app, "NSH skeleton");
    await openSession(app, "Terminal migration");
    await app.waitFor(second);

    await app.press("id:session-tools-toggle");
    await app.waitFor("id:aux-pane-header");
    await app.waitFor("id:aux-tab-selection-capsule");

    const documentTab = app.layout(`${second}-surface`)!;
    const toolTab = app.layout("label:aux-tab-files")!;
    expect(toolTab.height).toBe(documentTab.height);
    expect(Math.abs(toolTab.y - documentTab.y)).toBeLessThanOrEqual(1);

    const sidebarBg = expected.chromeBg + "ff";
    await app.waitUntil(() => app.viewStyle("id:docked-sidebar")?.backgroundColor === sidebarBg);
    const selection = app.viewStyle(`${second}-surface`)?.backgroundColor;
    expect(selection).toBeTruthy();
    expect(selection).not.toBe(sidebarBg);
    expect(selection).not.toBe(expected.canvas + "ff");
    if (expected.panelHover.startsWith("#")) expect(selection).toBe(expected.panelHover + "ff");
    expect(app.viewStyle(`${first}-surface`)?.backgroundColor ?? null).toBeNull();
    expect(app.viewStyle("id:aux-tab-selection-capsule")?.backgroundColor).toBe(selection);

    if (id === "openbitfun-monochrome") {
      // Monochrome has a light canvas and a dark sidebar. Use canvas text on both rows.
      expect(app.spanStyle(`${second} >> text:Terminal migration`).color).toBe(expected.text + "ff");
      expect(app.spanStyle("label:aux-tab-files >> text:Files").color).toBe(expected.text + "ff");
    }

    await app.press("aux-tab-git");
    await app.waitFor("label:aux-tab-git >> text:Changes");
    expect(app.viewStyle("id:aux-tab-selection-capsule")?.backgroundColor).toBe(selection);
    if (id === "openbitfun-monochrome") {
      expect(app.spanStyle("label:aux-tab-git >> text:Changes").color).toBe(expected.text + "ff");
    }

    await app.press(first);
    await app.waitUntil(() => app.viewStyle(`${first}-surface`)?.backgroundColor === selection);
    expect(app.viewStyle(`${second}-surface`)?.backgroundColor ?? null).toBeNull();
  }
});

test("macOS shares the window inset across the sidebar and canvas edges", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.waitFor("Settings");
  const canvas = app.layout("id:shell-canvas")!;
  const sidebar = app.layout("id:docked-sidebar")!;
  const splitter = app.layout("nav-split-handle")!;
  expect(sidebar.x).toBe(6);
  expect(sidebar.y).toBe(canvas.y);
  expect(app.layout("global-search-trigger")!.x).toBe(sidebar.x + space.sm);
  expect(sidebar.x + sidebar.width).toBe(layout.navDefaultWidth);
  expect(splitter.x + splitter.width / 2).toBe(sidebar.x + sidebar.width);
  expect(canvas.x).toBe(sidebar.x + sidebar.width);
  expect(canvas.y).toBe(6);
  expect(canvas.x + canvas.width).toBe(DESKTOP.width - 6);
  expect(canvas.y + canvas.height).toBe(DESKTOP.height - 6);
  expect(app.shows("id:windows-title-bar")).toBe(false);
  await app.press("Settings");
  await app.waitFor("nav-settings-page-general");
  expect(app.shows("id:settings-caption-drag-strip")).toBe(false);
  expect(app.shows("id:window-caption-divider")).toBe(false);

  await app.press("toggle-drawer");
  await app.waitUntil(() => !app.shows("id:docked-sidebar"));
  expect(app.shows("id:collapsed-nav-divider")).toBe(false);
  const { x, y, width, height } = app.layout("id:shell-canvas")!;
  expect([x, y, width, height]).toEqual([6, 6, DESKTOP.width - 12, DESKTOP.height - 12]);
});

test("macOS navigation matches the size and alignment of the caption actions", async () => {
  const backend = createBackend();
  backend.handlers["openbitfun.windowChrome"] = () => ({
    ok: true,
    value: { native: true, platform: "macos", overlayTrafficLights: true },
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  const centerY = (selector: string) => {
    const { y, height } = app.layout(selector)!;
    return y + height / 2;
  };
  const expectTitleBarCenter = (selector: string) => {
    expect(Math.abs(centerY(selector) - macWindowTitleBarHeight / 2)).toBeLessThanOrEqual(0.5);
  };
  const buttonSize = (selector: string) => {
    const { width, height } = app.layout(selector)!;
    return [width, height];
  };

  await openSession(app, "NSH skeleton");
  await app.waitFor("id:session-tools-toggle");
  const workspaceRow = app.layout("id:sidebar-workspace-row-workspace-1")!;
  const workspaceLabel = app.layout("id:sidebar-workspace-row-workspace-1 >> text:OpenBitFun")!;
  expect(Math.abs(workspaceRow.x - macWindowControlsInset)).toBeLessThanOrEqual(0.5);
  expect(app.layout("sidebar-device-tree >> text:Workspaces")!.x).toBe(workspaceRow.x);
  for (const [selector, label] of [["global-search-trigger", "Search everything"], ["nav-overview", "Home"]]) {
    expect(app.layout(selector)!.x).toBe(workspaceRow.x);
    expect(app.layout(`${selector} >> text:${label}`)!.x).toBe(workspaceLabel.x);
  }
  expect(app.layout("id:sidebar-account-label")!.x).toBe(workspaceLabel.x);
  expect(app.shows("id:collapsed-nav-divider")).toBe(false);
  const toggleX = app.layout("toggle-drawer")!.x;
  const actionSize = buttonSize("id:session-tools-toggle");
  expectTitleBarCenter("id:session-tools-toggle");
  for (const control of ["toggle-drawer", "nav-back", "nav-forward"]) {
    expectTitleBarCenter(control);
    expect(buttonSize(control)).toEqual(actionSize);
  }

  await app.press("toggle-drawer");
  await app.waitFor("id:session-header >> topbar-nav-back");
  expect(app.shows("id:scene-top-bar")).toBe(false);
  expect(app.layout("toggle-drawer")!.x).toBe(toggleX);
  const dividerId = "id:session-header >> id:collapsed-nav-divider";
  const divider = app.layout(dividerId)!;
  const forward = app.layout("topbar-nav-forward")!;
  expect([divider.width, divider.height]).toEqual([1, space.lg]);
  expect(divider.x).toBeGreaterThan(forward.x + forward.width);
  expect(divider.x + divider.width).toBeLessThan(app.layout("id:workbench-tabs")!.x);
  expectTitleBarCenter(dividerId);
  for (const control of ["toggle-drawer", "topbar-nav-back", "topbar-nav-forward", "thread-actions-trigger", "id:session-split-toggle"]) {
    expectTitleBarCenter(control);
    expect(buttonSize(control)).toEqual(actionSize);
  }

  await app.press("toggle-drawer");
  await openToolScene(app, "files");
  await app.waitFor("id:tool-pane-header");
  await app.press("toggle-drawer");
  await app.waitFor("id:tool-pane-header >> topbar-nav-back");
  expect(app.shows("id:scene-top-bar")).toBe(false);
  expectTitleBarCenter("toggle-drawer");
  expectTitleBarCenter("id:tool-pane-header >> id:collapsed-nav-divider");
  await app.press("topbar-nav-back");
  await app.waitFor("id:session-header >> topbar-nav-forward");
  expectTitleBarCenter("id:session-tools-toggle");
});

test("Windows compact chat window hosts native caption controls in a dedicated chrome title bar", async () => {
  const backend = createBackend();
  const opened: Array<{ id?: string; titleBar?: { style?: string; height?: number } | null }> = [];
  const app = await open("./fixtures/compactChatWindowApp.tsx", {
    platform: "windows",
    width: 400,
    height: 680,
    host: {
      handlers: {
        ...backend.handlers,
        "openbitfun.compactOpened": (payload: unknown) => {
          opened.push(payload as { id?: string; titleBar?: { style?: string; height?: number } | null });
          return null;
        },
      },
    },
  });

  await app.waitFor("id:compact-chat-windows-title-bar");
  await app.waitFor("id:compact-chat-header");
  expect(opened.length).toBe(1);
  expect(opened[0]?.titleBar).toEqual({ style: "hidden", height: 44 });

  const titleBar = app.layout("id:compact-chat-windows-title-bar")!;
  const header = app.layout("id:compact-chat-header")!;
  expect(titleBar.x).toBe(0);
  expect(titleBar.y).toBe(0);
  expect(titleBar.width).toBe(400);
  expect(titleBar.height).toBe(44);
  expect(header.x).toBe(0);
  expect(header.y).toBe(titleBar.y + titleBar.height);
  expect(header.height).toBe(44);

  // Header actions stay cleanly below the Windows title bar and omit the duplicate close button.
  const sessionsBtn = app.layout("label:compact-chat-sessions")!;
  const newBtn = app.layout("label:compact-chat-new-session")!;
  const pinBtn = app.layout("label:compact-chat-pin")!;
  const expandBtn = app.layout("label:compact-chat-expand")!;
  for (const box of [sessionsBtn, newBtn, pinBtn, expandBtn]) {
    expect(box.y).toBeGreaterThanOrEqual(titleBar.y + titleBar.height);
  }
  expect(newBtn.x + newBtn.width).toBeLessThanOrEqual(pinBtn.x);
  expect(pinBtn.x + pinBtn.width).toBeLessThanOrEqual(expandBtn.x);
  expect(expandBtn.x + expandBtn.width).toBeLessThanOrEqual(400);
  expect(app.shows("label:compact-chat-close")).toBe(false);

  // Switching to minimum width keeps the title bar full-width and header actions clear.
  await app.setViewport(340, 480);
  expect(app.layout("id:compact-chat-windows-title-bar")!.width).toBe(340);
  expect(app.layout("id:compact-chat-header")!.y).toBe(44);
  expect(app.layout("label:compact-chat-expand")!.x + app.layout("label:compact-chat-expand")!.width).toBeLessThanOrEqual(340);

  // Title bar follows the sidebar chrome palette across appearance presets.
  for (const id of ["openbitfun-dark", "openbitfun-light", "openbitfun-monochrome", "openbitfun-tokyo-night"] as const) {
    await app.host.send("openbitfun.compactControl", { appearanceId: id });
    const palette = getAppearancePreset(id).palette;
    await app.waitUntil(() => app.viewStyle("id:compact-chat-windows-title-bar")?.backgroundColor === palette.chromeBg + "ff");
    expect(app.spanStyle("id:compact-chat-windows-title-bar >> text:OpenBitFun").color).toBe(palette.chromeTextMuted + "ff");
  }

  // Fullscreen hides the Windows title bar; exiting restores it.
  await app.host.send("openbitfun.compactControl", { fullscreen: true, titleBarRight: 0 });
  await app.waitUntil(() => !app.shows("id:compact-chat-windows-title-bar"));
  expect(app.layout("id:compact-chat-header")!.y).toBe(0);
  expect(app.shows("label:compact-chat-close")).toBe(true);
  await app.host.send("openbitfun.compactControl", { fullscreen: false, titleBarRight: 138 });
  await app.waitFor("id:compact-chat-windows-title-bar");
  expect(app.layout("id:compact-chat-header")!.y).toBe(44);
  expect(app.shows("label:compact-chat-close")).toBe(false);

  // Web overlay on Windows does not draw a native Windows title bar and keeps its close button.
  await app.host.send("openbitfun.compactControl", { webOverlay: true });
  await app.waitUntil(() => !app.shows("id:compact-chat-windows-title-bar"));
  expect(app.layout("id:compact-chat-header")!.y).toBe(0);
  expect(app.shows("label:compact-chat-close")).toBe(true);
});

test("macOS and Linux compact chat windows reactively follow handle title bar insets", async () => {
  const backend = createBackend();
  const macApp = await open("./fixtures/compactChatWindowApp.tsx", {
    platform: "macos",
    width: 400,
    height: 680,
    host: { handlers: { ...backend.handlers, "openbitfun.compactOpened": () => null } },
  });
  await macApp.waitFor("id:compact-chat-header");
  expect(macApp.shows("id:compact-chat-windows-title-bar")).toBe(false);
  expect(macApp.shows("label:compact-chat-close")).toBe(false);
  expect(macApp.layout("id:compact-chat-header")!.y).toBe(0);
  expect(macApp.layout("label:compact-chat-sessions")!.x).toBeGreaterThanOrEqual(76);
  // Updating titleBarLeft after open() returns must reactively shift the header inset.
  await macApp.host.send("openbitfun.compactControl", { titleBarLeft: 92 });
  await macApp.waitUntil(() => (macApp.layout("label:compact-chat-sessions")?.x ?? 0) >= 100);

  const linuxApp = await open("./fixtures/compactChatWindowApp.tsx", {
    platform: "linux",
    width: 400,
    height: 680,
    host: { handlers: { ...backend.handlers, "openbitfun.compactOpened": () => null } },
  });
  await linuxApp.waitFor("id:compact-chat-header");
  expect(linuxApp.shows("id:compact-chat-windows-title-bar")).toBe(false);
  expect(linuxApp.shows("label:compact-chat-close")).toBe(true);
  // Reporting GTK/system caption controls after open() hides the custom close button and reserves right space.
  await linuxApp.host.send("openbitfun.compactControl", { titleBarRight: 120 });
  await linuxApp.waitUntil(() => !linuxApp.shows("label:compact-chat-close"));
  const expand = linuxApp.layout("label:compact-chat-expand")!;
  expect(expand.x + expand.width).toBeLessThanOrEqual(400 - 120);
});
