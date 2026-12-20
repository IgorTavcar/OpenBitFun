import { expect, open, test } from "nsh/test";

async function pickFile(name: string, size: number) {
  const app = await open("./desktopFilePicker.tsx", { platform: "ios", width: 390, height: 844 });
  const data = new Uint8Array(size);
  if (size > 0) {
    data[0] = 17;
    data[size - 1] = 91;
  }
  app.onPick(() => [{ name, data }]);
  await app.press("Pick");
  await app.waitUntil(() => !app.texts().includes("ready"));
  return app.texts();
}

test("a 9 MiB phone picker selection crosses the bridge in bounded binary slices", async () => {
  const size = 9 * 1024 * 1024 + 47;
  expect(await pickFile("测试.bin", size)).toContain("测试.bin " + size + " 10");
});

test("an empty selection still writes one slice, and a failed slice cancels the staging file", async () => {
  expect(await pickFile("empty.bin", 0)).toContain("empty.bin 0 1");
  expect(await pickFile("stop.bin", 2 * 1024 * 1024)).toContain("cancelled Error: simulated interruption");
  expect(await pickFile("stale.bin", 2 * 1024 * 1024)).toContain("cancelled Error: transfer_cancelled");
});

test("native phone files bypass JS slices and a dismissed or stale picker never sends a name", async () => {
  for (const platform of ["ios", "android"] as const) {
    for (const action of ["Native", "Stale", "Dismiss"]) {
      const app = await open("./desktopFilePicker.tsx", { platform, width: 390, height: 844 });
      await app.press(action);
      await app.waitUntil(() => !app.texts().includes("ready"));
      expect(app.texts()).toContain(action === "Native" ? "大文件.bin" : "dismissed");
    }
  }
});
