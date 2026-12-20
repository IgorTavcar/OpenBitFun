import { expect, open, test } from "nsh/test";
import { composerValue, createBackend, openSession } from "./support";

test("submitting a pending conversation search reveals the new results immediately and steps through them", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { width: 1200, height: 800, platform: "macos", host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Planned, then edited.");
  await app.type("composer", "keep this draft");
  await app.press("thread-actions-trigger");
  await app.press("transcript-search-toggle");
  await app.type("transcript-search-input", "list");
  await app.submit("transcript-search-input");
  expect(app.shows("1/2")).toBe(true);
  await app.submit("transcript-search-input");
  expect(app.shows("2/2")).toBe(true);
  await app.press("search-next");
  expect(app.shows("1/2")).toBe(true);
  await app.press("search-prev");
  expect(app.shows("2/2")).toBe(true);
  await app.type("transcript-search-input", "-missing");
  await app.submit("transcript-search-input");
  expect(app.shows("0 matches")).toBe(true);
  await app.clear("transcript-search-input");
  await app.type("transcript-search-input", "list");
  await app.keyboard.press("shift+enter");
  expect(app.shows("2/2")).toBe(true);
  await app.press("close-transcript-search");
  expect(composerValue(app)).toBe("keep this draft");
  expect(backend.calls.some(call => call.action === "submit_user_message")).toBe(false);
});

test("a narrow phone keeps the query editable alongside a single match counter and full touch targets", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { width: 320, height: 680, platform: "ios", host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Planned, then edited.");
  await app.press("thread-actions-trigger");
  await app.press("transcript-search-toggle");
  await app.type("transcript-search-input", "list");
  await app.waitFor("1/2");
  expect(app.layout("transcript-search-input")!.width).toBeGreaterThanOrEqual(84);
  expect(app.shows("2 matches")).toBe(false);
  for (const name of ["search-prev", "search-next", "close-transcript-search"]) {
    expect(app.layout(name)!.width).toBeGreaterThanOrEqual(44);
  }
  await app.press("search-prev");
  await app.waitFor("2/2");
  await app.type("transcript-search-input", "-missing");
  await app.waitFor("0 matches");
  expect(app.layout("transcript-search-input")!.width).toBeGreaterThanOrEqual(64);
});
