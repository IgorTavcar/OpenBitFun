import { open, test } from "nsh/test";

test("a failed lazy scene retries in place", async () => {
  const app = await open("fixtures/lazySceneApp.tsx");
  await app.waitFor("text:Couldn’t load this view.");
  await app.press("text:Retry");
  await app.waitFor("text:Scene is ready");
});
