import { expect, open, test } from "nsh/test";

test("copy preserves pointer selection modality and keyboard focus visibility", async () => {
  const app = await open("./App.tsx");
  const text = "Drag across these words to select them";
  await app.waitFor(text);
  await app.drag(text, { x: -40 });
  await app.waitFor("pointer");
  await app.waitFor("Selection active");
  await app.keyboard.press("mod+c");
  expect(app.shows("pointer")).toBe(true);
  expect(app.shows("Selection active")).toBe(true);
  await app.keyboard.press("tab");
  await app.waitFor("keyboard");
  await app.keyboard.press("mod+c");
  expect(app.shows("keyboard")).toBe(true);
});
