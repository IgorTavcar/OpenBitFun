import { localizeHostError, tr } from "../src/i18n";
import { expect, open, test } from "nsh/test";
import { createBackend } from "./support";
import catalog from "../../shared/ai-provider-catalog/providers.json";

test("authentication and access errors identify the service that rejected the request", () => {
  for (const [scope, key] of [
    ["account", "error.authRequired"], ["model", "settings.models.providerAuthFailed"],
    ["mcp", "settings.mcp.remoteAuthRequired"], ["ssh", "error.sshAuth"], ["service", "error.serviceAuth"],
  ] as const) {
    expect(localizeHostError("HTTP/1.1 401 Unauthorized", scope)).toBe(tr(key));
    expect(localizeHostError("HTTP 407 Proxy Authentication Required", scope)).toBe(tr("error.proxyAuth"));
  }
  expect(localizeHostError("HTTP 403 Forbidden", "model")).toBe(tr("review.recovery.permission"));
  expect(localizeHostError("HTTP 429", "model")).toBe(tr("error.rateLimited"));
  expect(localizeHostError("could not read /models/401.json", "model")).toBe("could not read /models/401.json");
  expect(localizeHostError("Permission denied (publickey)", "ssh")).toBe(tr("error.sshAuth"));
});

test("disabling one model names it and retires only its pending connection test", async () => {
  const backend = createBackend({ configs: { app: { language: "zh-CN" } } });
  const invoke = backend.handlers["openbitfun.invoke"];
  const model = { id: "a", name: "Lab", provider: "openai", model_name: "model-alpha", base_url: "https://lab.example/v1",
    api_key: "fixture-key", enabled: true, category: "general_chat", capabilities: ["text_chat"] };
  let models = [model, { ...model, id: "b", model_name: "model-beta" }];
  const view = () => ({ models, providers: [{ sourceId: "a", name: "Lab", modelIds: ["a", "b"],
    enabledCount: models.filter(m => m.enabled).length }] });
  let finishTest!: () => void;
  let markTesting!: () => void;
  const testing = new Promise<void>(resolve => { markTesting = resolve; });
  let tests = 0;
  const handlers = { ...backend.handlers, "openbitfun.invoke": (data: unknown) => {
    const { action, request } = data as { action: string; request: { models: { id: string; enabled: boolean }[] } };
    if (action === "get_ai_model_settings") return { ok: true, value: view(), transport: "dev" };
    if (action === "ai_model_upsert") {
      const [patch] = request.models;
      models = models.map(m => m.id === patch.id ? { ...m, enabled: patch.enabled } : m);
      return { ok: true, value: view(), transport: "dev" };
    }
    if (action === "test_ai_config_connection") {
      const reply = { ok: true, value: { success: true, response_time_ms: ++tests }, transport: "dev" };
      if (tests === 2) return new Promise(resolve => { finishTest = () => resolve(reply); markTesting(); });
      return reply;
    }
    return invoke(data);
  } };
  const app = await open("../App.tsx", { width: 1440, height: 1000, platform: "macos",
    storage: { "openbitfun.nsh.locale.v1": "zh-CN" }, host: { handlers } });
  await app.press("设置");
  await app.press("nav-settings-page-models");
  await app.press("provider-group-toggle-a");
  await app.press("model-actions-b");
  await app.press("model-test-b");
  await app.waitFor("已连接 · 1 毫秒");
  await app.press("model-actions-a");
  const pending = app.press("model-test-a");
  await Promise.race([testing, pending]);
  await app.waitFor("测试中…");
  const toggle = app.press("model-enabled-a");
  try {
    await app.waitFor("已禁用模型 model-alpha");
    expect(app.shows("测试中…")).toBe(false);
  } finally {
    // A slow or older host can still answer after the disabled row has rendered.
    finishTest();
    await Promise.all([pending, toggle]);
  }
  expect(app.shows("已连接 · 2 毫秒")).toBe(false);
  expect(app.shows("已连接 · 1 毫秒")).toBe(true);
  await app.press("model-actions-a");
  await app.waitFor("model-test-a");
  expect(app.enabled("model-test-a")).toBe(false);
  await app.press("model-actions-a");
  await app.press("model-enabled-a");
  await app.waitFor("已启用模型 model-alpha");
  expect(app.shows("已连接 · 2 毫秒")).toBe(false);
  await app.press("model-actions-a");
  await app.press("model-test-a");
  await app.waitFor("已连接 · 3 毫秒");
});

test("provider settings, scoped add and model edit expose only the fields each owns", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  const model = { id: "alpha", name: "csi", provider: "openai", model_name: "model-alpha", base_url: "https://gateway.example/v1",
    api_key: "fixture-key", enabled: true, context_window: 128000, max_tokens: 4096, category: "general_chat", capabilities: ["text_chat"],
    custom_request_body: '{"temperature":0.2}', custom_request_body_mode: "trim" };
  let models = [model, { ...model, id: "hidden", model_name: "model-hidden", enabled: false }];
  const requests: Record<string, unknown>[] = [];
  const view = () => ({ models, supportsCustomRequestBody: true,
    providers: [{ sourceId: "alpha", name: models[0].name, modelIds: models.map(m => m.id), enabledCount: 1 }] });
  const handlers = { ...backend.handlers, "openbitfun.invoke": (data: unknown) => {
    const { action, request } = data as { action: string; request: Record<string, unknown> };
    if (action === "get_ai_model_settings") return { ok: true, value: view(), transport: "dev" };
    if (action === "list_ai_models_by_config") return { ok: true, value: [
      { id: "model-alpha" },
      { id: "model-beta", context_window: 128000, max_tokens: 64000 },
    ], transport: "dev" };
    if (action === "update_ai_model_provider") {
      requests.push(request);
      if (request.kind === "update") {
        const connection = request.connection as { name: string };
        models = models.map(m => ({ ...m, name: connection.name }));
      } else if (request.kind === "addModels") {
        const [item] = request.models as { modelName: string }[];
        models.push({ ...models[0], id: "added", model_name: item.modelName });
      }
      return { ok: true, value: view(), transport: "dev" };
    }
    return base(data);
  } };
  const app = await open("../App.tsx", { width: 1440, height: 1000, platform: "macos", host: { handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("text:Add provider");
  await app.waitFor("text:csi");
  await app.press("add-model");
  await app.waitFor("model-name");
  expect(app.shows("model-base-url")).toBe(true);
  expect(app.shows("model-api-key")).toBe(true);
  expect(app.shows("model-model-name")).toBe(false);
  await app.type("model-name", "My lab");
  await app.type("model-base-url", "https://lab.example/v1");
  await app.press("save-model");
  await app.waitFor("model-model-name");
  expect(app.shows("model-api-key")).toBe(false);
  await app.press("model-provider-back");
  expect(app.value("model-name")).toBe("My lab");
  await app.press("save-model");
  expect(app.shows("text:Model IDs typed by hand")).toBe(true);
  await app.press("model-editor-cancel");

  await app.press("provider-settings-alpha");
  expect(app.value("model-name")).toBe("csi");
  expect(app.shows("model-model-name")).toBe(false);
  await app.press("model-more-options");
  expect(app.value("model-custom-request-body")).toBe('{"temperature":0.2}');
  expect(app.shows("model-body-trim")).toBe(true);
  await app.clear("model-custom-request-body");
  expect(app.shows("model-body-trim")).toBe(false);
  await app.clear("model-name");
  await app.type("model-name", "Team gateway");
  await app.press("save-model");
  await app.waitFor("text:Team gateway");
  expect(requests[0]).toEqual({ kind: "update", sourceId: "alpha",
    connection: { name: "Team gateway", customRequestBody: null } });

  // The endpoint's models are listed in the editor itself, with no second dialog to open.
  await app.press("provider-add-model-alpha");
  await app.waitFor("model-discovery-option-model-beta");
  expect(app.shows("model-api-key")).toBe(false);
  expect(app.shows("model-base-url")).toBe(false);
  expect(app.shows("model-filter")).toBe(false);
  expect(app.enabled("save-model")).toBe(false);
  await app.type("model-discovery-search", "alpha");
  await app.submit("model-discovery-search");
  expect(app.enabled("save-model")).toBe(false);
  await app.clear("model-discovery-search");
  await app.type("model-discovery-search", "beta");
  await app.submit("model-discovery-search");
  expect(app.enabled("save-model")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("model-discovery-option-model-alpha");
  expect(app.value("model-discovery-search")).toBe("");
  expect(app.enabled("save-model")).toBe(true);
  await app.press("model-discovery-option-model-beta");
  expect(app.enabled("save-model")).toBe(false);
  await app.press("model-discovery-option-model-beta");
  await app.press("save-model");
  await app.waitFor("model-editor-modal", { state: "gone" });
  expect(requests[1]).toEqual({ kind: "addModels", sourceId: "alpha", models: [
    { modelName: "model-beta", category: "multimodal", contextWindow: 300000, maxTokens: null },
  ] });

  // One short provider needs no search row: its models are listed as they are.
  expect(app.shows("models-filter-search")).toBe(false);
  await app.waitFor("model-actions-added");
  await app.press("model-actions-alpha");
  expect(app.shows("model-limits-alpha")).toBe(false);
  await app.press("model-edit-alpha");
  await app.waitFor("text:Edit model-alpha");
  expect(app.shows("model-name")).toBe(false);
  // Limits are what a model edit is for: they show without unfolding.
  expect(app.value("model-context-window")).toBe("128000");
  expect(app.value("model-max-output")).toBe("4096");
  expect(app.shows("model-api-key")).toBe(false);
  expect(app.shows("model-skip-ssl")).toBe(false);
  expect(app.shows("model-custom-request-body")).toBe(false);
});

test("a new provider keeps its connection across steps and saves discovered models together", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  const writes: Record<string, unknown>[] = [];
  let testedConfig: unknown;
  let rejectFirstSave = true;
  const handlers = { ...backend.handlers, "openbitfun.invoke": (data: unknown) => {
    const { action, request } = data as { action: string; request: Record<string, unknown> };
    if (action === "get_ai_model_settings") return { ok: true, value: { models: [], providers: [], supportsCustomRequestBody: true }, transport: "dev" };
    if (action === "test_ai_config_connection") {
      testedConfig = request.config;
      return { ok: true, value: { success: true }, transport: "dev" };
    }
    if (action === "list_ai_models_by_config") {
      return { ok: true, value: [{ id: "alpha", max_tokens: 64000 }, { id: "beta", context_window: 128000 }], transport: "dev" };
    }
    if (action === "update_ai_model_provider") {
      writes.push(request);
      if (rejectFirstSave) {
        rejectFirstSave = false;
        return { ok: false, error: "Connection is temporarily offline", transport: "dev" };
      }
      const models = ["alpha", "beta"].map(id => ({ id, model_name: id, name: "Lab", provider: "openai", base_url: "https://lab.example/v1", enabled: true }));
      return { ok: true, transport: "dev", value: { models, ids: ["alpha", "beta"],
        providers: [{ sourceId: "alpha", name: "Lab", modelIds: ["alpha", "beta"], enabledCount: 2 }] } };
    }
    return base(data);
  } };
  const app = await open("../App.tsx", { width: 1440, height: 1000, platform: "macos", host: { handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.press("add-model");
  await app.type("model-name", "Lab");
  await app.type("model-base-url", "https://lab.example/v1");
  await app.type("model-api-key", "fixture-only");
  await app.press("model-more-options");
  await app.waitFor("model-custom-headers");
  const firstAdvancedField = app.layout("model-custom-headers")!;
  expect(firstAdvancedField.y + firstAdvancedField.height).toBeLessThanOrEqual(app.layout("save-model")!.y);
  await app.type("model-custom-request-body", '{"temperature":0.2}');
  await app.press("model-more-options");
  await app.waitFor("model-custom-headers", { state: "gone" });
  await app.press("model-more-options");
  await app.waitFor("model-custom-headers");
  expect(app.value("model-custom-request-body")).toBe('{"temperature":0.2}');
  await app.press("model-body-trim");
  await app.press("save-model");
  expect(writes).toHaveLength(0);
  await app.press("model-more-options");
  expect(app.value("model-context-window")).toBe("300000");
  expect(app.value("model-max-output")).toBe("");
  await app.clear("model-context-window");
  await app.type("model-context-window", "200000");
  await app.type("model-max-output", "8192");
  await app.press("model-category-general_chat");
  await app.waitFor("model-discovery-option-alpha");
  await app.press("model-discovery-option-alpha");
  await app.press("model-discovery-option-beta");
  await app.press("model-draft-test");
  expect(testedConfig).toMatchObject({ custom_request_body: '{"temperature":0.2}', custom_request_body_mode: "trim" });
  await app.press("save-model");
  await app.waitFor("text:Connection is temporarily offline");
  await app.press("save-model");
  await app.waitFor("model-editor-modal", { state: "gone" });
  await app.waitFor("model-actions-beta");
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[1]).toMatchObject({
    kind: "create",
    connection: { name: "Lab", baseUrl: "https://lab.example/v1", apiKey: "fixture-only",
      customRequestBody: '{"temperature":0.2}', customRequestBodyMode: "trim" },
    models: ["alpha", "beta"].map(modelName => ({ modelName, category: "general_chat", contextWindow: 200000, maxTokens: 8192 })),
  });
});

test("provider presets expand, collapse and search the full catalog", async () => {
  const backend = createBackend({ modelCatalog: { provider_catalog: catalog } });
  const app = await open("../App.tsx", { width: 1024, height: 860, platform: "macos", host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.press("add-model");
  await app.waitFor("model-catalog-toggle");
  expect(app.shows("model-catalog-provider-custom")).toBe(true);
  expect(app.shows("model-catalog-provider-volcengine")).toBe(true);
  expect(app.shows("model-catalog-provider-openai")).toBe(false);
  await app.press("model-catalog-toggle");
  for (const provider of catalog.providers) expect(app.shows(`model-catalog-provider-${provider.id}`)).toBe(true);
  await app.press("model-catalog-provider-anthropic");
  const endpoint = app.value("model-base-url");
  expect(endpoint).not.toBe("");
  await app.press("model-catalog-toggle");
  expect(app.shows("model-catalog-provider-openai")).toBe(false);
  expect(app.shows("model-catalog-provider-anthropic")).toBe(true);
  expect(app.value("model-base-url")).toBe(endpoint);
  // Switching back to Custom clears the preset endpoint so the user can enter their own URL.
  await app.press("model-catalog-provider-custom");
  expect(app.value("model-base-url")).toBe("");
  await app.type("model-base-url", "https://custom.example/v1");
  expect(app.value("model-base-url")).toBe("https://custom.example/v1");
  await app.type("model-filter", "o");
  for (const provider of catalog.providers.filter(p => /o/i.test(p.name) || /o/i.test(p.id))) {
    expect(app.shows(`model-catalog-provider-${provider.id}`)).toBe(true);
  }
  expect(app.shows("model-catalog-toggle")).toBe(false);
  // Enter only applies an unambiguous preset. Escape clears the filter before closing the editor.
  await app.submit("model-filter");
  expect(app.value("model-base-url")).toBe("https://custom.example/v1");
  await app.clear("model-filter");
  await app.type("model-filter", "anthropic");
  await app.submit("model-filter");
  expect(app.value("model-base-url")).toBe(endpoint);
  await app.keyboard.press("escape");
  await app.waitFor("model-catalog-toggle");
  expect(app.value("model-filter")).toBe("");
  expect(app.value("model-base-url")).toBe(endpoint);
  await app.press("model-catalog-toggle");
  await app.press("model-editor-cancel");
  await app.press("add-model");
  expect(app.shows("model-catalog-provider-anthropic")).toBe(false);
});

test("adding offers the provider's catalog when the endpoint lists nothing, and a provider deletes as a whole", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  const model = { id: "one", name: "Claude", provider: "anthropic", model_name: "claude-old", base_url: "https://api.anthropic.com/v1",
    api_key: "fixture-key", enabled: true, category: "general_chat", capabilities: ["text_chat"] };
  let models = [model, { ...model, id: "two", model_name: "claude-opus" }];
  const writes: Record<string, unknown>[] = [];
  const deletes: string[] = [];
  const view = () => ({ models, providers: models.length
    ? [{ sourceId: models[0].id, name: "Claude", modelIds: models.map(m => m.id), enabledCount: models.length }] : [] });
  const handlers = { ...backend.handlers, "openbitfun.invoke": (data: unknown) => {
    const { action, request } = data as { action: string; request: Record<string, unknown> };
    if (action === "get_ai_model_settings") return { ok: true, value: view(), transport: "dev" };
    if (action === "list_ai_models_by_config") return { ok: false, error: "404 Not Found", transport: "dev" };
    if (action === "update_ai_model_provider") {
      writes.push(request);
      return { ok: true, value: { ...view(), ids: [] }, transport: "dev" };
    }
    if (action === "ai_model_delete") {
      deletes.push(String(request.id));
      models = models.filter(m => m.id !== request.id);
      return { ok: true, value: { ...view(), defaultModels: {} }, transport: "dev" };
    }
    return base(data);
  } };
  const app = await open("../App.tsx", { width: 1440, height: 1000, platform: "macos", host: { handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("provider-group-toggle-one");
  expect(app.shows("model-actions-two")).toBe(false);
  await app.press("provider-group-toggle-one");
  await app.waitFor("model-actions-two");

  await app.press("provider-add-model-one");
  await app.waitFor("model-discovery-option-claude-sonnet-4");
  expect(app.shows("text:The provider could not find this endpoint or model. Check the request URL and model ID.")).toBe(true);
  await app.press("model-discovery-option-claude-sonnet-4");
  await app.type("model-model-name", "claude-custom");
  await app.press("save-model");
  await app.waitFor("model-editor-modal", { state: "gone" });
  expect(writes[0]).toEqual({ kind: "addModels", sourceId: "one", models: [
    { modelName: "claude-sonnet-4", category: "multimodal", contextWindow: 300000, maxTokens: null },
    { modelName: "claude-custom", category: "multimodal", contextWindow: 300000, maxTokens: null },
  ] });

  await app.press("provider-settings-one");
  await app.press("model-provider-delete");
  expect(deletes).toEqual([]);
  await app.waitFor("text:Delete all 2");
  await app.press("model-provider-delete");
  await app.waitFor("model-editor-modal", { state: "gone" });
  expect(deletes).toEqual(["one", "two"]);
  expect(app.shows("model-actions-two")).toBe(false);
});
