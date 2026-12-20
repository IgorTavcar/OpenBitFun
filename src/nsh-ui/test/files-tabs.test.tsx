import { expect, open, test } from "nsh/test";
import { createBackend, openToolScene } from "./support";

test("open file tabs fit their names and share the strip as more open", async () => {
  const names = [0, 1, 2, 3, 4, 5].map(i => `openbitfun-2.0.${i}-macos-arm64-7f3a9c1d2b0ee0d.tar.gz`);
  const backend = createBackend({ files: names.map(name => ({ name, path: `/repo/${name}`, isDirectory: false })) });
  const app = await open("../App.tsx", { width: 1440, height: 900, platform: "macos", host: { handlers: backend.handlers } });
  await openToolScene(app, "files");
  await app.waitFor("Explorer");

  const widths: number[] = [];
  for (const name of names) {
    await app.press(name);
    await app.waitFor(`file-tab-${name}`);
    widths.push(app.layout(`file-tab-${names[0]}`)!.width);
  }
  // One tab shows the whole long name; the close button sits right after it.
  const tab = app.layout(`file-tab-${names[0]}`);
  expect(widths[0]).toBeGreaterThan(300);
  // Each new tab takes a share of the strip, down to a readable minimum.
  for (let i = 1; i < widths.length; i += 1) expect(widths[i]).toBeLessThanOrEqual(widths[i - 1]);
  expect(widths[widths.length - 1]).toBeGreaterThanOrEqual(96);
  expect(widths[widths.length - 1]).toBeLessThan(widths[0]);
  const close = app.layout(`close-file-tab-${names[0]}`)!;
  expect(close.x - (tab!.x + tab!.width)).toBeLessThan(12);
});
