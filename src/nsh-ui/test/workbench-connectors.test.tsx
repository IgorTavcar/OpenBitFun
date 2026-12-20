import { expect, open, test } from "nsh/test";
import { openSession, openToolScene, showDevices, type BackendOptions, createBackend, createDeviceBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

interface WorkbenchBackendOptions extends BackendOptions {
  /** Shells the host already runs (`terminal_list`), e.g. one an agent started. */
  terminalSessions?: Array<Record<string, unknown>>;
}

interface ExtendedHarness {
  handlers: Record<string, (data: unknown) => unknown>;
  /** The base fixture's records: every command it answered and every config write. */
  calls: Array<{ action: string; request: unknown }>;
  settingsWrites: Array<{ path: string; value: unknown }>;
  fileWrites: Array<{
    workspaceId?: string;
    workspacePath?: string;
    filePath: string;
    content: string;
    expectedHash?: string;
  }>;
  formStateWrites: Array<Record<string, unknown>>;
  configuredBots: Array<Record<string, unknown>>;
  startedConnections: Array<{ method: string; lan_ip?: unknown }>;
  stoppedConnections: Array<string | null>;
  stopBotCount: () => number;
  weixinQrStarts: () => number;
  /** Every `remote_connect_weixin_qr_poll` request, in order. */
  weixinPolls: Array<Record<string, unknown>>;
  /** Every `remote_connect_set_allowed` value, in order. */
  allowedWrites: boolean[];
  /** Every device id an `account_delete_device` named, in order. */
  deletedDevices: string[];
  verboseWrites: boolean[];
  modelDiscoveryCalls: Array<Record<string, unknown>>;
  connectionTestCalls: Array<Record<string, unknown>>;
  savedModelLists: Array<Array<Record<string, unknown>>>;
  /** Another writer (an agent, a second editor) changes a file on disk. */
  externalWrite: (path: string, text: string) => void;
}

function createWorkbenchBackend(
  options: WorkbenchBackendOptions = {},
  deviceMode = false,
): ExtendedHarness {
  const base = deviceMode ? createDeviceBackend(options) : createBackend(options);
  const originalInvoke = base.handlers["openbitfun.invoke"];

  const filesText: Record<string, string> = { ...(options.fileContent ?? {}) };
  const fileVersions: Record<string, number> = {};
  const fileWrites: ExtendedHarness["fileWrites"] = [];
  const formStateWrites: Array<Record<string, unknown>> = [];
  const configuredBots: Array<Record<string, unknown>> = [];
  const startedConnections: Array<{ method: string; lan_ip?: unknown }> = [];
  const stoppedConnections: Array<string | null> = [];
  const verboseWrites: boolean[] = [];
  const modelDiscoveryCalls: Array<Record<string, unknown>> = [];
  const connectionTestCalls: Array<Record<string, unknown>> = [];
  const savedModelLists: Array<Array<Record<string, unknown>>> = [];

  let stopBotCalls = 0;
  let weixinQrCalls = 0;
  let remoteControlAllowed = true;
  const deletedDevices: string[] = [];
  const allowedWrites: boolean[] = [];
  const weixinPolls: Array<Record<string, unknown>> = [];
  let botVerbose = false;
  let botConnected: string | null = null;
  let formState: Record<string, unknown> = {
    telegram_bot_token: "",
    feishu_app_id: "",
    feishu_app_secret: "",
  };

  const handlers: Record<string, (data: unknown) => unknown> = {
    ...base.handlers,
    "openbitfun.invoke": (data: unknown) => {
      const args = (data ?? {}) as { action?: string; request?: unknown; raw?: unknown };
      const action = args.action ?? "";
      const hasRaw = Object.prototype.hasOwnProperty.call(args, "raw");
      const payload = ((hasRaw ? args.raw : args.request) ?? {}) as Record<string, unknown>;

      switch (action) {
        case "write_file_content": {
          if (hasRaw) throw new Error("write_file_content must use invokeCommand");
          const filePath = String(payload.filePath ?? "");
          const content = String(payload.content ?? "");
          // The host checks `expectedHash` against the file under its write lock
          // and refuses a stale save with the typed FILE_CONFLICT error.
          if (typeof payload.expectedHash === "string") {
            const current = Object.prototype.hasOwnProperty.call(filesText, filePath)
              ? filesText[filePath]
              : ((originalInvoke({ action: "read_file_content", request: { filePath } }) as { value?: unknown })?.value);
            const actual =
              typeof current === "string" ? crypto.createHash("sha256").update(current).digest("hex") : "";
            if (actual !== payload.expectedHash) {
              return { ok: false, error: "FILE_CONFLICT: File changed after it was read; refresh before saving", transport: "dev" };
            }
          }
          filesText[filePath] = content;
          fileVersions[filePath] = (fileVersions[filePath] ?? 1_700_000_000_000) + 1;
          fileWrites.push({
            workspaceId: typeof payload.workspaceId === "string" ? payload.workspaceId : undefined,
            workspacePath: typeof payload.workspacePath === "string" ? payload.workspacePath : undefined,
            filePath,
            content,
            ...(typeof payload.expectedHash === "string" ? { expectedHash: payload.expectedHash } : {}),
          });
          return { ok: true, value: null, transport: "dev" };
        }
        case "terminal_list": {
          if (!options.terminalSessions) return originalInvoke(data);
          return { ok: true, value: options.terminalSessions, transport: "dev" };
        }
        case "get_file_metadata": {
          const path = String(payload.path ?? "");
          if (fileVersions[path] !== undefined && filesText[path] !== undefined) {
            return {
              ok: true,
              value: { path, modified: fileVersions[path], size: filesText[path].length },
              transport: "dev",
            };
          }
          return originalInvoke(data);
        }
        case "read_file_content": {
          const filePath = String(payload.filePath ?? "");
          if (Object.prototype.hasOwnProperty.call(filesText, filePath)) {
            return { ok: true, value: filesText[filePath], transport: "dev" };
          }
          return originalInvoke(data);
        }
        case "list_ai_models_by_config": {
          if (hasRaw) throw new Error("list_ai_models_by_config must use invokeCommand");
          const cfg = (payload.config ?? {}) as Record<string, unknown>;
          modelDiscoveryCalls.push(cfg);
          return {
            ok: true,
            value: [
              {
                id: "gpt-4.1",
                display_name: "GPT-4.1",
                owned_by: "openai",
                context_window: 1000000,
                max_tokens: 500000,
              },
              {
                id: "o3-mini",
                name: "o3-mini",
                owned_by: "openai",
                context_window: 200000,
                max_tokens: 100000,
              },
            ],
            transport: "dev",
          };
        }
        case "test_ai_config_connection": {
          if (hasRaw) throw new Error("test_ai_config_connection must use invokeCommand");
          const cfg = (payload.config ?? {}) as Record<string, unknown>;
          connectionTestCalls.push(cfg);
          return {
            ok: true,
            value: {
              success: true,
              response_time_ms: 142,
              model_response: "OK",
            },
            transport: "dev",
          };
        }
        case "set_config": {
          const path = String(payload.path ?? payload.key ?? "");
          if (path === "ai.models" && Array.isArray(payload.value)) {
            savedModelLists.push(payload.value as Array<Record<string, unknown>>);
          }
          return originalInvoke(data);
        }
        case "remote_connect_status": {
          if (!hasRaw) throw new Error("remote_connect_status takes no request wrapper");
          return {
            ok: true,
            // The 2.0 shape: the retired relay fields stay, always empty.
            value: {
              connections: [],
              relay_connected: false,
              relay_url: null,
              active_method: null,
              clients: [],
              bot_connected: botConnected,
              bot_verbose_mode: botVerbose,
              remote_control_allowed: remoteControlAllowed,
            },
            transport: "dev",
          };
        }
        case "remote_connect_get_methods": {
          if (!hasRaw) throw new Error("remote_connect_get_methods takes no request wrapper");
          return {
            ok: true,
            value: [
              { id: "bot_feishu", name: "Feishu Bot", available: true, description: "Via Feishu messenger" },
              { id: "bot_telegram", name: "Telegram Bot", available: true, description: "Via Telegram" },
              { id: "bot_weixin", name: "WeChat (Weixin)", available: true, description: "Via WeChat iLink bot" },
            ],
            transport: "dev",
          };
        }
        case "remote_connect_get_form_state": {
          if (!hasRaw) throw new Error("remote_connect_get_form_state takes no request wrapper");
          return { ok: true, value: formState, transport: "dev" };
        }
        case "remote_connect_set_form_state": {
          if (hasRaw) throw new Error("remote_connect_set_form_state must use request wrapper");
          formState = { ...payload };
          formStateWrites.push({ ...payload });
          return { ok: true, value: null, transport: "dev" };
        }
        case "remote_connect_configure_bot": {
          if (hasRaw) throw new Error("remote_connect_configure_bot must use request wrapper");
          configuredBots.push({ ...payload });
          return { ok: true, value: null, transport: "dev" };
        }
        case "remote_connect_start": {
          if (hasRaw) throw new Error("remote_connect_start must use request wrapper");
          const method = String(payload.method ?? "");
          // The retired LAN field is no longer sent.
          startedConnections.push({ method, ...("lan_ip" in payload ? { lan_ip: payload.lan_ip } : {}) });
          if (!method.startsWith("bot_")) {
            return { ok: false, error: "RELAY_METHOD_RETIRED: unsupported: the OpenBitFun relay was retired in OpenBitFun 2.0" };
          }
          if (method === "bot_telegram") {
            botConnected = "Telegram(@openbitfun_bot)";
          } else if (method === "bot_feishu") {
            botConnected = "Feishu(cli_feishu_1)";
          }
          return {
            ok: true,
            value: {
              method,
              qr_url: null,
              qr_data: null,
              bot_pairing_code: method.startsWith("bot_") ? "PAIR-1234" : null,
              bot_link: method === "bot_telegram" ? "https://t.me/openbitfun_bot" : null,
              pairing_state: "waiting_for_scan",
            },
            transport: "dev",
          };
        }
        case "remote_connect_stop": {
          if (hasRaw) throw new Error("remote_connect_stop must use request wrapper");
          const method = typeof payload.method === "string" ? payload.method : null;
          stoppedConnections.push(method);
          return { ok: true, value: null, transport: "dev" };
        }
        case "remote_connect_stop_bot": {
          if (!hasRaw) throw new Error("remote_connect_stop_bot takes no request wrapper");
          stopBotCalls += 1;
          botConnected = null;
          return { ok: true, value: null, transport: "dev" };
        }
        case "remote_connect_weixin_qr_start": {
          if (hasRaw) throw new Error("remote_connect_weixin_qr_start must use request wrapper");
          weixinQrCalls += 1;
          return {
            ok: true,
            value: {
              session_key: "wx-qr-1",
              qr_image_url: "https://weixin.example/qr/wx-qr-1",
              message: "Scan QR code with WeChat",
            },
            transport: "dev",
          };
        }
        case "account_delete_device": {
          if (!hasRaw) throw new Error("account_delete_device takes positional targetDeviceId");
          deletedDevices.push(String(payload.targetDeviceId ?? ""));
          return { ok: true, value: null, transport: "dev" };
        }
        case "remote_connect_set_allowed": {
          if (hasRaw) throw new Error("remote_connect_set_allowed must use request wrapper");
          remoteControlAllowed = payload.allowed === true;
          allowedWrites.push(remoteControlAllowed);
          return { ok: true, value: null, transport: "dev" };
        }
        case "remote_connect_weixin_qr_poll": {
          if (hasRaw) throw new Error("remote_connect_weixin_qr_poll must use request wrapper");
          weixinPolls.push({ ...payload });
          return {
            ok: true,
            value: payload.verify_code
              ? { status: "scanned", message: "Confirm on your phone" }
              : { status: "need_verify_code", message: "Enter the number shown in WeChat" },
            transport: "dev",
          };
        }
        case "remote_connect_get_bot_verbose_mode": {
          if (!hasRaw) throw new Error("remote_connect_get_bot_verbose_mode takes no request wrapper");
          return { ok: true, value: botVerbose, transport: "dev" };
        }
        case "remote_connect_set_bot_verbose_mode": {
          if (!hasRaw) throw new Error("remote_connect_set_bot_verbose_mode takes positional verbose");
          botVerbose = payload.verbose === true;
          verboseWrites.push(botVerbose);
          return { ok: true, value: null, transport: "dev" };
        }
        default:
          return originalInvoke(data);
      }
    },
  };

  return {
    handlers,
    calls: base.calls,
    settingsWrites: base.settingsWrites,
    fileWrites,
    formStateWrites,
    configuredBots,
    startedConnections,
    stoppedConnections,
    stopBotCount: () => stopBotCalls,
    weixinQrStarts: () => weixinQrCalls,
    weixinPolls,
    allowedWrites,
    deletedDevices,
    verboseWrites,
    modelDiscoveryCalls,
    connectionTestCalls,
    savedModelLists,
    externalWrite: (path: string, text: string) => {
      filesText[path] = text;
      fileVersions[path] = (fileVersions[path] ?? 1_700_000_000_000) + 1000;
    },
  };
}

test("files scene edits code and markdown files, tracks open tabs, uses dropdown actions, and supports AuxPane compact mode", async () => {
  const backend = createWorkbenchBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "files");
  await app.waitFor("Explorer");
  await app.waitFor("workbench-switch-files");
  await app.waitFor("workbench-switch-terminal");
  await app.press("main.rs");
  await app.waitFor("fn main() {");
  await app.waitFor("file-tab-main.rs");
  // The host watcher is registered on the root, as the desktop explorer does.
  await app.waitFor("LF");

  // Code opens straight into the editor: nothing to save until the text changes.
  expect(app.texts()).not.toContain("Save file");
  await app.type("file-editor", "// edited\n");
  await app.waitFor("Unsaved changes");
  await app.waitFor("Save file");

  // Discard returns to the disk copy without writing.
  await app.press("file-discard");
  await app.waitUntil(() => !app.texts().includes("Unsaved changes"));
  expect(backend.fileWrites).toHaveLength(0);

  // A draft survives switching to another tab and back.
  await app.type("file-editor", "// edited\n");
  await app.waitFor("Unsaved changes");
  await app.press("README.md");
  await app.waitFor("Markdown preview from the host.");
  await app.waitFor("file-tab-dirty-main.rs");
  await app.press("file-tab-main.rs");
  await app.waitFor("Unsaved changes");
  await app.press("file-save");
  await app.waitUntil(() => !app.shows("file-save"));
  expect(app.shows("Saved main.rs")).toBe(false);

  expect(backend.fileWrites).toHaveLength(1);
  expect(backend.fileWrites[0]).toMatchObject({
    workspaceId: "workspace-1",
    workspacePath: "/repo",
    filePath: "/repo/main.rs",
  });
  expect(backend.fileWrites[0].content).toContain("// edited");
  // The save names the disk text it was edited against; the host enforces it.
  expect(backend.fileWrites[0].expectedHash).toMatch(/^[0-9a-f]{64}$/);

  // Markdown opens directly editable in visual Preview and stays editable after Save.
  await app.press("README.md");
  await app.waitFor("Markdown preview from the host.");
  await app.waitFor("file-tab-README.md");
  await app.waitFor("file-editor");
  await app.type("file-editor", "More notes.\n");
  const editorBeforeSave = app.layout("file-editor")!;
  await app.press("file-save");
  await app.waitUntil(() => !app.shows("Unsaved changes"));
  expect(app.shows("Saved README.md")).toBe(false);
  expect(app.layout("file-editor")?.y).toBe(editorBeforeSave.y);
  expect(backend.fileWrites).toHaveLength(2);

  // A save that finds a newer disk copy stops and asks; Overwrite writes anyway.
  await app.type("file-editor", "Mine.\n");
  const editorBeforeConflict = app.layout("file-editor")!;
  backend.externalWrite("/repo/README.md", "# Agent rewrote this\n");
  await app.press("file-save");
  await app.waitFor("file-conflict-overwrite");
  expect(app.layout("file-editor")).toEqual(editorBeforeConflict);
  expect(app.layout("file-conflict-overwrite")!.x).toBeLessThan(200);
  expect(backend.fileWrites).toHaveLength(2);
  await app.press("file-conflict-overwrite");
  await app.waitUntil(() => !app.shows("Unsaved changes"));
  expect(backend.fileWrites).toHaveLength(3);
  expect(backend.fileWrites[2].content).toContain("Mine.");
  // Overwrite is the user's choice to replace the newer copy: it sends no hash.
  expect(backend.fileWrites[2].expectedHash).toBeUndefined();

  // A clean open file follows its disk copy when the watcher reports a change.
  backend.externalWrite("/repo/README.md", "# Reloaded from the watcher\n");
  await app.host.send("openbitfun.event", {
    event: "file-system-changed",
    payload: [{ path: "/repo/README.md", kind: "modify", timestamp: 1 }],
  });
  await app.waitFor("Reloaded from the watcher");

  // Closing a dirty tab asks first; Discard and close drops the draft unwritten.
  await app.press("file-tab-main.rs");
  await app.waitUntil(() => app.texts().some(text => text.startsWith("fn main()")));
  await app.type("file-editor", "// scratch\n");
  await app.waitFor("Unsaved changes");
  await app.hover("file-tab-main.rs");
  await app.press("close-file-tab-main.rs");
  await app.waitFor("Discard and close");
  await app.press("Discard and close");
  await app.waitUntil(() => !app.shows("file-tab-main.rs"));
  expect(backend.fileWrites).toHaveLength(3);

  // File actions dropdown creates a new file and confirms delete.
  await app.press("file-actions-menu");
  await app.press("New file");
  await app.type("entry-name", "notes.txt");
  await app.press("Save");
  await app.waitFor("notes.txt");

  await app.press("file-actions-menu");
  await app.press("Delete");
  await app.waitFor("file-delete-confirm");
  await app.press("file-delete-confirm");

  // A session's inspector mounts FilesScene in compact mode when the side pane opens on Files.
  await openSession(app, "NSH skeleton");
  await app.press("id:session-tools-toggle");
  await app.waitFor("Explorer");
});

test("files and git stack list then detail with a back control when the scene is narrow", async () => {
  const backend = createWorkbenchBackend();
  // A trusted repository for the Git half; everything else is the workbench host.
  const diffRequests: Array<Record<string, unknown>> = [];
  const gitAnswers: Record<string, (payload: Record<string, unknown>) => unknown> = {
    git_is_repository: () => true,
    git_get_repository_trust: () => ({
      state: "trusted",
      repositoryPath: "/repo",
      detail: null,
      manualCommand: null,
    }),
    git_get_diff: payload => {
      diffRequests.push(payload);
      return "diff --git a/main.rs b/main.rs\n--- a/main.rs\n+++ b/main.rs\n@@ -1 +1 @@\n-old\n+new staged line";
    },
    git_get_branches: () => [],
    git_get_commits: () => [],
    git_get_graph: () => ({ nodes: [], maxLane: 0 }),
    git_list_worktrees: () => [],
  };
  const workbenchInvoke = backend.handlers["openbitfun.invoke"];
  const handlers = {
    ...backend.handlers,
    "openbitfun.invoke": (data: unknown) => {
      const args = (data ?? {}) as { action?: string; request?: unknown; raw?: unknown };
      const answer = gitAnswers[args.action ?? ""];
      if (!answer) return workbenchInvoke(data);
      const payload = ((args.raw ?? args.request) ?? {}) as Record<string, unknown>;
      return { ok: true, value: answer(payload), transport: "dev" };
    },
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers } });

  await openToolScene(app, "files");
  await app.waitFor("Explorer");
  // Wide: explorer and preview sit side by side, no back control.
  expect(app.shows("files-stack-back")).toBe(false);

  await app.setViewport(560, 900);
  // Narrow: the list is the whole view until a file is opened.
  await app.waitFor("README.md");
  expect(app.shows("files-stack-back")).toBe(false);
  await app.press("main.rs");
  await app.waitFor("files-stack-back");
  await app.waitUntil(() => app.texts().some(text => text.startsWith("fn main()")));
  expect(app.shows("explorer-row-README.md")).toBe(false);

  // Back returns to the list; the open tab survives.
  await app.press("files-stack-back");
  await app.waitFor("explorer-row-README.md");
  expect(app.shows("files-stack-back")).toBe(false);
  expect(app.texts().some(text => text.startsWith("fn main()"))).toBe(false);

  // Git: a pressed change pushes its diff with the same request; back returns to the list.
  await app.setViewport(1440, 900);
  // The tool switcher of the full-width header (visual spec §4.10) names Git "Changes".
  await app.press("workbench-switch-git");
  await app.waitFor("Working Copy");
  await app.setViewport(560, 900);
  await app.waitFor("label:git-staged-main.rs");
  expect(app.shows("label:git-stack-back")).toBe(false);
  await app.press("label:git-staged-main.rs");
  await app.waitFor("label:git-stack-back");
  expect(app.shows("label:git-commit-message")).toBe(false);
  expect(diffRequests.at(-1)).toMatchObject({ params: { files: ["/repo/main.rs"], staged: true } });
  await app.press("label:git-stack-back");
  await app.waitFor("label:git-commit-message");
  expect(app.shows("label:git-stack-back")).toBe(false);
});

test("devices scene configures Telegram/Feishu bots and starts WeChat QR via modals; the 1.x relay row is gone", async () => {
  const backend = createWorkbenchBackend({}, true);
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
  });

  // Chat apps live in Settings › Account › Devices and chat apps.
  await app.press("Settings");
  await app.press("Devices and chat apps");
  await app.waitFor("label:channels-section");
  await app.waitFor("Not connected");
  // The legacy verbose/concise reply-mode toggle has been removed; bots stream completed text segments automatically.
  expect(app.shows("connector-bot-verbose")).toBe(false);

  // Open Telegram channel modal, configure & start, then close modal.
  await app.press("channel-toggle-telegram");
  await app.type("connector-telegram-token", "tg-bot-token-123");
  await app.press("connector-telegram-connect");
  // The first connection waits for the Remote Connect disclaimer, as on the desktop.
  await app.waitFor("remote-disclaimer-agree");
  expect(backend.configuredBots.length).toBe(0);
  await app.press("remote-disclaimer-agree");
  await app.waitFor("Connected · @openbitfun_bot");
  expect(backend.configuredBots.at(-1)).toMatchObject({
    bot_type: "telegram",
    bot_token: "tg-bot-token-123",
  });
  expect(backend.startedConnections).toContainEqual({ method: "bot_telegram" });
  await app.press("text:Done");
  // The connected app's row offers Disconnect instead of Connect; the others keep Connect.
  expect(app.shows("channel-toggle-telegram")).toBe(false);
  expect(app.shows("channel-toggle-feishu")).toBe(true);

  // Stop bot from the connected app's own row; the confirmation is a toast, not a banner.
  await app.press("connector-bot-stop");
  await app.waitFor("channel-toggle-telegram");
  expect(backend.stopBotCount()).toBe(1);

  // Open Feishu channel modal, configure & start, then close modal.
  await app.press("channel-toggle-feishu");
  await app.type("connector-feishu-app-id", "cli_app_1");
  await app.type("connector-feishu-app-secret", "sec_feishu_1");
  await app.press("connector-feishu-connect");
  await app.waitFor("Connected · cli_feishu_1");
  expect(backend.configuredBots.at(-1)).toMatchObject({
    bot_type: "feishu",
    app_id: "cli_app_1",
    app_secret: "sec_feishu_1",
  });
  expect(backend.startedConnections).toContainEqual({ method: "bot_feishu" });
  await app.press("text:Done");

  // Open WeChat channel modal & start QR, then close modal.
  await app.press("channel-toggle-weixin");
  await app.press("connector-weixin-qr-start");
  await app.waitFor("connector-weixin-qr");
  expect(backend.weixinQrStarts()).toBe(1);
  // Raw QR URL noise and duplicate raw-English host notices stay hidden once the QR renders.
  expect(app.shows("text:https://weixin.example/qr/wx-qr-1")).toBe(false);
  expect(app.shows("text:Scan QR code with WeChat")).toBe(false);
  expect(app.shows("connector-weixin-copy-url")).toBe(false);
  // need_verify_code asks for the number and sends it with the next poll only.
  await app.press("connector-weixin-qr-poll");
  await app.waitFor("connector-weixin-verify-code");
  expect(backend.weixinPolls.at(-1)).toMatchObject({ session_key: "wx-qr-1", verify_code: null });
  await app.type("connector-weixin-verify-code", "4821");
  await app.press("connector-weixin-verify-submit");
  await app.waitFor("Scanned. Confirm on your phone.");
  expect(backend.weixinPolls.at(-1)).toMatchObject({ session_key: "wx-qr-1", verify_code: "4821" });
  await app.press("label:modal-close");

  // Whether other devices may control this one.
  await app.press("remote-control-allowed");
  await app.waitUntil(() => backend.allowedWrites.length === 1);
  expect(backend.allowedWrites).toEqual([false]);

  // The verbose/concise toggle stays removed even after connecting a chat app.
  expect(app.shows("connector-bot-verbose")).toBe(false);

  // The 1.x mobile web relay is retired in 2.0, and the OBP paired-client card stays hidden when no paired clients exist.
  expect(app.shows("channel-toggle-relay")).toBe(false);
  expect(app.shows("obp-pairing-card")).toBe(false);
  expect(backend.startedConnections.every(item => item.method.startsWith("bot_"))).toBe(true);
  expect(backend.stoppedConnections).toEqual([]);
});

test("chat app modal errors stay scoped to the modal that caused them", async () => {
  const backend = createWorkbenchBackend({}, true);
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action } = data as { action?: string };
    if (action === "remote_connect_configure_bot") {
      return { ok: false, error: "feishu credentials rejected", transport: "dev" };
    }
    return baseInvoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("Devices and chat apps");
  await app.waitFor("label:channels-section");

  await app.press("channel-toggle-feishu");
  await app.type("connector-feishu-app-id", "cli_bad");
  await app.type("connector-feishu-app-secret", "sec_bad");
  await app.press("connector-feishu-connect");
  await app.waitFor("remote-disclaimer-agree");
  await app.press("remote-disclaimer-agree");
  await app.waitFor("text:feishu credentials rejected");
  await app.press("text:Done");

  // Opening WeChat starts with a clean modal — no stale Feishu error bleeds across.
  await app.press("channel-toggle-weixin");
  await app.waitFor("connector-weixin-qr-start");
  expect(app.shows("text:feishu credentials rejected")).toBe(false);
});

test("distributed fleet_bots view shows cross-device hosts, binds with host picker, pauses, migrates, and force-unbinds offline hosts", async () => {
  const backend = createWorkbenchBackend({}, true);
  const baseInvoke = backend.handlers["openbitfun.invoke"];

  type MockBotChannel = {
    botType: string;
    state: string;
    source: string;
    ownerDeviceId?: string;
    ownerDeviceName?: string;
    ownerHostKind?: string;
    ownerOnline: boolean;
    ownerIsClientDevice: boolean;
    ownerSupportsBotsV1: boolean;
    configured: boolean;
    paired: boolean;
    enabled: boolean;
    listenerRunning: boolean;
    loginRequired: boolean;
    pairingCode?: string;
    canManage: boolean;
    canMigrate: boolean;
    canForceUnbind: boolean;
  };

  let channels: MockBotChannel[] = [
    {
      botType: "telegram",
      state: "unconnected",
      source: "none",
      ownerOnline: false,
      ownerIsClientDevice: false,
      ownerSupportsBotsV1: false,
      configured: false,
      paired: false,
      enabled: false,
      listenerRunning: false,
      loginRequired: false,
      canManage: false,
      canMigrate: false,
      canForceUnbind: false,
    },
    {
      botType: "feishu",
      state: "host_offline",
      source: "replica",
      ownerDeviceId: "old-box",
      ownerDeviceName: "OldBox",
      ownerHostKind: "cli",
      ownerOnline: false,
      ownerIsClientDevice: false,
      ownerSupportsBotsV1: false,
      configured: true,
      paired: true,
      enabled: true,
      listenerRunning: false,
      loginRequired: false,
      canManage: false,
      canMigrate: false,
      canForceUnbind: true,
    },
    {
      botType: "weixin",
      state: "listening",
      source: "live",
      ownerDeviceId: "ubuntu",
      ownerDeviceName: "Ubuntu",
      ownerHostKind: "cli",
      ownerOnline: true,
      ownerIsClientDevice: false,
      ownerSupportsBotsV1: true,
      configured: true,
      paired: true,
      enabled: true,
      listenerRunning: true,
      loginRequired: false,
      canManage: true,
      canMigrate: true,
      canForceUnbind: false,
    },
  ];
  let fleetVerbose = false;
  const botCalls: Array<{ action: string; target?: string; req?: Record<string, unknown> }> = [];

  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const rawArgs = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    let action = rawArgs.action ?? "";
    let req = (rawArgs.request ?? {}) as Record<string, unknown>;
    let target: string | undefined;
    if (action === "fleet_call" && typeof req.command === "string") {
      target = typeof req.target === "string" ? req.target : undefined;
      action = req.command;
      const innerArgs = (req.args ?? {}) as Record<string, unknown>;
      req = ((innerArgs.request ?? innerArgs) ?? {}) as Record<string, unknown>;
    }
    if (action === "fleet_bots") {
      return {
        ok: true,
        value: {
          revision: 7,
          channels,
          hostCandidates: [
            {
              deviceId: "ubuntu",
              deviceName: "Ubuntu",
              hostKind: "cli",
              state: "online",
              isClientDevice: false,
              supportsBotsV1: true,
              hostedChannels: ["weixin"],
            },
            {
              deviceId: "mac",
              deviceName: "MacBookPro",
              hostKind: "desktop",
              state: "online",
              isClientDevice: true,
              supportsBotsV1: true,
              hostedChannels: [],
            },
          ],
          botVerboseMode: fleetVerbose,
          anyConnected: channels.some(ch => ch.state !== "unconnected"),
          legacyUnreportedDevices: [],
        },
        transport: "dev",
      };
    }
    if (action === "bot_channel_connect") {
      botCalls.push({ action, target, req });
      channels = channels.map(ch =>
        ch.botType === "telegram"
          ? {
              ...ch,
              state: "awaiting_pairing",
              source: "live",
              ownerDeviceId: "ubuntu",
              ownerDeviceName: "Ubuntu",
              ownerHostKind: "cli",
              ownerOnline: true,
              ownerIsClientDevice: false,
              ownerSupportsBotsV1: true,
              configured: true,
              enabled: true,
              listenerRunning: true,
              pairingCode: "654321",
              canManage: true,
              canMigrate: true,
            }
          : ch,
      );
      return {
        ok: true,
        value: { botType: "telegram", pairingCode: "654321", channel: channels[0] },
        transport: "dev",
      };
    }
    if (action === "bot_channel_stop") {
      botCalls.push({ action, target, req });
      const bt = String(req.botType ?? "");
      channels = channels.map(ch =>
        ch.botType === bt ? { ...ch, state: "stopped", enabled: false, listenerRunning: false } : ch,
      );
      return { ok: true, value: channels.find(c => c.botType === bt), transport: "dev" };
    }
    if (action === "fleet_bot_migrate") {
      botCalls.push({ action, req });
      const bt = String(req.botType ?? "");
      channels = channels.map(ch =>
        ch.botType === bt
          ? {
              ...ch,
              state: "listening",
              ownerDeviceId: "mac",
              ownerDeviceName: "MacBookPro",
              ownerHostKind: "desktop",
              ownerIsClientDevice: true,
              enabled: true,
              listenerRunning: true,
            }
          : ch,
      );
      return {
        ok: true,
        value: { botType: bt, fromDeviceId: "ubuntu", toDeviceId: "mac", state: "listening" },
        transport: "dev",
      };
    }
    if (action === "fleet_bot_force_unbind") {
      botCalls.push({ action, req });
      const bt = String(req.botType ?? "");
      channels = channels.map(ch =>
        ch.botType === bt
          ? {
              ...ch,
              state: "unconnected",
              source: "none",
              ownerDeviceId: undefined,
              ownerDeviceName: undefined,
              configured: false,
              paired: false,
              enabled: false,
              listenerRunning: false,
              canManage: false,
              canMigrate: false,
              canForceUnbind: false,
            }
          : ch,
      );
      return { ok: true, value: { botType: bt, unboundLive: false, replicaRevoked: true }, transport: "dev" };
    }
    if (action === "fleet_bot_set_verbose") {
      botCalls.push({ action, req });
      fleetVerbose = Boolean(req.verbose);
      return { ok: true, value: { verbose: fleetVerbose, updatedDeviceIds: ["ubuntu", "mac"] }, transport: "dev" };
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("Devices and chat apps");
  await app.waitFor("Listening · On Ubuntu");
  expect(app.shows("text:On OldBox · Offline")).toBe(true);
  expect(app.shows("text:Not connected")).toBe(true);

  // The overflow menu sits to the left of the pill button so pill buttons align in one right-edge column.
  const connectBox = app.layout("channel-toggle-telegram")!;
  const pauseBox = app.layout("channel-stop-weixin")!;
  const menuBox = app.layout("channel-menu-weixin")!;
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(pauseBox.x);
  expect(Math.abs((pauseBox.x + pauseBox.width) - (connectBox.x + connectBox.width))).toBeLessThanOrEqual(1);

  // Connect Telegram while WeChat stays active on Ubuntu (multiple channels coexist).
  await app.press("channel-toggle-telegram");
  await app.waitFor("connector-host-select-telegram");
  await app.type("connector-telegram-token", "tg-dist-token");
  await app.press("connector-telegram-connect");
  await app.waitFor("remote-disclaimer-agree");
  await app.press("remote-disclaimer-agree");
  await app.waitFor("Listener started. Send pairing code 654321 to your bot to finish linking.");
  await app.press("text:Done");
  await app.waitFor("Awaiting pairing (code 654321) · On Ubuntu");

  // Pause WeChat running on Ubuntu.
  await app.press("channel-stop-weixin");
  await app.waitFor("Paused · On Ubuntu");

  // Migrate WeChat from Ubuntu to MacBookPro via the row's overflow menu.
  await app.press("channel-menu-weixin");
  await app.press("channel-migrate-weixin");
  await app.waitFor("connector-migrate-confirm");
  await app.press("connector-migrate-confirm");
  await app.waitFor("Listening · On This device");
  expect(botCalls.some(c => c.action === "fleet_bot_migrate" && c.req?.fromDeviceId === "ubuntu" && c.req?.toDeviceId === "mac")).toBe(true);

  // Force-unbind Feishu whose host OldBox is offline.
  await app.press("channel-force-unbind-feishu");
  await app.waitFor("connector-unbind-confirm");
  await app.press("connector-unbind-confirm");
  await app.waitFor("channel-toggle-feishu");
  expect(botCalls.some(c => c.action === "fleet_bot_force_unbind" && c.req?.botType === "feishu")).toBe(true);

  // The verbose/concise reply-mode toggle is no longer shown.
  expect(app.shows("connector-bot-verbose")).toBe(false);
});


test("settings opens on General, renders one page at a time, and finds a field by search", async () => {
  const backend = createWorkbenchBackend();
  const app = await open("../App.tsx", {
    ...DESKTOP,
    colorScheme: "dark",
    host: { handlers: backend.handlers },
  });

  await app.press("Settings");
  // General is the first page, as on the desktop; other pages are not mounted.
  // A Preferences page says it syncs with the account instead of listing features.
  await app.waitFor("settings-synced");
  await app.waitFor("Interface language");
  expect(app.texts()).not.toContain("Showing the dark scheme");
  expect(app.shows("mcp-add")).toBe(false);

  // Consumer settings never expose raw dotted config key paths in visible text.
  const generalTexts = app.texts().join("\n");
  expect(generalTexts).not.toContain("app.auto_update");
  expect(generalTexts).not.toContain("app.telemetry");

  // The settings list holds the Preferences, Account and Device scopes.
  await app.waitFor("nav-settings-page-models");
  await app.press("nav-settings-page-models");
  await app.waitFor("Model pools");
  await app.waitFor("Default models");
  expect(app.texts()).not.toContain("Interface language");

  await app.press("nav-settings-page-appearance");
  await app.waitFor("Showing the dark scheme");
  expect(app.texts()).not.toContain("Model pools");

  // Search matches a field label on another page and opens that page.
  const searchY = app.layout("settings-search")!.y;
  await app.scroll("id:settings-navigation-scroll", 350);
  expect(app.layout("settings-search")!.y).toBe(searchY);
  await app.type("settings-search", "terminal");
  await app.waitFor("settings-search-hit-field-terminal-scrollback");
  await app.keyboard.press("end");
  await app.keyboard.press("enter");
  await app.waitFor("Maximum lines preserved in terminal scroll history");
  expect(app.value("terminal-scrollback")).toBe("1000");
});

test("settings remembers each page's scroll position", async () => {
  const backend = createWorkbenchBackend();
  // Keep the default shortcut list tall enough to scroll after single-line rows are compacted.
  const app = await open("../App.tsx", { ...DESKTOP, height: 320, host: { handlers: backend.handlers } });
  const titleY = () => app.layout("id:settings-page-title")?.y ?? -10000;

  await app.press("Settings");
  await app.waitFor("Interface language");
  await app.press("nav-settings-page-shortcuts");
  await app.waitFor("Choose the keys for the app's own commands.");
  const top = titleY();
  await app.scroll("id:settings-page-scroll", 320);
  await app.waitUntil(() => titleY() < top - 50);
  const remembered = titleY();

  await app.press("nav-settings-page-general");
  await app.waitFor("Interface language");
  expect(Math.abs(titleY() - top)).toBeLessThan(3);
  await app.press("nav-settings-page-shortcuts");
  await app.waitUntil(() => Math.abs(titleY() - remembered) < 3);
});

test("settings form fields fill the row only when the content panel is narrow", async () => {
  const backend = createWorkbenchBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  const viewport = () => app.layout("id:settings-page-scroll")!;
  const field = () => app.layout("worktree-root")!;
  const row = () => app.layout("id:settings-row-worktree-root")!;

  await app.press("Settings");
  await app.press("nav-settings-page-workspace");
  await app.waitFor("worktree-root");
  const input = app.accessibility("id:worktree-root");
  expect(input?.label).toBe("Worktree folder");
  expect(input?.description).toBe("Directory where isolated Git worktrees are created");
  expect(viewport().width).toBeGreaterThan(520);
  expect(field().width).toBeGreaterThan(180);
  expect(field().width).toBeLessThanOrEqual(220);
  const desktopFieldY = field().y - row().y;

  await app.setViewport(740, 900);
  await app.waitUntil(() => viewport().width < 600);
  expect(viewport().width).toBeLessThanOrEqual(520);
  await app.waitUntil(() => field().width > 220);
  expect(app.shows("nav-settings-page-workspace")).toBe(true);
  expect(field().y - row().y).toBeGreaterThan(desktopFieldY + 16);

  await app.setViewport(DESKTOP.width, DESKTOP.height);
  await app.waitUntil(() => field().width <= 220);
  expect(Math.abs(field().y - row().y - desktopFieldY)).toBeLessThan(3);
});

test("a narrow settings scene lists the pages first, pushes one full width and goes back", async () => {
  const backend = createWorkbenchBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.waitFor("Interface language");
  // Wide: the page itself, no in-scene page list and no pages switcher.
  expect(app.shows("settings-compact-page-models")).toBe(false);
  expect(app.shows("settings-compact-pages")).toBe(false);

  await app.setViewport(560, 900);
  await app.waitFor("settings-compact-page-models");
  // The open page's description is not drawn while the list is shown.
  expect(app.texts()).not.toContain("Language, account, startup, updates and notifications.");

  // A page row pushes that page and uses the shell's top-bar back button (no duplicate in-page back button).
  await app.press("settings-compact-page-models");
  await app.waitFor("add-model");
  await app.waitFor("phone-back");
  expect(app.shows("settings-compact-pages")).toBe(false);
  expect(app.shows("settings-compact-back")).toBe(false);
  expect(app.shows("settings-compact-page-models")).toBe(false);

  // Shell back returns to the list; the page is no longer drawn.
  await app.press("phone-back");
  await app.waitFor("settings-compact-page-general");
  expect(app.shows("add-model")).toBe(false);

  // Widening again shows the selected page beside the navigation.
  await app.setViewport(1440, 900);
  await app.waitFor("add-model");
  expect(app.shows("settings-compact-pages")).toBe(false);
});

test("typed text that is not saved holds a page change until it is saved or discarded", async () => {
  const backend = createWorkbenchBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-workspace");
  await app.clear("worktree-branch-prefix");
  await app.type("worktree-branch-prefix", "team/");
  await app.waitFor("worktree-branch-prefix-save");

  // Finding a field on another page uses the same guard and keeps the search
  // available if the reader stays on the current draft.
  await app.type("settings-search", "font size inside code");
  await app.press("settings-search-hit-field-editor-font-size");
  await app.waitFor("Unsaved changes");
  await app.press("settings-unsaved-keep");
  expect(app.value("worktree-branch-prefix")).toBe("team/");
  expect(app.value("settings-search")).toBe("font size inside code");

  // Save writes the typed value, then the page changes.
  await app.press("settings-search-hit-field-editor-font-size");
  await app.press("settings-unsaved-save");
  await app.waitFor("Font size inside code and source views");
  expect(app.value("settings-search")).toBe("");
  const prefixWrite = (await backend.handlers["openbitfun.invoke"]({
    action: "get_config",
    request: { path: "app.worktrees.branchPrefix" },
  })) as { value?: unknown };
  expect(prefixWrite.value).toBe("team/");

  // Discard drops the typed value and changes the page without a write.
  await app.press("nav-settings-page-workspace");
  await app.clear("worktree-branch-prefix");
  await app.type("worktree-branch-prefix", "tmp/");
  await app.press("nav-settings-page-terminal");
  await app.waitFor("Unsaved changes");
  await app.press("settings-unsaved-discard");
  await app.waitFor("Maximum lines preserved in terminal scroll history");
  await app.press("nav-settings-page-workspace");
  expect(app.value("worktree-branch-prefix")).toBe("team/");

  // A typed number saves itself when the field loses focus, so leaving asks nothing.
  await app.press("nav-settings-page-editor");
  await app.clear("editor-tab-size");
  await app.type("editor-tab-size", "7");
  await app.keyboard.press("tab");
  await app.waitUntil(() =>
    backend.settingsWrites.some(write => write.path === "editor.tab_size" && write.value === 7),
  );
  await app.press("nav-settings-page-terminal");
  await app.waitFor("Maximum lines preserved in terminal scroll history");
  expect(app.shows("Unsaved changes")).toBe(false);
});

test("provider authentication errors guide users to the provider key", async () => {
  const backend = createWorkbenchBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  const commands: string[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action } = data as { action: string };
    commands.push(action);
    if (action === "test_ai_config_connection") {
      return { ok: true, value: { success: false, error_details: "HTTP 401 Unauthorized" }, transport: "dev" };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.press("provider-group-toggle-openai-api.openai.com");
  await app.press("model-actions-model-1");
  await app.press("model-test-model-1");
  await app.waitFor("The model provider rejected authentication. Check the API key configured for this provider.");
  expect(app.shows("models-tab-subscriptions")).toBe(false);
  expect(commands.some(command => command.includes("subscription"))).toBe(false);
});

test("add model dialog stays in place while typing, clearing and resolving the request URL", async () => {
  const backend = createWorkbenchBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let finishPreview: (() => void) | undefined;
  let markPreviewRequested!: () => void;
  const previewRequested = new Promise<void>(resolve => { markPreviewRequested = resolve; });
  const previousPreview = "text:Request URL: https://proxy.example/v1/chat/completions";
  const app = await open("../App.tsx", {
    ...DESKTOP,
    reducedMotion: true,
    host: {
      handlers: {
        ...backend.handlers,
        "openbitfun.invoke": (data: unknown) => {
          const call = data as { action: string; request?: { baseUrl?: string } };
          if (call.action === "resolve_ai_model_request_url" && call.request?.baseUrl === "https://proxy.example/v1x") {
            return new Promise(resolve => {
              finishPreview = () => resolve(invoke(data));
              markPreviewRequested();
            });
          }
          return invoke(data);
        },
      },
    },
  });

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.press("add-model");
  await app.waitFor("model-filter");

  const dialogLayout = () => [app.layout("modal-close"), app.layout("save-model")];
  const initial = dialogLayout();
  const apiKeyLayout = app.layout("model-api-key");
  expect(initial.every(Boolean) && Boolean(apiKeyLayout)).toBe(true);

  await app.paste("model-base-url", { text: "https://proxy.example/v1" });
  await app.waitFor(previousPreview);
  const withPreview = dialogLayout();
  const apiKeyWithPreview = app.layout("model-api-key");

  const typing = app.type("model-base-url", "x");
  await Promise.race([previewRequested, typing]);
  const pending = dialogLayout();
  const pendingApiKey = app.layout("model-api-key");
  const keptPreviousPreview = app.shows(previousPreview);
  finishPreview?.();
  await typing;
  await app.waitFor("text:Request URL: https://proxy.example/v1x/chat/completions");
  expect(keptPreviousPreview).toBe(true);
  expect(app.shows(previousPreview)).toBe(false);
  const resolved = dialogLayout();
  const apiKeyResolved = app.layout("model-api-key");

  await app.clear("model-base-url");
  expect(app.value("model-base-url")).toBe("");
  expect(app.shows("model-request-url-preview")).toBe(false);
  const cleared = dialogLayout();

  await app.type("model-filter", "zzzzzz");
  expect(app.shows("model-catalog-provider-anthropic")).toBe(false);
  const filtered = dialogLayout();
  await app.clear("model-filter");
  await app.waitFor("model-catalog-provider-anthropic");

  expect(finishPreview).toBeDefined();
  for (const snapshot of [apiKeyWithPreview, pendingApiKey, apiKeyResolved]) {
    expect(snapshot).toEqual(apiKeyLayout);
  }
  for (const snapshot of [withPreview, pending, resolved, cleared, filtered, dialogLayout()]) {
    expect(snapshot).toEqual(initial);
  }

  await app.setViewport(680, 500);
  const footer = app.layout("save-model")!;
  expect(footer.y + footer.height).toBeLessThanOrEqual(500);
  await app.scroll("model-base-url", 500);
  await app.press("model-more-options");
  await app.waitFor("model-custom-headers");
  expect(app.layout("save-model")).toEqual(footer);
});

test("settings scene resolves model URL preview, tests connections, discovers remote models, and caps batch max_tokens", async () => {
  const backend = createWorkbenchBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let finishTest!: () => void;
  let testStarted!: () => void;
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action: string }).action !== "test_ai_config_connection") return invoke(data);
    return new Promise(resolve => {
      finishTest = () => resolve(invoke(data));
      testStarted();
    });
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  async function checkTestButton(button: string) {
    const started = new Promise<void>(resolve => { testStarted = resolve; });
    const press = app.press(button);
    await Promise.race([started, press]);
    const labels = app.texts().filter(text => text === "Testing…");
    const busy = !app.enabled(button);
    finishTest();
    await press;
    expect(labels).toHaveLength(1);
    expect(busy).toBe(true);
  }

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("AI models");

  // Provider groups start collapsed; expand to reach a saved model's actions menu.
  await app.waitFor("provider-group-toggle-openai-api.openai.com");
  expect(app.shows("model-actions-model-1")).toBe(false);
  await app.press("provider-group-toggle-openai-api.openai.com");
  await app.waitFor("model-actions-model-1");

  // Test an existing saved model from its row menu; the row says it is testing meanwhile.
  await app.press("model-actions-model-1");
  {
    const started = new Promise<void>(resolve => { testStarted = resolve; });
    const press = app.press("model-test-model-1");
    await Promise.race([started, press]);
    await app.waitFor("Testing…");
    finishTest();
    await press;
  }
  await app.waitFor("Connected · 142 ms");
  expect(backend.connectionTestCalls).toHaveLength(1);

  // Open Add Model modal and inspect live request URL resolution across formats.
  await app.press("add-model");
  await app.waitFor("Add AI model");

  await app.type("model-base-url", "https://proxy.example/v1");
  await app.waitFor("text:Request URL: https://proxy.example/v1/chat/completions");

  await app.press("model-format-anthropic");
  await app.waitFor("text:Request URL: https://proxy.example/v1/messages");

  await app.press("model-format-responses");
  await app.waitFor("text:Request URL: https://proxy.example/v1/responses");

  await app.press("model-format-gemini");
  await app.waitFor("text:Request URL: https://proxy.example/v1/v1beta/models/{model}:streamGenerateContent?alt=sse");

  await app.press("model-format-openai");
  await app.type("model-api-key", "sk-demo-key");
  await app.type("model-model-name", "gpt-4.1");

  // Test transient draft connection inside modal.
  await checkTestButton("model-draft-test");
  await app.waitFor("Connected · 142 ms");
  expect(backend.connectionTestCalls).toHaveLength(2);

  // Detect models from remote /models endpoint into the list inside the form.
  await app.press("model-discovery-refresh");
  await app.waitFor("GPT-4.1");
  await app.waitFor("o3-mini");
  expect(app.shows("model-discovery-modal")).toBe(false);
  expect(backend.modelDiscoveryCalls).toHaveLength(1);
  expect(backend.modelDiscoveryCalls[0]).toMatchObject({
    provider: "openai",
    base_url: "https://proxy.example/v1",
    api_key: "sk-demo-key",
  });
  // The host derives the request URL from the base URL and format.
  expect(backend.modelDiscoveryCalls[0].request_url).toBeUndefined();

  // The typed model and a picked one are added together in one batch.
  await app.press("model-discovery-option-o3-mini");
  await app.waitFor("Add 2 models");
  await app.press("save-model");
  await app.waitFor("Added 2 models");

  // Both records use the form settings even when discovery advertised different limits.
  const upserts = backend.calls.filter(call => call.action === "ai_model_upsert");
  expect(upserts).toHaveLength(1);
  expect((upserts[0].request as { models: unknown[] }).models).toHaveLength(2);
  const savedBatch = (backend.settingsWrites.filter(write => write.path === "ai.models").at(-1)?.value ??
    []) as Array<Record<string, unknown>>;
  const gpt41 = savedBatch.find(entry => entry.model_name === "gpt-4.1");
  const o3Mini = savedBatch.find(entry => entry.model_name === "o3-mini");
  for (const model of [gpt41, o3Mini]) {
    expect(model).toMatchObject({ context_window: 300000, max_tokens: null, category: "multimodal" });
  }
});

test("settings switches OpenBitFun appearance presets via theme gallery", async () => {
  const backend = createWorkbenchBackend();
  const app = await open("../App.tsx", {
    ...DESKTOP,
    colorScheme: "dark",
    host: { handlers: backend.handlers },
  });

  await app.press("Settings");
  // Turn off Follow System to reveal the 3×3 theme gallery and pick Monochrome.
  await app.press("nav-settings-page-appearance");
  await app.waitFor("appearance-follow-system");
  await app.press("appearance-follow-system");
  await app.waitFor("appearance-swatch-openbitfun-monochrome");
  await app.press("appearance-swatch-openbitfun-monochrome");
  await app.waitFor("Showing the light scheme");

  // Switching preset back to Dark updates resolved scheme cleanly.
  await app.press("appearance-swatch-openbitfun-dark");
  await app.waitFor("Showing the dark scheme");
});

test("terminal scene keeps theme canvas background in light scheme and manages shell launch menu and profiles modal", async () => {
  const backend = createWorkbenchBackend();
  const app = await open("../App.tsx", {
    ...DESKTOP,
    colorScheme: "light",
    host: { handlers: backend.handlers },
  });

  await openToolScene(app, "terminal");
  await app.waitFor("workbench-switch-terminal");
  await app.waitFor("shell 1");
  expect(app.texts()).not.toContain("running");

  await app.press("New terminal with shell…");
  await app.press("New terminal");
  await app.waitFor("shell 2");
  await app.press("profiles-toggle");
  await app.waitFor("Terminal Profiles");
  await app.type("profile-name", " Watch");
  await app.type("profile-command", "pnpm test");
  await app.press("profile-save");
  await app.waitFor("Saved Terminal 1 Watch");
  await app.waitFor("Open Terminal 1 Watch");
  await app.waitFor("default shell · pnpm test");
});


test("terminal tab menus rename and clear the clicked shell without changing the active shell", async () => {
  const app = await open("./fixtures/terminalScene.tsx", { platform: "windows", width: 850, height: 650 });
  await app.waitFor("terminal-1 %");
  await app.press("New shell");
  await app.waitFor("terminal-2 %");
  expect(app.layout("terminal-rename-tab")).toBe(null);
  expect(app.layout("terminal-clear")).toBe(null);

  await app.rightClick("label:terminal-tab-shell 1");
  await app.press("terminal-rename-tab");
  await app.clear("terminal-rename-input");
  await app.type("terminal-rename-input", "Build log");
  await app.submit("terminal-rename-input");
  await app.waitFor("label:terminal-tab-Build log");
  await app.waitFor("terminal-2 %");

  await app.rightClick("label:terminal-tab-Build log");
  await app.press("terminal-clear");
  await app.waitFor("terminal-2 %");
  await app.press("label:terminal-tab-Build log");
  expect(app.layout("terminal-1 %")).toBe(null);
  expect(app.layout("terminal-2 %")).toBe(null);

  await app.setViewport(540, 650);
  await app.waitFor("terminal-compact-menu");
  await app.longPress("label:terminal-tab-shell 2");
  await app.press("terminal-clear");
  await app.press("label:terminal-tab-shell 2");
  expect(app.layout("terminal-2 %")).toBe(null);
});

test("two long terminal tabs fit beside the narrow and full toolbars", async () => {
  const titles = ["first", "second"].map(name => `wsp@desktop:/projects/worktrees/test-approval/${name}`);
  const backend = createWorkbenchBackend({
    terminalSessions: titles.map((name, index) => ({
      id: `terminal-${index}`,
      name,
      workspaceId: "workspace-1",
      status: "Running",
    })),
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openToolScene(app, "terminal");
  await app.waitFor(titles[1]);

  await app.host.send("openbitfun.event", {
    event: "terminal_event",
    payload: { type: "Exit", payload: { session_id: "terminal-0", exit_code: 7 } },
  });

  for (const [width, toolbarControl] of [[559, "terminal-compact-menu"], [820, "New terminal with shell…"]] as const) {
    await app.setViewport(width, DESKTOP.height);
    await app.waitFor(toolbarControl);
    await app.waitFor("exited (7)");
    expect(app.texts()).not.toContain("running");
    for (const [index, title] of titles.entries()) {
      const label = app.layout(`label:terminal-tab-${title}`);
      const close = app.layout(`label:× >> nth=${index}`);
      if (!label || !close) throw new Error(`Missing terminal tab at width ${width}`);
      expect(label.clipped).toBe(false);
      expect(close.clipped).toBe(false);
      expect(label.x + label.width).toBeLessThanOrEqual(close.x);
    }
  }

  const title = titles[0];
  await app.hover(`label:terminal-tab-${title}`);
  const tooltip = `text:${title} · exited (7)`;
  await app.waitFor(tooltip);
  const wrapped = app.layout(tooltip);
  const singleLine = app.layout(`text:${title}`);
  if (!wrapped || !singleLine) throw new Error("Missing terminal title or tooltip");
  expect(wrapped.height).toBeGreaterThan(singleLine.height);
  expect(wrapped.clipped).toBe(false);
});


test("terminal scene attaches the shells the host already runs for the workspace and closes a background shell in one click", async () => {
  const backend = createWorkbenchBackend({
    terminalSessions: [
      {
        id: "agent-term-1",
        name: "cargo test",
        workspaceId: "workspace-1",
        status: "Running",
        source: "agent",
        shellType: "Zsh",
        cwd: "/repo",
        cols: 120,
        rows: 32,
      },
      {
        id: "other-term-9",
        name: "elsewhere",
        workspaceId: "workspace-2",
        status: "Running",
        source: "manual",
        shellType: "Zsh",
        cwd: "/srv/app",
        cols: 120,
        rows: 32,
      },
    ],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "terminal");
  // The agent's shell for this workspace is attached instead of a new one being started;
  // the other workspace's shell stays out of this list.
  await app.waitFor("cargo test");
  await app.waitFor("Agent");
  expect(app.texts()).not.toContain("elsewhere");
  expect(app.texts()).not.toContain("shell 1");

  await app.rightClick("label:terminal-tab-cargo test");
  await app.press("terminal-clear");
  await app.press("New shell");
  await app.waitFor("shell 2");
  await app.press("× >> nth=0");
  await app.waitUntil(() => !app.texts().includes("cargo test"));
  expect(backend.calls.filter(call => call.action === "terminal_close").map(call => call.request))
    .toEqual([{ sessionId: "agent-term-1" }]);
  await app.waitFor("terminal-1 %");

  await app.press("×");
  await app.waitFor("No active shell");
});

test("terminal follows the saved default shell and changing renderer settings reuses the running shell", async () => {
  const backend = createWorkbenchBackend({
    configs: { terminal: { default_shell: "Bash", font_size: 14, cursor_style: "block", scrollback: 1000 } },
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openToolScene(app, "terminal");
  await app.waitFor("terminal-1 %");
  const creates = () => backend.calls.filter(call => call.action === "terminal_create");
  expect(creates()[0]?.request).toMatchObject({ shellId: "shell-bash", shellType: "Bash" });

  await app.press("Settings");
  await app.press("nav-settings-page-terminal");
  await app.press("terminal-default-shell");
  await app.press("label:terminal-default-shell-shell-zsh");
  await app.waitUntil(() => backend.settingsWrites.some(write => write.path === "terminal.default_shell" && write.value === "/bin/zsh"));
  await app.clear("terminal-scrollback");
  await app.type("terminal-scrollback", "100");
  await app.submit("terminal-scrollback");
  await app.waitUntil(() => backend.settingsWrites.some(write => write.path === "terminal.scrollback" && write.value === 100));
  await openToolScene(app, "terminal");
  await app.waitFor("terminal-1 %");
  expect(creates()).toHaveLength(1);

  await app.press("New shell");
  await app.waitUntil(() => creates().length === 2);
  expect(creates()[1]?.request).toMatchObject({ shellId: "shell-zsh", shellType: "Zsh" });
});

test("opening a terminal from a folder starts there and the next new shell uses the workspace", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openToolScene(app, "files");
  await app.rightClick("explorer-row-docs");
  await app.press("Open terminal here");
  const calls = () => backend.calls.filter(call => call.action === "terminal_create");
  await app.waitFor("terminal-1 %");
  expect(calls()[0]?.request).toMatchObject({ workspaceId: "workspace-1", workingDirectory: "/repo/docs" });
  await app.press("New shell");
  await app.waitUntil(() => calls().length === 2);
  expect(calls()[1]?.request).toMatchObject({ workspaceId: "workspace-1" });
  expect(Object.keys(calls()[1]!.request as object)).not.toContain("workingDirectory");
});

test("terminal defaults use the fleet workspace device and SSH uses the remote login shell", async () => {
  const backend = createBackend({ configs: { terminal: { default_shell: "/bin/bash", font_size: 18 } } });
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 1, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 },
      devices: [
        fleetDeviceRow("dev-a", "Entry", [{
          workspaceId: "ws-old", name: "Older workspace", rootPath: "D:/Work/project",
          sessions: [fleetSessionRow("dev-a", "ws-old", "s-old", "Older host session")],
        }], { isClientDevice: true }),
        fleetDeviceRow("dev-b", "Owner", [
          {
            workspaceId: "ws-local", name: "Fleet workspace", rootPath: "/repo", kind: "local",
            sessions: [fleetSessionRow("dev-b", "ws-local", "s-local", "Fleet session")],
          },
          {
            workspaceId: "ws-ssh", name: "SSH workspace", rootPath: "/srv/project", kind: "remote_ssh",
            sessions: [fleetSessionRow("dev-b", "ws-ssh", "s-ssh", "SSH session")],
          },
        ], { hostCapabilities: ["fleet_v1", "workspace_id_references_v1"] }),
      ],
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-s-local");
  await openToolScene(app, "terminal");
  const calls = () => host.fleetCalls.filter(call => call.command === "terminal_create");
  await app.waitUntil(() => calls().length === 1);
  expect(calls()[0]).toMatchObject({ target: "dev-b", args: { request: { workspaceId: "ws-local", shellId: "shell-bash" } } });
  expect(Object.keys(calls()[0]!.args.request as object)).not.toContain("workingDirectory");
  expect(host.fleetCalls.find(call => call.command === "get_config" &&
    (call.args.request as { path?: string })?.path === "terminal")?.target).toBe("dev-b");

  await app.press("id:sidebar-session-s-ssh");
  await openToolScene(app, "terminal");
  await app.waitUntil(() => calls().length === 2);
  expect(calls()[1]).toMatchObject({ target: "dev-b", args: { request: { workspaceId: "ws-ssh" } } });
  const request = calls()[1]!.args.request as { shellId?: string; shellType?: string };
  expect(request.shellId).toBeUndefined();
  expect(request.shellType).toBeUndefined();
  expect(Object.keys(request)).not.toContain("workingDirectory");

  await app.press("id:sidebar-session-s-old");
  await openToolScene(app, "terminal");
  await app.waitUntil(() => calls().length === 3);
  expect(calls()[2]).toMatchObject({ target: "dev-a", args: { request: {
    workspaceId: "ws-old", workingDirectory: "D:/Work/project",
  } } });
});


test("settings models page uses model, pool and network tabs and provider accordions", async () => {
  const models = [
    {
      id: "m-openai",
      name: "GPT-5",
      provider: "openai",
      model_name: "gpt-5",
      base_url: "https://api.openai.com/v1",
      api_key: "sk-1",
      enabled: true,
      category: "general_chat",
      capabilities: ["text_chat"],
    },
    {
      id: "m-anthropic",
      name: "Claude Sonnet",
      provider: "anthropic",
      model_name: "claude-sonnet-4",
      base_url: "https://api.anthropic.com",
      api_key: "sk-2",
      enabled: true,
      category: "general_chat",
      capabilities: ["text_chat"],
    },
    {
      id: "m-deepseek",
      name: "DeepSeek R1",
      provider: "openai",
      model_name: "deepseek-reasoner",
      base_url: "https://api.deepseek.com/v1",
      api_key: "sk-3",
      enabled: false,
      category: "general_chat",
      capabilities: ["text_chat"],
    },
    {
      id: "m-gemini",
      name: "Gemini Pro",
      provider: "gemini",
      model_name: "gemini-2.5-pro",
      base_url: "https://generativelanguage.googleapis.com/v1beta",
      api_key: "sk-4",
      enabled: true,
      category: "general_chat",
      capabilities: ["text_chat"],
    },
  ];
  const backend = createWorkbenchBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const handlers = {
    ...backend.handlers,
    "openbitfun.invoke": (data: unknown) => {
      const { action, request } = data as { action?: string; request?: Record<string, unknown> };
      if (action === "get_config" && request?.path === "ai.models") {
        return { ok: true, value: models, transport: "dev" };
      }
      if (action === "get_config" && request?.path === "ai.default_models") {
        return { ok: true, value: { primary: "m-openai" }, transport: "dev" };
      }
      return baseInvoke(data);
    },
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("models-tab-models");
  expect(app.shows("models-tab-subscriptions")).toBe(false);
  await app.waitFor("models-tab-pools");
  await app.waitFor("models-tab-network");

  // Default models hides secondary capability slots behind a disclosure row.
  await app.waitFor("default-model-primary");
  await app.waitFor("default-model-fast");
  expect(app.shows("default-model-economy")).toBe(false);
  await app.press("default-models-more-slots");
  await app.waitFor("default-model-economy");

  const openaiGroup = "provider-group-toggle-openai-api.openai.com";
  await app.waitFor(openaiGroup);
  for (const model of models) expect(app.shows(`model-enabled-${model.id}`)).toBe(false);

  await app.press(openaiGroup);
  await app.waitFor("model-enabled-m-openai");
  expect(app.shows("model-enabled-m-gemini")).toBe(false);
  await app.press(openaiGroup);
  await app.waitFor("model-enabled-m-openai", { state: "gone" });

  // Searching auto-expands matching provider groups.
  await app.type("models-filter-search", "Gemini");
  await app.waitFor("model-enabled-m-gemini");
  expect(app.shows("model-enabled-m-openai")).toBe(false);
  await app.clear("models-filter-search");
  await app.waitFor("model-enabled-m-gemini", { state: "gone" });

  // Filtering may be narrowed manually without replacing the unfiltered expansion state.
  await app.press(openaiGroup);
  await app.waitFor("model-enabled-m-openai");
  await app.type("models-filter-search", "GPT");
  await app.press(openaiGroup);
  await app.waitFor("model-enabled-m-openai", { state: "gone" });
  await app.type("models-filter-search", "-5");
  await app.waitFor("model-enabled-m-openai");
  await app.press(openaiGroup);
  await app.waitFor("model-enabled-m-openai", { state: "gone" });
  await app.clear("models-filter-search");
  await app.waitFor("model-enabled-m-openai");

  // Per-provider quick-add pre-fills format and baseUrl for that group.
  await app.press("provider-add-model-anthropic-api.anthropic.com");
  await app.waitFor("model-editor-modal");
  expect(app.value("model-base-url")).toBe("https://api.anthropic.com");
  await app.press("model-editor-cancel");

});
