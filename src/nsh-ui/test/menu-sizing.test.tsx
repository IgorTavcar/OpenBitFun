import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/menuSizingApp.tsx";

test("action menus fit the widest label including its icon and padding", async () => {
  const app = await open(fixture, { width: 800, height: 600, platform: "macos" });
  await app.waitFor("role:menu");
  const short = app.layout("role:menu")!.width;
  const shortText = app.layout("id:short-text")!.width;
  expect(short - shortText).toBeGreaterThanOrEqual(48);
  expect(short - shortText).toBeLessThan(75);
  expect(app.layout("role:menuitem[删除]")!.width).toBe(app.layout("role:menuitem[从文件添加图片]")!.width);

  await app.press("role:menuitem[从文件添加图片]");
  await app.press("context");
  const long = app.layout("role:menu")!.width;
  const longText = app.layout("id:long-text")!.width;
  expect(Math.abs((long - short) - (longText - shortText))).toBeLessThan(3);

  await app.press("role:menuitem[Add a reference from workspace]");
  await app.press("id:select");
  const option = app.layout("role:option[从文件添加图片]")!.width;
  expect(option).toBeGreaterThan(shortText);
  expect(option).toBeLessThan(shortText + 55);
});

test("a menu with a long label stays inside a narrow window", async () => {
  const app = await open(fixture, { width: 210, height: 600, platform: "macos" });
  await app.press("role:menuitem[从文件添加图片]");
  await app.press("context");
  const menu = app.layout("role:menu")!;
  expect(menu.width).toBeGreaterThan(150);
  expect(menu.x).toBeGreaterThanOrEqual(8);
  expect(menu.x + menu.width).toBeLessThanOrEqual(202);
});

test("inline confirmation buttons fit their own labels", async () => {
  const app = await open(fixture, { width: 800, height: 600, platform: "macos" });
  await app.press("role:menuitem[删除]");
  const confirm = app.layout("remove-confirm")!;
  const label = app.layout("id:confirm-text")!;
  expect(confirm.width).toBeGreaterThanOrEqual(label.width);
  expect(app.layout("remove-cancel")!.width).toBeLessThan(confirm.width);
  await app.press("remove-cancel");
  await app.waitFor("role:menuitem[删除]");
});

test("rows without icons align their labels with icon-bearing siblings", async () => {
  const app = await open(fixture, { width: 800, height: 600, platform: "macos" });
  await app.press("role:menuitem[从文件添加图片]");
  await app.press("mixed");
  await app.waitFor("复制");
  const withIcon = app.layout("复制")!;
  const withoutIcon = app.layout("无图标项")!;
  expect(Math.abs(withIcon.x - withoutIcon.x)).toBeLessThanOrEqual(0.5);
});
