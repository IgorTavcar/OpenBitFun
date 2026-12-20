// Android's back button and the browser's back return to the previous scene
// instead of leaving the app; at the first scene Android leaves as usual.
import { expect, open, test } from "nsh/test";
import { addressForScene, parseSceneFromUrl } from "../src/navigationHistory";
import { libraryTab, resolveSceneAlias } from "../src/state";
import { createBackend, showAllSessions } from "./support";

test("the scene fragment keeps the loader's own parameters and parses valid scenes", () => {
  expect(addressForScene("https://x.test/app/?d=1#file=app.1.js", "settings")).toBe(
    "https://x.test/app/?d=1#file=app.1.js&scene=settings",
  );
  expect(addressForScene("https://x.test/app/#file=a.js&scene=sessions", "library")).toBe(
    "https://x.test/app/#file=a.js&scene=library",
  );
  expect(addressForScene("https://x.test/app/", "sessions")).toBe("https://x.test/app/#scene=sessions");
  expect(parseSceneFromUrl("https://x.test/app/#scene=settings")).toBe("settings");
  expect(parseSceneFromUrl("https://x.test/app/#file=a.js&scene=library")).toBe("library");
  expect(parseSceneFromUrl("https://x.test/app/#scene=unknown-scene")).toBeNull();
  expect(parseSceneFromUrl("https://x.test/app/")).toBeNull();
});

test("both schedule links open one destination without changing the Library selection", () => {
  const previous = libraryTab();
  for (const name of ["routines", "task-board"]) {
    const scene = parseSceneFromUrl("https://x.test/app/#scene=" + name);
    expect(scene && resolveSceneAlias(scene)).toBe("task-board");
    expect(libraryTab()).toBe(previous);
  }
});

test("Android's back returns to the previous scene", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { width: 400, height: 860, platform: "android", host: { handlers: backend.handlers } });
  await showAllSessions(app, "NSH skeleton");
  await app.press("label:sidebar-device-tree >> NSH skeleton >> nth=0");
  await app.waitUntil(() => !app.shows("label:sidebar-device-tree"));
  await app.back();
  await app.waitFor("label:sidebar-device-tree");
});
