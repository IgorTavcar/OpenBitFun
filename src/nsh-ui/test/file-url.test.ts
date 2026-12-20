// Local paths become `file:` URLs that name the same file on macOS, Linux and Windows.
import { expect, test } from "nsh/test";
import type { BackendConnection } from "../src/backendConnection";
import {
  composeMessageWithFileAttachments,
  extractUserMessageFileTags,
  fileUrlOfPath,
  formatFileAttachmentTag,
  intakeComposerDrop,
  pathOfFileUrl,
} from "../src/attachmentStore";

test("local paths and file: URLs round-trip on every OS", () => {
  expect(fileUrlOfPath("/Users/me/a b.png")).toBe("file:///Users/me/a b.png");
  expect(fileUrlOfPath("C:\\Users\\me\\shot.png")).toBe("file:///C:/Users/me/shot.png");
  expect(fileUrlOfPath("D:/work/x.png")).toBe("file:///D:/work/x.png");
  expect(fileUrlOfPath("\\\\srv\\share\\x.png")).toBe("file://srv/share/x.png");
  expect(fileUrlOfPath("file:///already.png")).toBe("file:///already.png");
  expect(pathOfFileUrl("file:///C:/Users/me/shot.png")).toBe("C:/Users/me/shot.png");
  expect(pathOfFileUrl("file://srv/share/x.png")).toBe("//srv/share/x.png");
  expect(pathOfFileUrl("file:///Users/me/a%20b.png")).toBe("/Users/me/a b.png");
  expect(pathOfFileUrl("file://localhost/tmp/x.png")).toBe("/tmp/x.png");
  expect(pathOfFileUrl("relative/x.png")).toBe("relative/x.png");
});

test("file attachment tags round-trip paths with spaces, quotes, and Windows separators", () => {
  const movPath = "/fixtures/Desktop/Screen Recording 2026-11-30 at 16.14.54.mov";
  const movTag = formatFileAttachmentTag({ path: movPath, name: "Screen Recording 2026-11-30 at 16.14.54.mov", isDirectory: false });
  expect(movTag).toBe(`#file:"${movPath}"`);

  // Paths without spaces stay unquoted for compatibility.
  expect(formatFileAttachmentTag({ path: "/repo/README.md", relativePath: "README.md", name: "README.md", isDirectory: false }))
    .toBe("#file:README.md");
  expect(formatFileAttachmentTag({ path: "/repo/docs", relativePath: "docs", name: "docs", isDirectory: true }))
    .toBe("#dir:docs");

  const composed = composeMessageWithFileAttachments("Check these", [
    { path: movPath, name: "Screen Recording 2026-11-30 at 16.14.54.mov", isDirectory: false },
    { path: "/repo/README.md", relativePath: "README.md", name: "README.md", isDirectory: false },
    { path: "/repo/docs/My Folder", relativePath: "docs/My Folder", name: "My Folder", isDirectory: true },
    { path: 'C:\\Users\\My Name\\quote "1".txt', name: 'quote "1".txt', isDirectory: false },
  ]);
  const parsed = extractUserMessageFileTags(composed);
  expect(parsed.text).toBe("Check these");
  expect(parsed.files).toEqual([
    { key: `file:${movPath}`, kind: "file", ref: movPath, name: "Screen Recording 2026-11-30 at 16.14.54.mov" },
    { key: "file:README.md", kind: "file", ref: "README.md", name: "README.md" },
    { key: "dir:docs/My Folder", kind: "dir", ref: "docs/My Folder", name: "My Folder" },
    { key: 'file:C:\\Users\\My Name\\quote "1".txt', kind: "file", ref: 'C:\\Users\\My Name\\quote "1".txt', name: 'quote "1".txt' },
  ]);

  // Empty quoted tags are ignored and surrounding prose is preserved.
  const emptyQuoted = extractUserMessageFileTags('Keep #file:"" literal');
  expect(emptyQuoted.files).toEqual([]);
  expect(emptyQuoted.text).toBe('Keep #file:"" literal');
});

test("intakeComposerDrop inserts dropped links and reports too-large wrapped files", () => {
  const inserted: string[] = [];
  const notices: Array<{ message: string; tone?: string }> = [];
  let focused = 0;
  const target = {
    workspaceRoot: "/repo",
    deviceId: "local",
    isRemote: false,
    allowLocalPath: true,
    connection: {} as BackendConnection,
    onAddImage: () => {},
    onAddFile: () => {},
    onInsertText: (text: string) => inserted.push(text),
    onNotice: (message: string, tone?: "error" | "warning" | "info" | "success") => notices.push({ message, tone }),
    onFocus: () => { focused += 1; },
  };

  intakeComposerDrop({
    uris: [],
    mimeTypes: [],
    links: [" https://example.com/a ", "", "https://example.com/b"],
    files: [{ file: null, name: "huge.bin", type: "application/octet-stream", size: 99_999_999, status: "tooLarge" }],
  }, target);

  expect(inserted).toEqual(["https://example.com/a https://example.com/b"]);
  expect(focused).toBe(1);
  expect(notices.length).toBe(1);
  expect(notices[0].tone).toBe("error");
});
