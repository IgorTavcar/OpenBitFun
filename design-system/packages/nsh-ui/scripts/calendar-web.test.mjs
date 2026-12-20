import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSync } from "esbuild";
import { JSDOM } from "jsdom";
import path from "node:path";
import { root } from "./support.mjs";

const [browser] = buildSync({
  entryPoints: [path.join(root, "src/calendarWeb.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  write: false,
}).outputFiles;
const { renderBrowserCalendar } = await import("data:text/javascript;base64," + Buffer.from(browser.contents).toString("base64"));

test("the browser calendar navigates days, weeks, and months without losing overnight events", () => {
  const { window } = new JSDOM();
  try {
    const calendar = renderBrowserCalendar(window.document, {
      labels: { previous: "Previous", next: "Next", view: "View", day: "Day", week: "Week", month: "Month" },
      events: [{ start: "2026-12-07T23:00", end: "2026-12-08T01:00", title: "<em>Night shift</em>" }],
      formatDate: date => String(date.getDate()),
    });
    const select = calendar.querySelector("select");
    const days = () => [...calendar.querySelectorAll("[data-date]")];
    const next = () => calendar.querySelector('button[aria-label="Next"]').click();
    const previous = () => calendar.querySelector('button[aria-label="Previous"]').click();
    function choose(view) {
      select.value = view;
      select.dispatchEvent(new window.Event("change"));
    }
    assert.deepEqual(days().map(day => day.dataset.date), ["2026-12-07"]);
    assert.match(days()[0].textContent, /<em>Night shift<\/em>/);
    assert.equal(days()[0].querySelector("em"), null);
    next();
    assert.equal(days()[0].dataset.date, "2026-12-08");
    assert.match(days()[0].textContent, /Night shift/);
    next();
    assert.equal(days()[0].dataset.date, "2026-12-09");
    assert.doesNotMatch(days()[0].textContent, /Night shift/);

    choose("week");
    assert.equal(days().length, 7);
    assert.equal(days()[0].dataset.date, "2026-12-07");
    assert.equal(days().at(-1).dataset.date, "2026-12-13");
    previous();
    assert.equal(days()[0].dataset.date, "2026-11-30");
    next();

    choose("month");
    assert.equal(days()[0].dataset.date, "2026-12-01");
    assert.equal(days().length, 31);
    next();
    assert.equal(days()[0].dataset.date, "2027-01-01");
  } finally {
    window.close();
  }
});
