import { expect, open, test } from "nsh/test";
import { createBackend, openSession, type Backend } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function withTranscriptView(backend: Backend, view: unknown): void {
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const req = data as { action?: string };
    if (req?.action === "get_session_transcript_view") {
      return { ok: true, value: view, transport: "dev" };
    }
    return invoke(data);
  };
}

test("clicking an openbitfun://current-session link in FlowChat opens its runtime artifact URI", async () => {
  const runtimeArtifactUri =
    "openbitfun://runtime/workspace-1/sessions/session-1/artifacts/visualizations/v2/pelican-bicycle-wuling.html";
  const backend = createBackend({
    fileContent: {
      [runtimeArtifactUri]: "<!doctype html><html><body>Pelican Wuling</body></html>",
    },
  });
  withTranscriptView(backend, {
      sessionId: "session-1",
      mode: "full",
      hasEarlier: false,
      turns: [
        {
          turnId: "turn-pelican",
          turnIndex: 0,
          kind: "user_dialog",
          status: "done",
          settled: true,
          startTimeMs: 1763150000000,
          assistantTimestampMs: 1763150001000,
          user: { id: "u-1", text: "画个鹈鹕骑自行车", timestampMs: 1763150000000 },
          items: [
            {
              kind: "text",
              id: "ans-pelican",
              roundIndex: 0,
              text: "画好了：[pelican-bicycle-wuling.html](openbitfun://current-session/artifacts/visualizations/v2/pelican-bicycle-wuling.html)",
            },
          ],
        },
      ],
  });

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("pelican-bicycle-wuling.html");

  await app.rightClick("text:pelican-bicycle-wuling.html");
  await app.chooseMenuItem("Reveal in file manager");
  await app.waitUntil(() => backend.reveals.length === 1);
  expect(backend.reveals).toEqual([runtimeArtifactUri]);
  expect(backend.actions()).not.toContain("read_file_content");

  await app.press("text:pelican-bicycle-wuling.html");

  await app.waitUntil(() =>
    backend.calls.some(
      call =>
        call.action === "read_file_content" &&
        (call.request as Record<string, unknown> | undefined)?.filePath === runtimeArtifactUri,
    ),
  );
  expect(
    backend.calls.some(
      call =>
        call.action === "read_file_content" &&
        String((call.request as Record<string, unknown> | undefined)?.filePath ?? "").startsWith(
          "openbitfun://current-session/",
        ),
    ),
  ).toBe(false);
});

test("session-scoped Markdown images resolve openbitfun://current-session URIs", async () => {
  const runtimeImageUri =
    "openbitfun://runtime/workspace-1/sessions/session-1/artifacts/visualizations/v2/pelican.png";
  const backend = createBackend({
    fileContent: { [runtimeImageUri]: TINY_PNG_BASE64 },
  });
  withTranscriptView(backend, {
    sessionId: "session-1",
    mode: "full",
    hasEarlier: false,
    turns: [
      {
        turnId: "turn-image",
        turnIndex: 0,
        kind: "user_dialog",
        status: "done",
        settled: true,
        startTimeMs: 1763150000000,
        assistantTimestampMs: 1763150001000,
        user: { id: "u-image", text: "画图", timestampMs: 1763150000000 },
        items: [
          {
            kind: "text",
            id: "ans-image",
            roundIndex: 0,
            text: "![pelican](openbitfun://current-session/artifacts/visualizations/v2/pelican.png)",
          },
        ],
      },
    ],
  });

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitUntil(() =>
    backend.calls.some(call => {
      const request = call.request as Record<string, unknown> | undefined;
      return call.action === "read_file_content" && request?.filePath === runtimeImageUri && request?.encoding === "base64";
    }),
  );
  expect(
    backend.calls.some(call => {
      const request = call.request as Record<string, unknown> | undefined;
      return call.action === "read_file_content" && String(request?.filePath ?? "").startsWith("openbitfun://current-session/");
    }),
  ).toBe(false);
});

test("path-only user images and pasted file:// images hydrate via read_file_content so NSH displays them when file:// is blocked", async () => {
  const persistedImagePath = "/Users/user/.openbitfun/projects/demo/attachments/images/abc123.png";
  const pastedImagePath = "/tmp/copied-from-other-app.png";
  const backend = createBackend({
    fileContent: {
      [persistedImagePath]: TINY_PNG_BASE64,
      [pastedImagePath]: TINY_PNG_BASE64,
    },
  });
  withTranscriptView(backend, {
      sessionId: "session-1",
      mode: "full",
      hasEarlier: false,
      turns: [
        {
          turnId: "turn-img",
          turnIndex: 0,
          kind: "user_dialog",
          status: "done",
          settled: true,
          startTimeMs: 1763150000000,
          assistantTimestampMs: 1763150001000,
          user: {
            id: "u-img",
            text: "看看这张图",
            timestampMs: 1763150000000,
            images: [{ id: "img-1", name: "copied.png", imagePath: persistedImagePath }],
          },
          items: [{ kind: "text", id: "ans-img", roundIndex: 0, text: "已收到图片。" }],
        },
      ],
  });

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  // Simulate NSH desktop's access.allows_media refusing file:// URLs.
  await app.failImages("file://*");

  await openSession(app, "NSH skeleton");
  await app.waitFor("user-image-copied.png");

  // Hydrates persisted path-only user image via base64 read_file_content.
  await app.waitUntil(() =>
    backend.calls.some(call => {
      const req = call.request as Record<string, unknown> | undefined;
      return call.action === "read_file_content" && req?.filePath === persistedImagePath && req?.encoding === "base64";
    }),
  );

  // Opening the lightbox displays the hydrated data: URL instead of "Unable to display this image."
  await app.press("user-image-preview-copied.png");
  await app.waitFor("image-lightbox-dialog");
  await app.waitFor("image-lightbox-img");
  expect(app.shows("Unable to display this image.")).toBe(false);
  await app.press("image-lightbox-close");
  await app.waitFor("image-lightbox-dialog", { state: "gone" });

  // Pasting a file:// image URI into the composer also hydrates via read_file_content and opens cleanly.
  await app.paste("composer", { uris: [`file://${pastedImagePath}`] });
  await app.waitFor("attachment-preview-attachment-drop-1");
  await app.waitUntil(() =>
    backend.calls.some(call => {
      const req = call.request as Record<string, unknown> | undefined;
      return call.action === "read_file_content" && req?.filePath === pastedImagePath && req?.encoding === "base64";
    }),
  );
  await app.press("attachment-preview-attachment-drop-1");
  await app.waitFor("image-lightbox-dialog");
  await app.waitFor("image-lightbox-img");
  expect(app.shows("Unable to display this image.")).toBe(false);
});
