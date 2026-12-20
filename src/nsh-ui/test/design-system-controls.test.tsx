import { expect, open, test } from "nsh/test";
import { lineBoxHeight } from "../src/theme";
import { createBackend, openSession } from "./support";

const PREVIEW = "./fixtures/designSystemControls.tsx";

test("a line slot rounds outward at fractional Windows DPI without applying the display scale twice", () => {
  for (const dpi of [1, 1.25, 1.5, 1.75, 2, 2.25]) {
    for (const scale of [1, 1.15, 1.5, 2]) {
      for (const line of [13, 15.6, 19, 22.5, 30]) {
        const pixels = lineBoxHeight(line, scale, dpi) * dpi;
        expect(Math.abs(pixels - Math.round(pixels))).toBeLessThan(0.00001);
        expect(pixels).toBeGreaterThanOrEqual(line * scale * dpi - 0.00001);
        expect(pixels).toBeLessThan(line * scale * dpi + 1);
      }
    }
  }
});

test("compact tabs and native fields resize with the app font and recover at the default size", async () => {
  const app = await open(PREVIEW, { platform: "windows", width: 1000, height: 900 });
  const tab = "id:reference-segment";
  const field = "id:reference-heading";
  await app.waitFor(tab);
  const tabHeight = app.layout(tab)!.height;
  const fieldHeight = app.layout(field)!.height;
  await app.press("id:reference-resize");
  const label = app.layout(tab + " >> text:预览")!;
  const segment = app.layout(tab)!;
  expect(segment.height).toBeGreaterThan(tabHeight);
  expect(label.clipped).toBe(false);
  expect(label.y >= segment.y && label.y + label.height <= segment.y + segment.height).toBe(true);
  expect(app.layout(field)!.height).toBeGreaterThan(fieldHeight);
  await app.press("id:reference-resize");
  expect(app.layout(tab)!.height).toBe(tabHeight);
  expect(app.layout(field)!.height).toBe(fieldHeight);
});

test("shared controls lay out at the native design-system sizes", async () => {
  const app = await open(PREVIEW, { platform: "windows", width: 840, height: 620 });
  await app.waitFor("id:reference-button");
  expect(app.layout("id:reference-button")?.height).toBe(40);
  expect(app.layout("id:reference-icon-xs")?.height).toBe(24);
  expect(app.layout("id:reference-icon-standard")?.width).toBe(30);
  expect(app.layout("id:reference-field")?.height).toBe(32);
  expect(app.layout("id:reference-clear")?.width).toBe(22);
});

test("Windows keeps the Chinese session composer and search actions inside a shrinking window", async () => {
  const backend = createBackend({
    configs: { app: { language: "zh-CN" } },
    fontPreference: { uiSize: { level: "custom", customPx: 20 } },
  });
  const app = await open("../App.tsx", {
    platform: "windows", width: 1920, height: 1080, reducedMotion: true,
    storage: { "openbitfun.nsh.locale.v1": "zh-CN" }, host: { handlers: backend.handlers },
  });
  await openSession(app, "NSH skeleton");
  const inside = (outer: string, inner: string) => {
    const frame = app.layout(outer)!;
    const item = app.layout(inner)!;
    expect(item.clipped).toBe(false);
    expect(item.width > 0 && item.height > 0).toBe(true);
    expect(item.x >= frame.x && item.x + item.width <= frame.x + frame.width).toBe(true);
    expect(item.y >= frame.y && item.y + item.height <= frame.y + frame.height).toBe(true);
  };
  for (const [width, height] of [[1920, 1080], [1536, 864], [1280, 720], [1097, 617], [960, 540]]) {
    await app.setViewport(width, height);
    await app.waitFor("composer-editor");
    inside("id:chat-composer-surface", "composer-editor");
    inside("id:chat-composer-surface", "id:composer-action-capsule");
    await app.keyboard.press("mod+k");
    await app.waitFor("global-search-input");
    inside("global-search-dialog", "global-search-input");
    inside("global-search-dialog", "global-search-close");
    const dialog = app.layout("global-search-dialog")!;
    expect(dialog.x >= 0 && dialog.y >= 0 && dialog.x + dialog.width <= width && dialog.y + dialog.height <= height).toBe(true);
    await app.keyboard.press("Escape");
    await app.waitFor("global-search-dialog", { state: "gone" });
  }
});

test("search panel keeps its footer and respects readonly when clearing", async () => {
  const app = await open(PREVIEW, { platform: "windows", width: 840, height: 620 });
  await app.waitFor("text:Search this project");
  expect(app.shows("id:reference-panel-clear")).toBe(true);
  expect(app.enabled("id:reference-panel-clear")).toBe(false);
  await app.press("id:reference-clear");
  await app.waitFor("id:reference-clear", { state: "gone" });
  expect(app.shows("text:Search this project")).toBe(true);
});

test("fill and icon button loading preserve geometry and block activation", async () => {
  const app = await open(PREVIEW, { platform: "windows", width: 840, height: 620 });
  await app.waitFor("id:reference-fill");
  const buttonSize = app.layout("id:reference-fill");
  const iconSize = app.layout("id:reference-round");
  await app.press("id:reference-fill");
  await app.waitUntil(() => !app.enabled("id:reference-round"));
  expect(app.enabled("id:reference-fill")).toBe(false);
  expect(app.layout("id:reference-fill")).toEqual(buttonSize);
  expect(app.layout("id:reference-round")).toEqual(iconSize);
});

test("the shared switch preserves checked state, geometry, and disabled behavior", async () => {
  const app = await open(PREVIEW, { platform: "windows", width: 840, height: 620 });
  const control = "id:reference-switch";
  const disabled = "id:reference-disabled-switch";
  await app.waitFor(control);
  const size = app.layout(control);
  expect(app.accessibility(control)?.checked).toBe("false");
  await app.press(control);
  expect(app.accessibility(control)?.checked).toBe("true");
  expect(app.accessibility(disabled)?.checked).toBe("true");
  expect(app.enabled(disabled)).toBe(false);
  expect(app.layout(control)).toEqual(size);
});
