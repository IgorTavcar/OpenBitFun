import { expect, open, test, type App } from "nsh/test";
import { clearComposer, composerValue, openSession } from "./support";

test("soft wrapping digits and punctuation keeps both composer lines visible", async () => {
  const app = await open("./fixtures/composerApp.tsx", { width: 1100, height: 800, platform: "macos" });
  await openSession(app, "NSH skeleton");
  const editor = () => app.layout("composer-editor")!;
  const sample = "1".repeat(32);
  await app.type("composer", sample);
  const lineHeight = editor().height;
  // Approach the wrap boundary using the host font's digit advance.
  const advance = (app.layout("id:rich-editor-caret")!.x - editor().x) / sample.length;
  expect(advance).toBeGreaterThan(0);
  const count = Math.max(sample.length, Math.floor(editor().width / advance) - 2);
  let digits = "1".repeat(count);
  await app.type("composer", digits.slice(sample.length));
  while (editor().height === lineHeight && digits.length < count + 10) {
    await app.keyboard.press("1");
    digits += "1";
  }
  expect(editor().height).toBeGreaterThan(lineHeight);
  for (const last of ["1", "。"]) {
    await app.keyboard.press("backspace");
    expect(editor().height).toBe(lineHeight);
    await app.type("composer", last);
    const draft = digits.slice(0, -1) + last;
    expect(composerValue(app)).toBe(draft);
    expect(editor().height).toBeGreaterThan(lineHeight);
    expect(app.layout("text:" + draft)!.clipped).toBe(false);
  }

  await app.paste("composer", { text: "\n2\n3\n4\n5\n6" });
  expect(editor().height).toBe(5 * lineHeight);
  await app.keyboard.press("x");
  await app.waitUntil(() => app.layout("id:rich-editor-caret")?.clipped === false);
  await clearComposer(app);
  expect(editor().height).toBe(lineHeight);
});

test("multiline paste reveals the insertion caret in the five-line composer", async () => {
  const app = await open("./fixtures/composerApp.tsx", { width: 1100, height: 800, platform: "macos" });
  await openSession(app, "NSH skeleton");
  const editor = () => app.layout("composer-editor")!;
  const lineHeight = editor().height;
  const lineVisible = (text: string) => {
    const line = app.layout("composer-editor >> text:" + text + " >> nth=0")!;
    const middle = line.y + line.height / 2;
    return middle >= editor().y && middle < editor().y + editor().height;
  };

  const numbers = "1\n2\n3\n4\n5\n6\n7";
  await app.paste("composer", { text: numbers });
  expect(composerValue(app)).toBe(numbers);
  expect(editor().height).toBe(5 * lineHeight);
  await app.waitUntil(() => lineVisible("7") && app.layout("id:rich-editor-caret")?.clipped === false);
  expect(lineVisible("3")).toBe(true);
  expect(lineVisible("2")).toBe(false);

  // Paste after the first digit, leaving six original lines below the caret.
  await app.keyboard.press("mod+a");
  await app.keyboard.press("left");
  await app.keyboard.press("right");
  await app.paste("composer", { text: "\na\nb\nc\nd\ne\nf" });
  expect(composerValue(app)).toBe("1\na\nb\nc\nd\ne\nf\n2\n3\n4\n5\n6\n7");
  await app.waitUntil(() => lineVisible("f") && app.layout("id:rich-editor-caret")?.clipped === false);
  expect(lineVisible("7")).toBe(false);
});

test("composer context menu edits the selection and keeps the editor focused", async () => {
  const app = await open("./fixtures/composerApp.tsx", { width: 1440, height: 900, platform: "macos" });
  await openSession(app, "NSH skeleton");
  const menu = () => app.rightClick("composer-editor");
  const choose = async (action: string) => {
    await menu();
    await app.press("label:" + action);
  };

  await menu();
  expect(app.accessibility("label:Cut")?.disabled).toBe(true);
  expect(app.accessibility("label:Copy")?.disabled).toBe(true);
  await app.keyboard.press("escape");
  await app.type("composer", "[$probe] 你好");
  await app.keyboard.press("shift+left");
  await choose("Cut");
  expect(composerValue(app)).toBe("[$probe] 你");
  await choose("Undo");
  expect(composerValue(app)).toBe("[$probe] 你好");
  await choose("Redo");
  expect(composerValue(app)).toBe("[$probe] 你");
  await choose("Select All");
  await choose("Copy");
  expect(app.clipboard()).toBe("[$probe] 你");
  await app.keyboard.press("x");
  expect(composerValue(app)).toBe("x");
  await choose("Select All");
  await choose("Paste");
  expect(composerValue(app)).toBe("[$probe] 你");
  await app.waitFor("composer-prompt-reference-skill-probe");
});

test("skill selection and deletion keep the same keyboard target", async () => {
  const app = await open("./fixtures/composerApp.tsx", { width: 1440, height: 900, platform: "macos" });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/");
  for (const method of ["pointer", "keyboard"]) {
    await app.waitFor("slash-skill-probe");
    if (method === "pointer") await app.press("slash-skill-probe");
    else {
      await app.keyboard.press("up");
      expect(app.accessibility("slash-skill-probe")?.selected).toBe(true);
      await app.keyboard.press("enter");
    }
    await app.waitFor("composer-prompt-reference-skill-probe");
    // No selector between actions: typing must use the current first responder.
    await app.keyboard.press("x");
    expect(composerValue(app)).toBe("[$probe] x");
    await app.keyboard.press("mod+a");
    await app.keyboard.press("backspace");
    await app.waitFor("composer-prompt-reference-skill-probe", { state: "gone" });
    await app.keyboard.press("/");
    await app.waitFor("slash-command-compact");
    await app.keyboard.press("down");
    expect(app.accessibility("slash-command-prune")?.selected).toBe(true);
    await app.keyboard.press("backspace");
    await app.waitFor("slash-command-compact", { state: "gone" });
    await app.keyboard.press("/");
  }
  await app.keyboard.press("escape");
  await app.waitFor("slash-command-compact", { state: "gone" });
});

async function dismissSlashPickerOutside(app: App) {
  await app.waitFor("slash-command-compact");
  // Click outside without changing the active session or its draft.
  await app.press("label:sidebar-workspace-toggle-workspace-2");
  await app.waitFor("id:slash-command-list", { state: "gone" });
  expect(composerValue(app)).toBe("/");
}

test("outside dismissal keeps the draft but retyping the same slash reopens the picker", async () => {
  const app = await open("./fixtures/composerApp.tsx", { width: 1440, height: 900, platform: "macos" });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/");
  await dismissSlashPickerOutside(app);
  await clearComposer(app);
  await app.keyboard.press("/");
  await app.waitFor("slash-command-compact");
  await app.keyboard.press("down");
  expect(app.accessibility("slash-command-prune")?.selected).toBe(true);
});

test("outside dismissal does not follow identical slash drafts across sessions", async () => {
  const app = await open("./fixtures/composerApp.tsx", { width: 1440, height: 900, platform: "macos" });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/");
  await dismissSlashPickerOutside(app);
  await openSession(app, "Terminal migration");
  await app.type("composer", "/");
  await dismissSlashPickerOutside(app);
  await openSession(app, "NSH skeleton");
  await dismissSlashPickerOutside(app);

  await app.keyboard.press("mod+w");
  await app.waitFor("Port the terminal.");
  await openSession(app, "NSH skeleton");
  await clearComposer(app);
  await app.keyboard.press("/");
  await app.waitFor("slash-command-compact");
});

test("switching sessions isolates undo and closing a split releases the editor keyboard", async () => {
  const app = await open("./fixtures/composerApp.tsx", { width: 1440, height: 900, platform: "macos" });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "private draft");
  await openSession(app, "Terminal migration");
  await app.type("composer", "x");
  await app.keyboard.press("mod+z");
  expect(composerValue(app)).toBe("");
  await app.keyboard.press("mod+z");
  expect(composerValue(app)).toBe("");
  await openSession(app, "NSH skeleton");
  expect(composerValue(app)).toBe("private draft");

  await app.press("id:session-split-toggle");
  await app.type("secondary-composer", "/probe");
  await app.waitFor("secondary-slash-skill-probe");
  await app.keyboard.press("enter");
  await app.waitFor("secondary-composer-prompt-reference-skill-probe");
  await app.press("session-pane-close-1");
  await app.waitFor("secondary-composer", { state: "gone" });
  await app.type("composer", "x");
  await app.keyboard.press("backspace");
  expect(composerValue(app)).toBe("private draft");
  await app.keyboard.press("enter");
  await app.waitUntil(() => composerValue(app) === "");
});

test("typed skill tokens become editable atoms and a picked skill can be undone", async () => {
  const app = await open("./fixtures/composerApp.tsx", { width: 1440, height: 900, platform: "macos" });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "查😀 [$probe]");
  await app.waitFor("composer-prompt-reference-skill-probe");
  await app.keyboard.press("backspace");
  expect(composerValue(app)).toBe("查😀 ");
  await clearComposer(app);
  await app.type("composer", "/pr");
  await app.waitFor("slash-skill-probe");
  await app.press("slash-skill-probe");
  await app.waitFor("composer-prompt-reference-skill-probe");
  await app.keyboard.press("mod+z");
  expect(composerValue(app)).toBe("/pr");
});

test("unmounting a focused editor releases editing keys to an ordinary input", async () => {
  const app = await open("./fixtures/editorUnmount.tsx", { width: 800, height: 600, platform: "macos" });
  await app.waitFor("edit");
  await app.type("edit", "done");
  await app.waitFor("done");
  await app.keyboard.press("enter");
  await app.waitFor("edit", { state: "gone" });
  await app.type("next-field", "ab");
  await app.keyboard.press("backspace");
  expect(app.value("next-field")).toBe("a");
  await app.keyboard.press("enter");
  await app.waitFor("Submitted ordinary input");
});

test("pasting inserts at the caret and replaces selections across session switches", async () => {
  const app = await open("./fixtures/composerApp.tsx", { width: 1440, height: 900, platform: "macos" });
  await openSession(app, "NSH skeleton");

  // Paste into the middle of ASCII text, then keep typing to verify caret stays after the pasted text.
  await app.type("composer", "abcdef");
  for (let i = 0; i < 3; i += 1) await app.keyboard.press("left");
  await app.paste("composer", { text: "XYZ" });
  expect(composerValue(app)).toBe("abcXYZdef");
  await app.keyboard.press("x");
  expect(composerValue(app)).toBe("abcXYZxdef");

  // Switch to another session: the previous editor's unmount must not clear the new editor's handle.
  await openSession(app, "Terminal migration");
  await app.type("composer", "你好世界");
  await app.keyboard.press("left");
  await app.keyboard.press("left");
  await app.paste("composer", { text: "美丽" });
  expect(composerValue(app)).toBe("你好美丽世界");
  await app.paste("composer", { text: "的" });
  expect(composerValue(app)).toBe("你好美丽的世界");
  await app.keyboard.press("x");
  expect(composerValue(app)).toBe("你好美丽的x世界");

  // Undo only reverts the latest typing / paste steps cleanly.
  await app.keyboard.press("mod+z");
  expect(composerValue(app)).toBe("你好美丽的世界");
  await app.keyboard.press("mod+z");
  expect(composerValue(app)).toBe("你好美丽世界");

  // Selection replacement + multi-line paste in the middle after switching back.
  await openSession(app, "NSH skeleton");
  await clearComposer(app);
  await app.type("composer", "start middle end");
  for (let i = 0; i < 4; i += 1) await app.keyboard.press("left");
  for (let i = 0; i < 6; i += 1) await app.keyboard.press("shift+left");
  await app.paste("composer", { text: "A\r\nB" });
  expect(composerValue(app)).toBe("start A\nB end");
  await app.keyboard.press("x");
  expect(composerValue(app)).toBe("start A\nBx end");

  // Pasting in the middle after an inline skill capsule keeps the reference and caret aligned.
  await clearComposer(app);
  await app.type("composer", "[$probe] abcdef");
  await app.waitFor("composer-prompt-reference-skill-probe");
  for (let i = 0; i < 3; i += 1) await app.keyboard.press("left");
  await app.paste("composer", { text: "MID" });
  expect(composerValue(app)).toBe("[$probe] abcMIDdef");
  await app.keyboard.press("x");
  expect(composerValue(app)).toBe("[$probe] abcMIDxdef");
});
