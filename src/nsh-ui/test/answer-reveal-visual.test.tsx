import { expect, open, test } from "nsh/test";

for (const kind of ["burst", "long"]) {
  test(`a wrapped ${kind} report follows the visible edge past completion and fully uncovers the last line`, async () => {
    const app = await open("./fixtures/answerReveal.tsx", { width: 400, height: 850, clock: {} });
    await app.press(`label:${kind}`);
    await app.clock!.runFor(1300);
    const full = app.layout("id:body")!.height;
    const growth = app.texts().find(t => t.startsWith("growth="))!.slice(7).split(",").map(Number);
    expect(full).toBeGreaterThan(kind === "long" ? 16000 : 300);
    expect(growth[0]).toBe(full);
    expect(growth[1]).toBeGreaterThan(3);
    expect(app.layout("id:edge")!.height).toBe(full);
    expect(app.texts()).toContain("clear");
    await app.press("label:end");
    expect(app.texts()).toContain("尾注");
  });
}

test("a cell reused for history discards pending frames from its previous answer", async () => {
  const app = await open("./fixtures/answerReveal.tsx", { width: 400, height: 850, clock: {} });
  await app.press("label:recycle");
  await app.clock!.runFor(900);
  expect(app.texts()).toContain("History");
  expect(app.texts()).toContain("clear");
  expect(app.layout("id:edge")!.height).toBeLessThan(50);
});
