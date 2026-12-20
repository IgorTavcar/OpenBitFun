import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession, openToolScene, type Backend } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

function withTranscriptText(backend: Backend, text: string, prompt = "Show outputs"): void {
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const req = data as { action?: string };
    if (req?.action === "get_session_transcript_view") {
      return {
        ok: true,
        value: {
          sessionId: "session-1",
          mode: "full",
          hasEarlier: false,
          turns: [
            {
              turnId: "turn-links",
              turnIndex: 0,
              kind: "user_dialog",
              status: "done",
              settled: true,
              startTimeMs: 1763150000000,
              assistantTimestampMs: 1763150001000,
              user: { id: "u-1", text: prompt, timestampMs: 1763150000000 },
              items: [{ kind: "text", id: "ans-links", roundIndex: 0, text }],
            },
          ],
        },
        transport: "dev",
      };
    }
    return invoke(data);
  };
}

test("session reply links route small code and small PDF inline, and open Office externally and reveal large files without preview_document", async () => {
  const backend = createBackend({
    fileContent: {
      "/repo/src/main.rs": "fn main() {}\n",
      "/repo/reports/q4.xlsx": "binary-xlsx-placeholder",
      "/repo/docs/small.pdf": "JVBERi0xLjcK",
      "/repo/docs/huge-scan.pdf": "binary-pdf-placeholder",
      "/repo/logs/huge.log": "small-fixture-body",
    },
  });
  withTranscriptText(
    backend,
    [
      "Generated outputs:",
      "- [q4.xlsx](reports/q4.xlsx)",
      "- [huge-scan.pdf](docs/huge-scan.pdf)",
      "- [huge.log](logs/huge.log)",
      "- [small.pdf](docs/small.pdf)",
      "- [main.rs](src/main.rs)",
    ].join("\n"),
  );

  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const seen: Array<{ action: string; request: Record<string, unknown> }> = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    const action = args.action ?? "";
    const request = args.request ?? {};
    if (
      action === "resolve_file_open_action" ||
      action === "open_file_in_external_app" ||
      action === "preview_document" ||
      action === "read_file_content"
    ) {
      seen.push({ action, request });
    }
    if (action === "resolve_file_open_action") {
      const path = String(request.path ?? "");
      if (path.endsWith(".xlsx")) {
        return {
          ok: true,
          value: {
            action: "open_external",
            category: "office_document",
            reason: "format_prefers_external",
            sizeBytes: 120_000,
            isRemoteWorkspace: false,
            canDownload: true,
          },
          transport: "dev",
        };
      }
      if (path.endsWith("huge-scan.pdf")) {
        return {
          ok: true,
          value: {
            action: "open_external",
            category: "pdf",
            reason: "exceeds_inline_size_limit",
            sizeBytes: 18 * 1024 * 1024,
            inlineLimitBytes: 5 * 1024 * 1024,
            isRemoteWorkspace: false,
            canDownload: true,
          },
          transport: "dev",
        };
      }
      if (path.endsWith("small.pdf")) {
        return {
          ok: true,
          value: {
            action: "inline_preview",
            category: "pdf",
            reason: "inline_supported",
            sizeBytes: 1_500_000,
            inlineLimitBytes: 5 * 1024 * 1024,
            isRemoteWorkspace: false,
            canDownload: true,
          },
          transport: "dev",
        };
      }
      if (path.endsWith("huge.log")) {
        return {
          ok: true,
          value: {
            action: "open_external",
            category: "text_or_code",
            reason: "exceeds_inline_size_limit",
            sizeBytes: 25 * 1024 * 1024,
            inlineLimitBytes: 1024 * 1024,
            isRemoteWorkspace: false,
            canDownload: true,
          },
          transport: "dev",
        };
      }
      return {
        ok: true,
        value: {
          action: "inline_preview",
          category: "text_or_code",
          reason: "inline_supported",
          sizeBytes: 13,
          inlineLimitBytes: 1024 * 1024,
          isRemoteWorkspace: false,
          canDownload: true,
        },
        transport: "dev",
      };
    }
    if (action === "open_file_in_external_app") {
      return {
        ok: true,
        value: { outcome: "opened_external", method: "open" },
        transport: "dev",
      };
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("q4.xlsx");

  // Reveal oversized files without launching a viewer or loading the Files pane.
  await app.press("text:q4.xlsx");
  await app.waitFor("Opened q4.xlsx in the default app.");

  await app.press("text:huge-scan.pdf");
  await app.waitFor("huge-scan.pdf (18 MB) is too large to preview. Shown in the file manager.");

  await app.press("text:huge.log");
  await app.waitFor("huge.log (25 MB) is too large to preview. Shown in the file manager.");

  expect(seen.filter(call => call.action === "open_file_in_external_app").map(call => call.request.path)).toEqual([
    "/repo/reports/q4.xlsx",
  ]);
  expect(backend.reveals).toEqual([
    "/repo/docs/huge-scan.pdf",
    "/repo/logs/huge.log",
  ]);
  expect(seen.some(call => call.action === "preview_document")).toBe(false);
  expect(seen.some(call => call.action === "read_file_content")).toBe(false);
  expect(
    seen
      .filter(call => call.action === "resolve_file_open_action")
      .every(
        call =>
          call.request.clientLocality === "local_desktop" &&
          typeof call.request.clientSupportsPdfPreview === "boolean" &&
          call.request.preference === "auto",
      ),
  ).toBe(true);

  // Small PDF opens inline in AuxPane when backend approves it.
  await app.press("text:small.pdf");
  await app.waitUntil(() =>
    seen.some(call => call.action === "resolve_file_open_action" && call.request.path === "/repo/docs/small.pdf"),
  );
  await app.waitFor("small.pdf");

  // Click small Rust file link: opens inline in AuxPane and reads content.
  await app.press("text:main.rs");
  await app.waitUntil(() =>
    seen.some(call => call.action === "read_file_content" && call.request.filePath === "/repo/src/main.rs"),
  );
});

test("preference setting forwards inline_preview / external_app and surfaces safety-limit & unavailable-viewer fallback toasts", async () => {
  const backend = createBackend({
    configs: {
      "app.flow_chat.file_link_open_behavior": "inline_preview",
    },
    fileContent: {
      "/repo/huge.xlsx": "xlsx",
      "/repo/small.pdf": "pdf",
      "/repo/src/app.ts": "export const x = 1;\n",
    },
  });
  withTranscriptText(
    backend,
    "Links: [huge.xlsx](huge.xlsx), [small.pdf](small.pdf), [app.ts](src/app.ts)",
  );

  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const resolveRequests: Array<Record<string, unknown>> = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "resolve_file_open_action") {
      const req = args.request ?? {};
      resolveRequests.push(req);
      const path = String(req.path ?? "");
      if (path.endsWith("huge.xlsx")) {
        return {
          ok: true,
          value: {
            action: "open_external",
            category: "office_document",
            reason: "exceeds_inline_safety_limit",
            sizeBytes: 8 * 1024 * 1024,
            inlineLimitBytes: 2 * 1024 * 1024,
            isRemoteWorkspace: false,
            canDownload: true,
          },
          transport: "dev",
        };
      }
      if (path.endsWith("small.pdf")) {
        return {
          ok: true,
          value: {
            action: "open_external",
            category: "pdf",
            reason: "inline_preview_unavailable",
            sizeBytes: 256 * 1024,
            inlineLimitBytes: 5 * 1024 * 1024,
            isRemoteWorkspace: false,
            canDownload: true,
          },
          transport: "dev",
        };
      }
      return {
        ok: true,
        value: {
          action: "open_external",
          category: "text_or_code",
          reason: "user_prefers_external",
          sizeBytes: 20,
          isRemoteWorkspace: false,
          canDownload: true,
        },
        transport: "dev",
      };
    }
    if (args.action === "open_file_in_external_app") {
      return {
        ok: true,
        value: { outcome: "opened_external", method: "open" },
        transport: "dev",
      };
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("huge.xlsx");

  // Even with inline preview preferred, an oversized spreadsheet is only revealed.
  await app.press("text:huge.xlsx");
  await app.waitFor("huge.xlsx (8.0 MB) is too large to preview. Shown in the file manager.");
  expect(backend.reveals).toEqual(["/repo/huge.xlsx"]);

  // When PDF inline viewer is unavailable on this client, small PDF degrades explicitly to external open.
  await app.press("text:small.pdf");
  await app.waitFor("Inline preview is unavailable here for small.pdf; opened in the default app instead.");

  expect(resolveRequests[0]?.preference).toBe("inline_preview");
  expect(resolveRequests[1]?.preference).toBe("inline_preview");
  expect(typeof resolveRequests[1]?.clientSupportsPdfPreview).toBe("boolean");

  // Switch stored preference to external_app and click app.ts.
  backend.handlers["openbitfun.invoke"]({
    action: "set_config",
    request: { path: "app.flow_chat.file_link_open_behavior", value: "external_app" },
  });
  await app.press("text:app.ts");
  await app.waitFor("Opened app.ts in the default app.");
  expect(resolveRequests[2]?.preference).toBe("external_app");
});

test("external open failure surfaces explicit file-manager fallback and hard errors without pretending success", async () => {
  const backend = createBackend({
    fileContent: {
      "/repo/archive.7z": "7z",
      "/repo/broken.bin": "bin",
    },
  });
  withTranscriptText(
    backend,
    "Files: [archive.7z](archive.7z) and [broken.bin](broken.bin)",
  );

  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "resolve_file_open_action") {
      return {
        ok: true,
        value: {
          action: "open_external",
          category: "binary",
          reason: "format_prefers_external",
          sizeBytes: 4096,
          isRemoteWorkspace: false,
          canDownload: true,
        },
        transport: "dev",
      };
    }
    if (args.action === "open_file_in_external_app") {
      const path = String(args.request?.path ?? "");
      if (path.endsWith("archive.7z")) {
        return {
          ok: true,
          value: {
            outcome: "revealed_in_file_manager",
            method: "file_manager",
            fallbackReason: "no associated application",
          },
          transport: "dev",
        };
      }
      return {
        ok: false,
        error: "Failed to open broken.bin in default application and file manager",
        transport: "dev",
      };
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("archive.7z");

  await app.press("text:archive.7z");
  await app.waitFor("Could not open archive.7z in a default app; revealed it in your file manager instead.");

  await app.press("text:broken.bin");
  await app.waitFor("Could not open broken.bin externally: Failed to open broken.bin in default application and file manager");
});

test("browser/remote CLI peer session link reports no_local_shell and surfaces explicit unsupported state without local open or conversion", async () => {
  const backend = createBackend({
    configs: {
      "app.flow_chat.file_link_open_behavior": "external_app",
    },
    fileContent: {
      "/srv/reports/budget.xlsx": "xlsx",
    },
  });
  withTranscriptText(backend, "Report: [budget.xlsx](reports/budget.xlsx)");

  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "resolve_file_open_action") {
      return {
        ok: true,
        value: {
          action: "unsupported",
          category: "office_document",
          reason: "remote_workspace_external_unavailable",
          sizeBytes: 8_000_000,
          isRemoteWorkspace: true,
          canDownload: true,
        },
        transport: "dev",
      };
    }
    return baseInvoke(data);
  };

  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: {
      revision: 1,
      full: true,
      removedDeviceIds: [],
      totals: { running: 0, waiting: 0, unread: 0 },
      devices: [
        fleetDeviceRow("entry", "Entry", [], { isClientDevice: true }),
        fleetDeviceRow(
          "owner",
          "Linux Builder",
          [
            {
              workspaceId: "ws-ssh",
              name: "SSH Project",
              kind: "remote_ssh",
              rootPath: "/srv",
              sessions: [fleetSessionRow("owner", "ws-ssh", "session-1", "Remote session")],
            },
          ],
          { hostKind: "cli", state: "online" },
        ),
      ],
    },
  });

  const app = await open("./fixtures/obpApp.tsx", {
    ...DESKTOP,
    platform: "web",
    host: { handlers: host.handlers },
  });
  await app.press("id:sidebar-session-session-1");
  await app.waitFor("budget.xlsx");

  await app.press("text:budget.xlsx");
  await app.waitFor(
    "budget.xlsx lives in a remote workspace and cannot open in a local app. Download it from the Files panel to open locally.",
  );

  const resolveCalls = host.fleetCalls.filter(call => call.command === "resolve_file_open_action");
  expect(resolveCalls).toHaveLength(1);
  expect(resolveCalls[0].target).toBe("owner");
  expect((resolveCalls[0].args.request as Record<string, unknown>).clientLocality).toBe("no_local_shell");
  expect((resolveCalls[0].args.request as Record<string, unknown>).preference).toBe("external_app");
  expect((resolveCalls[0].args.request as Record<string, unknown>).path).toBe("/srv/reports/budget.xlsx");
  expect(host.fleetCalls.some(call => call.command === "open_file_in_external_app")).toBe(false);
  expect(host.fleetCalls.some(call => call.command === "preview_document")).toBe(false);
  expect(host.fleetCalls.some(call => call.command === "read_file_content")).toBe(false);
});

test("older host without resolve_file_open_action degrades cleanly to inline preview for small files", async () => {
  const backend = createBackend({
    fileContent: {
      "/repo/notes.md": "# Legacy host notes",
    },
  });
  withTranscriptText(backend, "See [notes.md](notes.md)");

  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = (data ?? {}) as { action?: string };
    if (args.action === "resolve_file_open_action") {
      return { ok: false, error: "unknown command: resolve_file_open_action", transport: "dev" };
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("notes.md");

  await app.press("text:notes.md");
  await app.waitUntil(() =>
    backend.calls.some(
      call =>
        call.action === "read_file_content" &&
        (call.request as Record<string, unknown> | undefined)?.filePath === "/repo/notes.md",
    ),
  );
});

test("FilesScene skips read_file_content for oversized text files and offers Open in default app", async () => {
  const backend = createBackend({
    files: [{ name: "huge.log", path: "/repo/huge.log", isDirectory: false, size: 25 * 1024 * 1024 }],
    fileContent: { "/repo/huge.log": "should-never-be-read" },
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const openedExternal: string[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "open_file_in_external_app") {
      openedExternal.push(String(args.request?.path ?? ""));
      return { ok: true, value: { outcome: "opened_external", method: "open" }, transport: "dev" };
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openToolScene(app, "files");
  await app.waitFor("Explorer");

  await app.press("huge.log");
  await app.waitFor("25 MB is too large to preview here: open it in an external app.");
  expect(
    backend.calls.some(
      call =>
        call.action === "read_file_content" &&
        (call.request as Record<string, unknown> | undefined)?.filePath === "/repo/huge.log",
    ),
  ).toBe(false);

  await app.press("file-reveal-in-manager");
  await app.waitUntil(() => backend.reveals.length === 1);
  expect(backend.reveals).toEqual(["/repo/huge.log"]);
  await app.press("file-open-external");
  await app.waitFor("Opened huge.log in the default app.");
  expect(openedExternal).toEqual(["/repo/huge.log"]);
});

test("file menus distinguish the link from its resolved path and bypass the preview policy", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  const opened: unknown[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: unknown };
    if (action === "open_file_in_external_app") {
      opened.push(request);
      return { ok: true, value: null };
    }
    return invoke(data);
  };
  const link = "docs/My%20report.pdf#L8";
  withTranscriptText(backend, `Output: [report](${link})`, 'Please read #file:"docs/My report.pdf"');
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("report");
  await app.rightClick("text:report");
  await app.chooseMenuItem("Copy Link");
  expect(app.clipboard()).toBe(link);
  await app.rightClick("text:report");
  await app.chooseMenuItem("Copy path");
  expect(app.clipboard()).toBe("/repo/docs/My report.pdf");
  await app.rightClick("text:report");
  await app.chooseMenuItem("Open in default app");
  await app.waitFor("The system did not confirm whether it opened My report.pdf.");
  expect(opened).toEqual([{ workspaceId: "workspace-1", path: "/repo/docs/My report.pdf" }]);
  await app.rightClick("user-file-ref-My report.pdf");
  await app.chooseMenuItem("Reveal in file manager");
  await app.waitUntil(() => backend.reveals.length === 1);
  expect(backend.reveals).toEqual(["/repo/docs/My report.pdf"]);
  expect(backend.calls.some(c => c.action === "resolve_file_open_action")).toBe(false);
});

test("oversized embedded media follows the session policy without reading the video", async () => {
  const backend = createBackend();
  withTranscriptText(backend, '<video src="clips/demo%20video.mp4" controls></video>');
  const invoke = backend.handlers["openbitfun.invoke"];
  const size = 100 * 1024 * 1024;
  backend.handlers["openbitfun.invoke"] = data => {
    const { action } = data as { action: string };
    if (action === "get_file_metadata") return { ok: true, value: { size } };
    if (action === "resolve_file_open_action") {
      return { ok: true, value: { action: "open_external", category: "media", reason: "exceeds_inline_safety_limit", sizeBytes: size } };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("doc-video-open");
  await app.waitUntil(() => backend.reveals.length === 1);
  expect(backend.reveals).toEqual(["/repo/clips/demo video.mp4"]);
  expect(backend.actions()).not.toContain("read_file_content");
});

test("a file chip uses the same non-previewable handoff, and reveal failures stay visible", async () => {
  const backend = createBackend();
  withTranscriptText(backend, "Build: [failed reveal](dist/blocked.bin)", "Use #file:dist/build.bin");
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: { path?: string } };
    if (action === "resolve_file_open_action") {
      return { ok: true, value: { action: "open_external", reason: "format_not_previewable_inline", category: "binary" } };
    }
    if (action === "reveal_in_explorer" && request?.path === "/repo/dist/blocked.bin") {
      return { ok: false, error: "Access denied" };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("user-file-ref-build.bin");
  await app.waitFor("No preview for build.bin. Shown in the file manager.");
  expect(backend.reveals).toEqual(["/repo/dist/build.bin"]);
  await app.rightClick("text:failed reveal");
  await app.chooseMenuItem("Open Link");
  await app.waitFor("Could not show blocked.bin in the file manager. Permission denied. Check the permissions required for this operation.");
  expect(app.shows("No preview for blocked.bin. Shown in the file manager.")).toBe(false);
  expect(backend.calls.some(c => ["read_file_content", "preview_document", "open_file_in_external_app"].includes(c.action))).toBe(false);
});

test("session source links reveal the requested line, including on an already open tab", async () => {
  const backend = createBackend({ fileContent: { "/repo/src/main.rs": "fn main() {\n  run();\n}\n" } });
  withTranscriptText(backend, "Source: [body](src/main.rs#L2-L3) and [end](src/main.rs:3:1)");
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("text:body");
  await app.waitFor("Ln 2, Col 1");
  await app.press("text:end");
  await app.waitFor("Ln 3, Col 1");
  expect(backend.calls.filter(c => c.action === "read_file_content")).toHaveLength(1);
});
