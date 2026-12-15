import { expect, open, test } from "nsh/test";

const FIXTURE = "./fixtures/selectApp.tsx";
const WINDOW = { width: 580, height: 720, platform: "windows" as const };

test("a large select navigates to recycled rows and restores the selected entry", async () => {
  const app = await open(FIXTURE, WINDOW);
  await app.press("id:catalog-select");
  await app.waitFor("role:option[Entry 0]");
  expect(app.shows("role:option[Entry 398]")).toBe(false);
  await app.keyboard.press("end");
  await app.waitFor("role:option[Entry 398]");
  expect(app.shows("role:option[Entry 0]")).toBe(false);
  await app.keyboard.press("home");
  await app.waitFor("role:option[Entry 0]");
  await app.keyboard.press("up");
  await app.waitFor("role:option[Entry 398]");
  await app.keyboard.press("enter");
  await app.waitFor("Saved: id-398");
  await app.waitFor("role:listbox", { state: "gone" });
  await app.press("id:catalog-select");
  await app.waitFor("role:option[Entry 398]");
  await app.press("role:option[Entry 397]");
  await app.waitFor("Saved: id-397");
});

test("filtering a large menu resets its scroll and keyboard selection", async () => {
  const app = await open(FIXTURE, WINDOW);
  await app.press("id:catalog-select");
  await app.keyboard.press("end");
  await app.keyboard.press("enter");
  await app.waitFor("Saved: id-398");
  await app.waitFor("role:listbox", { state: "gone" });
  await app.press("id:catalog-filter");
  await app.waitFor("role:option[Entry 398]");
  await app.type("label:Find entry", "Entry 2");
  await app.waitFor("role:option[Entry 2]");
  await app.keyboard.press("down");
  await app.submit("label:Find entry");
  await app.waitFor("Saved: id-20");
  await app.press("id:catalog-filter");
  await app.type("label:Find entry", "Entry 391");
  await app.press("role:option[Entry 391]");
  await app.waitFor("Saved: id-391");
});

test("the shared select uses the listbox and skips disabled options on keyboard selection", async () => {
  const app = await open(FIXTURE, WINDOW);
  const trigger = "id:plain-select";

  await app.press(trigger);
  await app.waitFor("role:listbox");
  await app.waitFor("role:option[Alpha]");
  await app.keyboard.press("end");
  await app.keyboard.press("space");
  await app.waitFor("Saved: gamma");

  await app.press(trigger);
  await app.keyboard.press("home");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("Saved: beta");

  await app.press(trigger);
  await app.waitFor("role:option[Beta]");
  await app.keyboard.press("end");
  await app.keyboard.press("escape");
  await app.waitFor("role:option[Beta]", { state: "gone" });
  expect(app.shows("Saved: beta")).toBe(true);
});

test("the searchable select submits a match and keeps an empty result list open", async () => {
  const app = await open(FIXTURE, WINDOW);
  const trigger = "id:filtered-select";
  const filter = "label:Filter choices";

  await app.press(trigger);
  await app.type(filter, "ga");
  await app.waitFor("role:option[Gamma]");
  await app.submit(filter);
  await app.waitFor("Saved: gamma");

  await app.press(trigger);
  await app.type(filter, "z");
  await app.submit(filter);
  await app.waitFor("No matching options.");
  expect(app.shows("Saved: gamma")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor(filter, { state: "gone" });
});

test("a searchable select reopened during dismissal keeps focus and survives the previous fade", async () => {
  const app = await open(FIXTURE, WINDOW);
  const trigger = "id:filtered-select";
  const filter = "label:Filter choices";
  await app.press(trigger);
  await app.type(filter, "ga");
  await app.keyboard.press("escape");
  await app.press(trigger);
  await app.waitFor("role:option[Alpha]");
  await app.keyboard.press("b");
  await app.waitUntil(() => app.value(filter) === "b");
  await app.wait(180);
  await app.keyboard.press("enter");
  await app.waitFor("Saved: beta");
  await app.waitFor(filter, { state: "gone" });
});

test("a filter releases its arrow keys when another field gains focus", async () => {
  const app = await open(FIXTURE, WINDOW);
  await app.press("id:filtered-select");
  await app.waitFor("role:option[Alpha]");
  await app.type("id:before-select", "draft");
  await app.keyboard.press("down");

  // Some hosts dismiss on the outside press. If the popup stays mounted,
  // submit its existing highlight without changing the query.
  if (app.shows("label:Filter choices")) {
    await app.submit("label:Filter choices");
    await app.waitFor("label:Filter choices", { state: "gone" });
  }
  await app.waitFor("Saved: alpha");
  expect(app.value("id:before-select")).toBe("draft");
});
