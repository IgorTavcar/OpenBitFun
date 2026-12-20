// The model editor's request-URL preview (asked of the host), remote `/models`
// discovery, transient config connection testing, and model selection. The host derives request URLs and clamps output limits;
// nothing here keeps a copy of those rules.

import { signal } from "nsh";
import { invokeCommand } from "./bridge";
import { formatCount } from "./format";
import { modelErrorReasons } from "./reviewRecovery";
import { localizeHostError, tr, type MessageKey } from "./i18n";
import {
  modelCatalog,
  modelCatalogProvider,
  saveModelDraft,
  storedModels,
  parseDraftModelOptions,
  parseHeaderLines,
  saveProviderModels,
  modelEditorError,
  modelDraft,
  modelFormOpen,
  modelSettingsNotice,
  modelTestOutcomes,
  upsertModels,
  type ConnectionTestOutcome,
  type ModelCatalogModel,
  type ModelCatalogProvider,
  type ModelDraft,
  modelUnavailableReason,
  type StoredModel,
} from "./modelSettingsStore";
import { isMissingCommand } from "./settingsMutations";
import { deviceContext, runStep } from "./state";

export interface RemoteModelRouting {
  format: string;
  base_url: string;
  request_url: string;
}

export interface RemoteModelOption {
  id: string;
  display_name?: string;
  name?: string;
  owned_by?: string;
  context_window?: number;
  max_tokens?: number;
  routing?: RemoteModelRouting;
}

export interface MergedDiscoveredModel {
  id: string;
  label: string;
  description?: string;
  source: "remote" | "catalog";
}

export interface ConnectionTestResult {
  success: boolean;
  response_time_ms?: number;
  responseTimeMs?: number;
  model_response?: string;
  message?: string;
  message_code?: string;
  error_category?: string;
  http_status?: number;
  error_details?: string;
  errorDetails?: string;
}

/**
 * Previews answered by the host's `resolve_ai_model_request_url`, by input. The
 * rule that turns a base URL and format into a request URL lives with the host
 * that stores it; this cache keeps the editor from asking twice for one input.
 */
const requestUrlPreviews = signal<Record<string, string>>({});
const pendingPreviews = new Set<string>();
const PREVIEW_CACHE_LIMIT = 64;

function rememberPreview(key: string, value: string): void {
  pendingPreviews.delete(key);
  requestUrlPreviews.update(current => {
    const keys = Object.keys(current);
    const next = keys.length >= PREVIEW_CACHE_LIMIT ? {} : { ...current };
    next[key] = value;
    return next;
  });
}

/**
 * Returns the cached preview or undefined while the host resolves this input.
 * An empty string is a settled result with no preview to show.
 */
export function previewRequestUrl(baseUrl: string, provider: string, modelName?: string): string | undefined {
  const base = baseUrl.trim();
  if (!base) return "";
  const key = JSON.stringify([base, provider.trim(), (modelName ?? "").trim()]);
  const known = requestUrlPreviews()[key];
  if (known !== undefined) return known;
  if (!pendingPreviews.has(key)) {
    pendingPreviews.add(key);
    void invokeCommand<{ previewUrl?: string }>("resolve_ai_model_request_url", {
      baseUrl: base,
      provider,
      modelName: modelName ?? "",
    })
      .then(answer => rememberPreview(key, typeof answer?.previewUrl === "string" ? answer.previewUrl : ""))
      .catch(error =>
        rememberPreview(
          key,
          isMissingCommand(error, "resolve_ai_model_request_url") ? tr("settings.models.previewUnavailable") : "",
        ),
      );
  }
  return undefined;
}

interface DiscoveryOperation {
  signature: string;
}

/** Discards stale discovery replies after base URL, format, or key changes. */
export class ModelDiscoveryCoordinator {
  private active: DiscoveryOperation | null = null;
  private completed: string | null = null;

  begin(signature: string, force = false): DiscoveryOperation | null {
    if (this.active?.signature === signature || (!force && this.completed === signature)) {
      return null;
    }
    const operation = { signature };
    this.active = operation;
    return operation;
  }

  isCurrent(operation: DiscoveryOperation): boolean {
    return this.active === operation;
  }

  complete(operation: DiscoveryOperation, succeeded: boolean): boolean {
    if (!this.isCurrent(operation)) return false;
    this.completed = succeeded ? operation.signature : null;
    this.active = null;
    return true;
  }

  reset(): void {
    this.active = null;
    this.completed = null;
  }
}

const discoveryCoordinator = new ModelDiscoveryCoordinator();

export const remoteDiscoveredModels = signal<RemoteModelOption[]>([]);
export const remoteDiscoveryLoading = signal(false);
export const remoteDiscoveryError = signal<string | null>(null);
export const remoteDiscoveryFetched = signal(false);
export const discoverySearchQuery = signal("");
export const selectedDiscoveredIds = signal<string[]>([]);

export const draftTestOutcome = signal<ConnectionTestOutcome>({ status: "idle" });

export function resetRemoteDiscovery(): void {
  discoveryCoordinator.reset();
  remoteDiscoveredModels.set([]);
  remoteDiscoveryLoading.set(false);
  remoteDiscoveryError.set(null);
  remoteDiscoveryFetched.set(false);
  draftTestOutcome.set({ status: "idle" });
  selectedDiscoveredIds.set([]);
  discoverySearchQuery.set("");
}

export function buildTransientModelConfig(
  draft: ModelDraft,
  modelNameOverride?: string,
): StoredModel | null {
  if (draft.action && draft.device !== deviceContext()) return null;
  const source = draft.sourceId ? storedModels().find(model => model.id === draft.sourceId) : undefined;
  if ((draft.sourceId && !source) || modelUnavailableReason(source)) return null;
  const provider = draft.provider.trim() || "openai";
  const baseUrl = draft.baseUrl.trim();
  if (!baseUrl) return null;
  const modelName = (modelNameOverride ?? draft.modelName).trim() || "probe";
  const name = draft.name.trim() || modelName;
  const parsedContext = Number(draft.contextWindow.trim());
  const parsedMaxTokens = Number(draft.maxTokens.trim());
  const headers = parseHeaderLines(draft.customHeaders);
  if (typeof headers === "string") return null;
  // A saved provider can override the derived URL. A new connection uses the host default.
  return {
    ...(draft.action === "editModel" ? source : {}),
    metadata: source?.metadata,
    custom_request_body: source?.custom_request_body,
    custom_request_body_mode: source?.custom_request_body_mode,
    responses_defaults: source?.responses_defaults,
    request_url: source?.request_url,
    custom_headers: headers,
    custom_headers_mode: draft.customHeadersMode,
    skip_ssl_verify: draft.skipSslVerify,
    id: `draft_${Date.now().toString(36)}`,
    name,
    provider,
    model_name: modelName,
    base_url: baseUrl,
    api_key: draft.apiKey.trim(),
    context_window: Number.isFinite(parsedContext) && parsedContext > 0 ? Math.trunc(parsedContext) : null,
    max_tokens: Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0 ? Math.trunc(parsedMaxTokens) : null,
    enabled: true,
    category: "general_chat",
    capabilities: ["text_chat"],
    recommended_for: [],
    auth: source?.auth ?? { type: "api_key" },
  };
}

function discoverySignature(config: StoredModel): string {
  return JSON.stringify({
    provider: config.provider,
    base_url: config.base_url,
    api_key: config.api_key,
  });
}

function draftProblem(draft: ModelDraft): string {
  if (!draft.baseUrl.trim()) return tr("settings.models.baseRequired");
  const headers = parseHeaderLines(draft.customHeaders);
  if (typeof headers === "string") return headers;
  const source = storedModels().find(model => model.id === draft.sourceId);
  return modelUnavailableReason(source) || tr("settings.models.configChanged");
}

export async function detectModelsForConfig(
  draft: ModelDraft,
  force = false,
): Promise<void> {
  const transient = buildTransientModelConfig(draft);
  if (!transient) {
    discoveryCoordinator.reset();
    remoteDiscoveryLoading.set(false);
    remoteDiscoveredModels.set([]);
    remoteDiscoveryError.set(draftProblem(draft));
    remoteDiscoveryFetched.set(true);
    return;
  }
  const operation = discoveryCoordinator.begin(discoverySignature(transient), force);
  if (!operation) return;

  remoteDiscoveryLoading.set(true);
  remoteDiscoveryError.set(null);
  remoteDiscoveryFetched.set(true);
  let succeeded = false;

  try {
    const raw = await invokeCommand<RemoteModelOption[]>("list_ai_models_by_config", {
      config: transient,
    });
    if (!discoveryCoordinator.isCurrent(operation)) return;
    if (!Array.isArray(raw)) throw new Error(tr("settings.models.discoveryInvalid"));
    const list = raw;
    const seen = new Set<string>();
    const deduped: RemoteModelOption[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim()) {
        continue;
      }
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      deduped.push(item);
    }
    if (list.length && !deduped.length) throw new Error(tr("settings.models.discoveryInvalid"));
    remoteDiscoveredModels.set(deduped);
    if (deduped.length === 0) {
      remoteDiscoveryError.set(tr("settings.models.discoveryEmpty"));
    } else {
      succeeded = true;
    }
  } catch (error) {
    if (!discoveryCoordinator.isCurrent(operation)) return;
    remoteDiscoveredModels.set([]);
    remoteDiscoveryError.set(
      localizeHostError(error, "model") || tr("settings.models.discoveryFailed"),
    );
  } finally {
    if (discoveryCoordinator.complete(operation, succeeded)) {
      remoteDiscoveryLoading.set(false);
    }
  }
}

/** Only show a positive advertised output limit in the discovery list. */
function advertisedMaxTokens(rawOutput?: number): number | undefined {
  return rawOutput && rawOutput > 0 ? rawOutput : undefined;
}

/** Keep the first match in provider order, preferring the endpoint or format of this draft. */
function discoveredMetadata(draft: ModelDraft, remotes: RemoteModelOption[]): Map<string, ModelCatalogModel> {
  const matches = new Map<string, ModelCatalogModel>();
  if (!remotes.length) return matches;
  const wanted = new Set(remotes.map(item => item.id.trim().toLowerCase()));
  const base = draft.baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  const format = draft.provider.toLowerCase();
  const preferred: ModelCatalogProvider[] = [];
  const others: ModelCatalogProvider[] = [];
  for (const provider of modelCatalog()) {
    const matchesEndpoint = provider.endpoints.some(ep =>
      (base && ep.baseUrl.replace(/\/+$/, "").toLowerCase() === base) || ep.format.toLowerCase() === format,
    );
    if (matchesEndpoint) preferred.push(provider);
    else others.push(provider);
  }

  // Walk the catalog at most once for the whole response. Only retain requested IDs.
  for (const provider of [...preferred, ...others]) {
    for (const model of provider.models) {
      const key = model.id.trim().toLowerCase();
      if (!wanted.delete(key)) continue;
      matches.set(key, model);
      if (!wanted.size) return matches;
    }
  }
  return matches;
}

/** Merge remote `/models` discoveries with local models.dev catalog metadata. */
export function mergedDiscoveredOptions(draft: ModelDraft): MergedDiscoveredModel[] {
  const result: MergedDiscoveredModel[] = [];
  const seen = new Set<string>();
  const remotes = remoteDiscoveredModels();
  const metadata = discoveredMetadata(draft, remotes);

  for (const remote of remotes) {
    const key = remote.id.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const catalogMeta = metadata.get(key);
    const ctx = remote.context_window ?? catalogMeta?.context;
    const out = advertisedMaxTokens(remote.max_tokens ?? catalogMeta?.output);
    const label = remote.display_name || remote.name || catalogMeta?.label || remote.id;
    const parts: string[] = [];
    if (remote.owned_by) parts.push(remote.owned_by);
    if (ctx) parts.push(`${Math.round(ctx / 1000)}K ctx`);
    if (out) parts.push(`${Math.round(out / 1000)}K out`);
    result.push({
      id: remote.id,
      label,
      description: parts.length > 0 ? parts.join(" · ") : remote.id,
      source: "remote",
    });
  }

  // The provider's catalog entries follow, so an endpoint without `/models` still offers its models.
  for (const provider of catalogProvidersFor(draft)) {
    for (const model of provider.models) {
      const key = model.id.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const out = advertisedMaxTokens(model.output);
      const parts: string[] = [];
      if (model.context) parts.push(`${Math.round(model.context / 1000)}K ctx`);
      if (out) parts.push(`${Math.round(out / 1000)}K out`);
      result.push({
        id: model.id,
        label: model.label || model.id,
        description: parts.length > 0 ? parts.join(" · ") : model.id,
        source: "catalog",
      });
    }
  }

  return result;
}

function endpointKey(url: string): string {
  return url.trim().replace(/#$/, "").replace(/\/+$/, "").replace(/^https?:\/\//i, "").toLowerCase();
}

/** The catalog provider the form chose, or the ones whose endpoint is the form's base URL. */
function catalogProvidersFor(draft: ModelDraft) {
  const chosen = modelCatalogProvider();
  const providers = modelCatalog();
  if (chosen) return providers.filter(provider => provider.id === chosen);
  const base = endpointKey(draft.baseUrl);
  if (!base) return [];
  return providers.filter(provider => provider.endpoints.some(endpoint => endpointKey(endpoint.baseUrl) === base));
}

export function toggleDiscoveredModel(modelId: string): void {
  const targetKey = modelId.trim().toLowerCase();
  selectedDiscoveredIds.update(current => {
    const exists = current.some(item => item.trim().toLowerCase() === targetKey);
    return exists
      ? current.filter(item => item.trim().toLowerCase() !== targetKey)
      : [...current, modelId];
  });
}

/** The models the form adds: the picked ones, then any typed by hand (comma or line separated). */
export function chosenModelIds(draft: ModelDraft): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...selectedDiscoveredIds(), ...draft.modelName.split(/[,\n]/)]) {
    const id = raw.trim();
    const key = id.toLowerCase();
    if (!id || seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
  }
  return ids;
}

/**
 * Adds every chosen model in one write, each with the form's limits; the host
 * clamps the output limit.
 */
export async function addSelectedModels(draft: ModelDraft): Promise<boolean> {
  const chosenIds = chosenModelIds(draft);
  if (chosenIds.length === 0) return false;
  const modelOptions = parseDraftModelOptions(draft);
  if (!modelOptions) {
    modelEditorError.set(tr("settings.models.invalidLimit"));
    return false;
  }
  if (draft.action === "create" || draft.action === "addModels") {
    return saveProviderModels(draft, chosenIds.map(modelName => ({ modelName, ...modelOptions })));
  }
  const options = mergedDiscoveredOptions(draft);
  if (chosenIds.length === 1) {
    // An older host stores one entry with the whole connection, headers included.
    const match = options.find(opt => opt.id === chosenIds[0]);
    modelDraft.update(current => ({
      ...current,
      modelName: chosenIds[0],
      name: current.name.trim() || match?.label || chosenIds[0],
    }));
    await saveModelDraft();
    return !modelFormOpen();
  }
  const baseUrl = draft.baseUrl.trim();
  const provider = draft.provider.trim() || "openai";
  if (!baseUrl) {
    modelEditorError.set(tr("settings.models.batchBaseRequired"));
    return false;
  }

  // One batch intent: the host mints the ids, derives each request URL and
  // clamps each output limit to its window, in one write.
  const byId = new Map(options.map(option => [option.id, option]));
  const additions = chosenIds.map(id => {
    const match = byId.get(id);
    return {
      name: match?.label || id,
      provider,
      modelName: id,
      baseUrl,
      apiKey: draft.apiKey.trim(),
      ...modelOptions,
    };
  });

  let added = false;
  await runStep(async () => {
    const result = await upsertModels(additions, saved => `Added ${saved.ids.length} models`);
    if (result) added = true;
    else modelEditorError.set(modelSettingsNotice());
  });
  return added;
}

const connectionTestMessages: Readonly<Record<string, MessageKey>> = {
  image_input_check_failed: "settings.models.imageCheckFailed",
  tls_or_certificate_issue: "settings.models.tlsIssue",
  proxy_issue: "settings.models.proxyIssue",
  network_issue: "error.networkError",
};

function outcomeFromResult(result: ConnectionTestResult | null | undefined): ConnectionTestOutcome {
  if (!result || typeof result.success !== "boolean") {
    return { status: "error", success: false, errorDetails: tr("settings.models.testEmpty") };
  }
  const timeMs = result.response_time_ms ?? result.responseTimeMs;
  if (result.success) {
    return {
      status: "success",
      success: true,
      responseTimeMs: timeMs,
      message: result.message_code === "tool_calls_not_detected" ? tr("settings.models.toolsUnverified")
        : timeMs !== undefined ? tr("settings.models.connectedMs", { time: formatCount(timeMs) }) : tr("common.connected"),
    };
  }
  const category = result.error_category;
  const detail = result.error_details || result.errorDetails || result.message;
  const status = result.http_status;
  let message: string;
  if (status === 407 || status === 404) message = localizeHostError(`HTTP ${status}`, "model");
  else if (status === 403 && category !== "provider_quota" && category !== "provider_billing") message = tr("review.recovery.permission");
  else if (category === "auth" || status === 401) message = tr("settings.models.providerAuthFailed");
  else if (category && !["invalid_request", "model_error", "network", "unknown"].includes(category) && modelErrorReasons[category]) message = tr(modelErrorReasons[category]);
  else if (result.message_code && connectionTestMessages[result.message_code]) message = tr(connectionTestMessages[result.message_code]);
  else message = localizeHostError(detail || (status ? `HTTP ${status}` : ""), "model") || tr("settings.models.testFailed");
  return { status: "error", success: false, responseTimeMs: timeMs, errorDetails: message };
}

export async function testDraftConnection(draft: ModelDraft): Promise<void> {
  const customBody = draft.action === "create" ? draft.customRequestBody.trim() : "";
  if (customBody) {
    let body: unknown;
    try {
      body = JSON.parse(customBody);
    } catch {
      body = null;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      draftTestOutcome.set({ status: "error", success: false, errorDetails: tr("settings.models.invalidRequestBody") });
      return;
    }
  }
  const config = buildTransientModelConfig(draft);
  if (!config || !draft.modelName.trim()) {
    draftTestOutcome.set({
      status: "error",
      success: false,
      errorDetails: config ? tr("settings.models.testFields") : draftProblem(draft),
    });
    return;
  }
  const testing: ConnectionTestOutcome = { status: "testing" };
  const device = deviceContext();
  draftTestOutcome.set(testing);
  const current = () => draftTestOutcome() === testing && device === deviceContext();
  try {
    const result = await invokeCommand<ConnectionTestResult>("test_ai_config_connection", {
      config: customBody ? {
        ...config, custom_request_body: customBody, custom_request_body_mode: draft.customRequestBodyMode,
      } : config,
    });
    if (current()) draftTestOutcome.set(outcomeFromResult(result));
  } catch (error) {
    if (!current()) return;
    draftTestOutcome.set({
      status: "error",
      success: false,
      errorDetails: localizeHostError(error, "model") || tr("settings.models.testFailed"),
    });
  }
}

export async function testSavedModelConnection(model: StoredModel): Promise<void> {
  if (model.enabled === false || modelUnavailableReason(model)) return;
  const testing: ConnectionTestOutcome = { status: "testing" };
  modelTestOutcomes.update(current => new Map(current).set(model.id, testing));
  let outcome: ConnectionTestOutcome;
  try {
    const result = await invokeCommand<ConnectionTestResult>("test_ai_config_connection", {
      config: model,
    });
    outcome = outcomeFromResult(result);
  } catch (error) {
    outcome = {
      status: "error",
      success: false,
      errorDetails: localizeHostError(error, "model") || tr("settings.models.testFailed"),
    };
  }
  // An old host can finish after disable, re-enable or a new test on the same row.
  if (modelTestOutcomes().get(model.id) === testing) {
    modelTestOutcomes.update(current => new Map(current).set(model.id, outcome));
  }
}
