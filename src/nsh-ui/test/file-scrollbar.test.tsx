import { expect, open, test } from "nsh/test";

test("source, Markdown editor and preview keep vertical scrollbars on the right edge", async () => {
  const app = await open("./fixtures/fileScrollbars.tsx", { width: 480, height: 800, platform: "windows" });
  for (const id of ["source", "visual", "preview"]) {
    const pane = app.layout(`id:${id}`)!;
    const track = app.layout(`id:${id} >> label:vertical-track`)!;
    expect(track).not.toBeNull();
    expect(track.y).toBe(pane.y);
    expect(track.height).toBe(pane.height);
    expect(track.x + track.width).toBe(pane.x + pane.width);
  }

  const selector = "id:source >> label:vertical-track";
  await app.hover(selector);
  await app.wait(200);
  const firstLine = "id:source >> text:const line0 = 0;";
  expect(app.layout(firstLine)!.clipped).toBe(false);
  await app.drag(selector, { x: 0, y: 40 });
  expect(app.layout(firstLine)?.clipped ?? true).toBe(true);
});
