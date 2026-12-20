import { expect, open, test } from "nsh/test";
import { createBackend } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

test("right-clicking a sidebar workspace opens its ⋯ menu, whose Browse files shows the side explorer", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.waitFor("id:sidebar-workspace-row-workspace-1");
  expect(app.shows("aux-close")).toBe(false);

  await app.rightClick("id:sidebar-workspace-row-workspace-1");
  await app.waitFor("workspace-menu-browse-files-workspace-1");
  expect(app.shows("workspace-menu-new-session-workspace-1")).toBe(false);
  expect(app.shows("workspace-menu-open-files-workspace-1")).toBe(false);
  expect(app.shows("workspace-menu-storage-workspace-1")).toBe(false);
  expect(app.shows("workspace-menu-close-workspace-1")).toBe(true);

  await app.press("workspace-menu-browse-files-workspace-1");
  await app.waitFor("aux-close");
  await app.waitFor("Explorer");
  expect(app.shows("workspace-menu-browse-files-workspace-1")).toBe(false);
});
