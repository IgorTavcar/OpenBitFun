// AI provider groups and their model records. Every write is a typed intent
// the selected device applies to the configuration it stores
// right now: it mints ids, clamps the output limit, derives the stored request
// URL, fills capability defaults and repairs default slots, then answers with
// the stored list. This surface only parses the form text and renders.

import { signal } from "nsh";
import newModelDefaults from "../../shared/ai-provider-catalog/new-model-defaults.json";
import { getConfig, getModelApiSettings, getModelCatalog, setConfig } from "./api";
import { backendConnection, invokeCommand, type InvokeCommandOptions } from "./bridge";
import { localizeHostError, tr } from "./i18n";
import { errorText, invokeSettingsMutation, isMissingCommand } from "./settingsMutations";
import { deviceContext, runStep } from "./state";

/** The persisted shape `AIModelConfig` stores; fields this surface does not edit are kept. */
export interface StoredModel {
  id: string;
  name: string;
  provider: string;
  model_name: string;
  base_url: string;
  request_url?: string;
  api_key: string;
  context_window?: number | null;
  max_tokens?: number | null;
  temperature?: number | null;
  top_p?: number | null;
  enabled: boolean;
  unavailableReason?: string;
  auth?: { type: string; [key: string]: unknown };
  category: string;
  capabilities: string[];
  recommended_for?: string[];
  [key: string]: unknown;
}

export function modelUnavailableReason(model: StoredModel | undefined): string {
  return model?.unavailableReason ? localizeHostError(model.unavailableReason, "model") : "";
}

/**
 * The notice naming the models `ai.models` and a media image service both
 * configure. The host computes the list, because both namespaces are its own;
 * this surface only says them.
 */
function imageServiceConflictNotice(names: unknown): string {
  const list = Array.isArray(names) ? names.map(String).filter(Boolean) : [];
  return list.length === 0 ? "" : tr("settings.models.imageServiceConflict", { models: list.join(", ") });
}

export interface StoredProviderGroup {
  sourceId: string;
  name: string;
  modelIds: string[];
  enabledCount: number;
}
interface ModelSettingsView {
  models: StoredModel[];
  providers: StoredProviderGroup[];
  supportsCustomRequestBody?: boolean;
  /** Model names `media.image_services` also generates with; the host computes them. */
  imageServiceConflicts?: unknown;
}
export const storedProviderGroups = signal<StoredProviderGroup[] | null>(null);
export const providerCustomBodySupported = signal(false);
export const revealModelProvider = signal<string | null>(null);
export const modelEditorSaving = signal(false);
export const modelEditorError = signal("");

export const storedModels = signal<StoredModel[]>([]);
export const modelSettingsLoaded = signal(false);
export const modelSettingsReadError = signal("");
export const modelSettingsNotice = signal("");

export interface ConnectionTestOutcome {
  status: "idle" | "testing" | "success" | "error";
  success?: boolean;
  message?: string;
  responseTimeMs?: number;
  errorDetails?: string;
}

/** Saved-row tests belong to the same device and lifetime as the stored list. */
export const modelTestOutcomes = signal<ReadonlyMap<string, ConnectionTestOutcome>>(new Map());

/**
 * Request formats the host's providers speak, as the React model editor lists
 * them. The Responses API is `responses`; `response` is an older spelling a
 * stored entry may still carry, read as `responses`.
 */
export const MODEL_FORMATS = ["openai", "responses", "anthropic", "gemini"] as const;

/** `response` is the legacy spelling of the Responses format. */
export function normalizeModelFormat(provider: string | undefined): string {
  const value = (provider ?? "").trim().toLowerCase();
  return value === "response" ? "responses" : value || "openai";
}

/** `ModelCategory` values the form offers; the host decides the capabilities each implies. */
export const MODEL_CATEGORIES = ["general_chat", "multimodal", "speech_recognition"] as const;

/**
 * The stored capability list. The host fills a category's defaults when it loads
 * or saves an entry that stores none, so this surface keeps no copy of them.
 */
export function effectiveCapabilities(model: Pick<StoredModel, "capabilities">): string[] {
  return Array.isArray(model.capabilities) ? model.capabilities.filter(cap => typeof cap === "string") : [];
}

/** A model the composer can run on: enabled, with an id, and able to chat. */
export function isSelectableForCapability(model: StoredModel, capability: string): boolean {
  return Boolean(model.id?.trim()) && model.enabled === true && effectiveCapabilities(model).includes(capability);
}

export function selectableChatModels(): StoredModel[] {
  return storedModels().filter(model => isSelectableForCapability(model, "text_chat"));
}

/**
 * Model id -> how every list shows it, as the host labels its catalog
 * (`get_ai_model_catalog`: the model first, then its provider, numbered when two
 * read the same). This surface keeps no label rule of its own.
 */
export const modelLabels = signal<Record<string, { label: string; detail: string }>>({});

let modelLabelsTicket = 0;
let modelListTicket = 0;
let modelListDevice: string | undefined;

/** Re-reads the host's labels; follows every change of the stored list. */
export async function refreshModelLabels(): Promise<void> {
  const ticket = ++modelLabelsTicket;
  const device = deviceContext();
  const current = () => ticket === modelLabelsTicket && device === deviceContext();
  try {
    const catalog = await getModelCatalog({ target: device || undefined });
    if (!current()) return;
    const next: Record<string, { label: string; detail: string }> = {};
    for (const entry of catalog?.models ?? []) {
      if (entry?.id && entry.label) next[entry.id] = { label: entry.label, detail: entry.detail ?? "" };
    }
    modelLabels.set(next);
  } catch {
    // A host without the catalog keeps the entries' own names below.
    if (current()) modelLabels.set({});
  }
}

function setStoredModels(list: StoredModel[], providers?: StoredProviderGroup[]): void {
  if (providers) storedProviderGroups.set(providers);
  modelListTicket += 1;
  const tests = modelTestOutcomes();
  if (tests.size) {
    const next = new Map<string, ConnectionTestOutcome>();
    for (const model of list) {
      const outcome = tests.get(model.id);
      if (outcome && model.enabled !== false && !model.unavailableReason) next.set(model.id, outcome);
    }
    if (next.size !== tests.size) modelTestOutcomes.set(next);
  }
  storedModels.set(list);
  void refreshModelLabels();
}

/**
 * The host's label for a stored model. A host from before the label rule sends
 * none: the entry's name and model are read as they were shown then.
 */
function modelText(model: StoredModel): { label: string; detail: string } {
  const labelled = modelLabels()[model.id];
  if (labelled) return labelled;
  const name = (model.name ?? "").trim();
  const modelName = (model.model_name ?? "").trim();
  return { label: modelName || name || model.id, detail: name && name !== modelName ? name : model.provider ?? "" };
}

/** What a model list shows first: the model. */
export function modelOptionLabel(model: StoredModel): string {
  return modelText(model).label;
}

/** The secondary text beside the label: the provider. */
export function modelOptionDetail(model: StoredModel): string {
  return modelText(model).detail;
}

/** Both in one line (`gpt-5 · OpenAI`), where a list has room for one text only. */
export function modelOptionText(model: StoredModel): string {
  const { label, detail } = modelText(model);
  return detail ? `${label} · ${detail}` : label;
}

/** The form the user is filling in; empty strings keep a field untouched on save. */
export interface ModelDraft {
  /** The stored entry this form edits; absent while adding a new one. */
  editingId?: string;
  action?: "create" | "update" | "addModels" | "editModel";
  sourceId?: string;
  device?: string;

  name: string;
  provider: string;
  modelName: string;
  baseUrl: string;
  apiKey: string;
  /** Token limits the catalog may fill; empty leaves the limit unset. */
  contextWindow: string;
  maxTokens: string;
  /** `ModelCategory`; the capabilities follow from it, as the desktop editor writes them. */
  category: string;
  /** One `Name: value` per line; empty stores no custom headers. */
  customHeaders: string;
  /** `merge` applies the provider's headers first, `replace` sends only these. */
  customHeadersMode: "merge" | "replace";
  customRequestBody: string;
  customRequestBodyMode: "merge" | "trim";
  /** Skip TLS certificate checks (self-signed gateways); off by default. */
  skipSslVerify: boolean;
}

/** `Name: value` lines into the header map the host stores; a malformed line is reported. */
export function parseHeaderLines(text: string): Record<string, string> | string {
  const headers: Record<string, string> = {};
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return tr("settings.models.invalidHeader", { line: index + 1 });
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return tr("settings.models.invalidHeader", { line: index + 1 });
    headers[name] = value;
  }
  return headers;
}

function headerLines(headers: unknown): string {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return "";
  return Object.entries(headers as Record<string, unknown>)
    .map(([name, value]) => `${name}: ${String(value ?? "")}`)
    .join("\n");
}

const newModelFields = {
  contextWindow: String(newModelDefaults.contextWindow),
  maxTokens: String(newModelDefaults.maxTokens ?? ""),
  category: newModelDefaults.category,
};

const EMPTY_DRAFT: ModelDraft = {
  name: "",
  provider: "openai",
  modelName: "",
  baseUrl: "",
  apiKey: "",
  ...newModelFields,
  customHeaders: "",
  customHeadersMode: "merge",
  customRequestBody: "",
  customRequestBodyMode: "merge",
  skipSslVerify: false,
};

// Compare edits to what the user opened. A background refresh may have rotated the key.
let initialDraft: ModelDraft | undefined;
export const modelDraft = signal<ModelDraft>({ ...EMPTY_DRAFT });

export const modelFormOpen = signal(false);

/**
 * The host's own models.dev projections, read once on demand. This is a
 * controller-local command (a peer state is never asked for its copy), so the
 * picker is only drawn while this machine is driving itself.
 */
export interface ModelCatalogEndpoint {
  baseUrl: string;
  format: string;
  label: string;
}

export interface ModelCatalogModel {
  id: string;
  label: string;
  context?: number;
  output?: number;
}

export interface ModelCatalogProvider {
  id: string;
  name: string;
  endpoints: ModelCatalogEndpoint[];
  models: ModelCatalogModel[];
}

export const modelCatalog = signal<ModelCatalogProvider[]>([]);
export const modelCatalogLoaded = signal(false);
export const modelCatalogNotice = signal("");
export const modelCatalogQuery = signal("");
export const modelCatalogProvider = signal<string | null>(null);
export const modelCatalogExpanded = signal(false);
const COMPACT_PROVIDER_COUNT = 8;

let catalogRequested = false;

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function readCatalog(raw: unknown): ModelCatalogProvider[] {
  const catalog = (raw as { provider_catalog?: { providers?: unknown } } | null)?.provider_catalog;
  const providers = catalog?.providers;
  if (!Array.isArray(providers)) return [];
  return providers
    .filter((provider): provider is Record<string, unknown> => Boolean(provider) && typeof provider === "object")
    .map(provider => {
      const endpoints = Array.isArray(provider.endpoints) ? provider.endpoints : [];
      const models = Array.isArray(provider.models) ? provider.models : [];
      return {
        id: String(provider.id ?? ""),
        name: String(provider.name ?? provider.id ?? ""),
        endpoints: endpoints
          .filter((endpoint): endpoint is Record<string, unknown> => Boolean(endpoint) && typeof endpoint === "object")
          .map(endpoint => ({
            baseUrl: String(endpoint.base_url ?? ""),
            format: String(endpoint.api_format ?? "openai"),
            label: String(endpoint.label ?? endpoint.base_url ?? ""),
          }))
          .filter(endpoint => endpoint.baseUrl !== ""),
        models: models
          .filter((model): model is Record<string, unknown> => Boolean(model) && typeof model === "object")
          .map(model => {
            const limits = (model.limits ?? {}) as Record<string, unknown>;
            return {
              id: String(model.id ?? ""),
              label: String(model.display_name ?? model.id ?? ""),
              context: optionalNumber(limits.context),
              output: optionalNumber(limits.output),
            };
          })
          .filter(model => model.id !== ""),
      };
    })
    .filter(provider => provider.id !== "");
}

export async function loadModelCatalog(): Promise<void> {
  if (catalogRequested) return;
  catalogRequested = true;
  await runStep(async () => {
    try {
      const raw = await invokeCommand<unknown>("get_local_models_dev_catalogs");
      const providers = readCatalog(raw);
      modelCatalog.set(providers);
      modelCatalogLoaded.set(true);
      if (!providers.length) {
        // A host that answers with nothing cached says so instead of drawing an
        // empty picker that looks like a broken search.
        modelCatalogNotice.set("This machine has no model catalog yet");
      }
    } catch {
      // A host without the command simply has no picker; the form still works.
      modelCatalog.set([]);
      modelCatalogLoaded.set(true);
    }
  });
}

export function canExpandCatalog(): boolean {
  return !modelCatalogQuery().trim() && modelCatalog().length > COMPACT_PROVIDER_COUNT;
}

export function catalogProviders(): ModelCatalogProvider[] {
  const all = modelCatalog();
  const query = modelCatalogQuery().trim().toLowerCase();
  if (query) return all.filter(provider =>
    provider.name.toLowerCase().includes(query) || provider.id.toLowerCase().includes(query),
  );
  if (modelCatalogExpanded()) return all;
  const selected = modelCatalogProvider();
  return all.filter((provider, index) => index < COMPACT_PROVIDER_COUNT || provider.id === selected);
}

export function setCatalogQuery(text: string): void {
  modelCatalogQuery.set(text);
}

/** Choosing a provider fills the format and its default endpoint; the model stays open. */
export function chooseCatalogProvider(id: string): void {
  const provider = modelCatalog().find(entry => entry.id === id);
  if (!provider) return;
  modelCatalogProvider.set(id);
  const endpoint = provider.endpoints[0];
  if (endpoint) {
    modelDraft.update(current => ({
      ...current,
      ...(current.action === "create" ? { name: provider.name } : {}),
      provider: endpoint.format,
      baseUrl: endpoint.baseUrl,
    }));
  }
}

/** Switches the add-provider form back to custom entry, clearing any preset-filled connection values. */
export function chooseCustomCatalogProvider(): void {
  const hadPreset = modelCatalogProvider() !== null;
  modelCatalogProvider.set(null);
  if (!hadPreset) return;
  modelDraft.update(current => ({
    ...current,
    ...(current.action === "create" ? { name: "" } : {}),
    provider: "openai",
    baseUrl: "",
  }));
}

/** Detaches a selected preset when the user edits the base URL away from its endpoints. */
export function syncCatalogProviderForBaseUrl(baseUrl: string): void {
  const selectedId = modelCatalogProvider();
  if (!selectedId) return;
  const selected = modelCatalog().find(entry => entry.id === selectedId);
  const normalized = baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  const matches = selected?.endpoints.some(
    endpoint => endpoint.baseUrl.trim().replace(/\/+$/, "").toLowerCase() === normalized,
  );
  if (!matches) modelCatalogProvider.set(null);
}

export async function loadModels(): Promise<void> {
  const device = deviceContext();
  const connection = backendConnection();
  const ticket = ++modelListTicket;
  modelSettingsReadError.set("");
  const current = () => ticket === modelListTicket && device === deviceContext() && connection === backendConnection();
  if (modelListDevice !== device) {
    modelListDevice = device;
    modelLabelsTicket += 1;
    modelSettingsLoaded.set(false);
    modelSettingsNotice.set("");
    modelTestOutcomes.set(new Map());
    storedModels.set([]);
    storedProviderGroups.set(null);
    providerCustomBodySupported.set(false);
    closeModelForm();
    modelLabels.set({});
  }
  await runStep(async () => {
    try {
      const route = { target: device || undefined };
      try {
        const view = await invokeCommand<ModelSettingsView>("get_ai_model_settings", {}, route);
        if (!current()) return;
        providerCustomBodySupported.set(view.supportsCustomRequestBody === true);
        setStoredModels(view.models, view.providers);
        const conflicts = imageServiceConflictNotice(view.imageServiceConflicts);
        if (conflicts) modelSettingsNotice.set(conflicts);
      } catch (error) {
        if (!isMissingCommand(error, "get_ai_model_settings")) throw error;
        const list = await getConfig("ai.models", false, route);
        if (!current()) return;
        storedProviderGroups.set(null);
        providerCustomBodySupported.set(false);
        setStoredModels(normalizeModels(list));
      }
      modelSettingsLoaded.set(true);
    } catch (error) {
      if (!current()) return;
      modelSettingsLoaded.set(false);
      modelSettingsReadError.set(errorText(error));
    }
  });
}

function normalizeModels(value: unknown): StoredModel[] {
  if (!Array.isArray(value)) return [];
  return value.filter(entry => entry && typeof entry === "object").map(entry => entry as StoredModel);
}

/** One model intent as `ai_model_upsert` reads it: absent keeps, `null` clears. */
export interface ModelUpsert {
  id?: string;
  name?: string;
  provider?: string;
  modelName?: string;
  baseUrl?: string;
  apiKey?: string;
  contextWindow?: number | null;
  maxTokens?: number | null;
  category?: string;
  capabilities?: string[];
  enabled?: boolean;
  customHeaders?: Record<string, string> | null;
  customHeadersMode?: string | null;
  customRequestBody?: string | null;
  customRequestBodyMode?: ModelDraft["customRequestBodyMode"];
  skipSslVerify?: boolean;
}

export interface ModelUpsertResult {
  models: StoredModel[];
  ids: string[];
  clampedIds: string[];
  providers?: StoredProviderGroup[];
  imageServiceConflicts: string[];
}

async function saveModelIntents(models: ModelUpsert[], route?: InvokeCommandOptions): Promise<ModelUpsertResult> {
  const reply = await invokeSettingsMutation<{ models?: unknown; ids?: unknown; clampedIds?: unknown; providers?: StoredProviderGroup[]; imageServiceConflicts?: unknown }>("ai_model_upsert", { models }, route);
  return {
    models: normalizeModels(reply?.models),
    providers: reply?.providers,
    ids: Array.isArray(reply?.ids) ? reply.ids.map(String) : [],
    clampedIds: Array.isArray(reply?.clampedIds) ? reply.clampedIds.map(String) : [],
    imageServiceConflicts: Array.isArray(reply?.imageServiceConflicts) ? reply.imageServiceConflicts.map(String) : [],
  };
}

/** Patches one configured window on the model owner's current config. */
export async function saveModelContextWindow(deviceId: string, id: string, contextWindow: number) {
  const result = await saveModelIntents([{ id, contextWindow }], { target: deviceId || undefined });
  const saved = result.models.find(model => model.id === id)?.context_window;
  if (typeof saved !== "number" || saved <= 0) throw new Error(tr("sessions.modelContextSaveFailed"));
  if (deviceId === deviceContext()) setStoredModels(result.models, result.providers);
  return { contextWindow: saved, outputClamped: result.clampedIds.includes(id) };
}

/**
 * Sends model intents and publishes the list the host stored. The host owns ids,
 * the output-limit ceiling, the request URL and capability defaults; a limit it
 * lowered is reported next to `done`.
 */
export async function upsertModels(models: ModelUpsert[], done: (result: ModelUpsertResult) => string): Promise<ModelUpsertResult | null> {
  const device = deviceContext();
  try {
    const result = await saveModelIntents(models, { target: device || undefined });
    if (device !== deviceContext()) return null;
    setStoredModels(result.models, result.providers);
    const clamped = result.clampedIds.length > 0 ? ` ${tr("settings.models.outputClamped")}` : "";
    const conflicts = imageServiceConflictNotice(result.imageServiceConflicts);
    modelSettingsNotice.set(`${done(result)}${clamped}${conflicts ? ` ${conflicts}` : ""}`);
    return result;
  } catch (error) {
    if (device === deviceContext()) modelSettingsNotice.set(errorText(error));
    return null;
  }
}

/** `ai.default_models`: the slot a role resolves to, by configured model id. */
export const DEFAULT_MODEL_SLOTS = ["primary", "fast", "economy", "image_understanding", "speech_recognition"] as const;
export type DefaultModelSlot = (typeof DEFAULT_MODEL_SLOTS)[number];

export const defaultModels = signal<Record<string, string | null>>({});
export const defaultModelsLoaded = signal(false);
export const defaultModelsReadError = signal("");
export const defaultModelsNotice = signal("");
/** The slot being written, so its row shows that it is saving. */
export const defaultModelSaving = signal<string | null>(null);

function readDefaultModels(value: unknown): Record<string, string | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string | null> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    result[key] = typeof entry === "string" && entry ? entry : null;
  }
  return result;
}

let defaultModelsTicket = 0;
let defaultModelsDevice: string | undefined;
let defaultWrite = 0;

export async function loadDefaultModels(): Promise<void> {
  const device = deviceContext();
  const connection = backendConnection();
  const ticket = ++defaultModelsTicket;
  if (device !== defaultModelsDevice) {
    defaultModelsDevice = device;
    defaultWrite++;
    defaultModelSaving.set(null);
    defaultModelsLoaded.set(false);
    defaultModelsNotice.set("");
    defaultModels.set({});
  }
  defaultModelsReadError.set("");
  const current = () => device === deviceContext() && connection === backendConnection() && ticket === defaultModelsTicket;
  try {
    const stored = readDefaultModels(await getModelApiSettings("ai.default_models", { target: device || undefined }));
    if (!current()) return;
    defaultModels.set(stored);
  } catch (error) {
    if (!current()) return;
    // An older host may have no stored defaults. A transport failure isn't an empty configuration.
    if (!/config path ['"]?ai\.default_models['"]? not found/i.test(errorText(error))) {
      defaultModelsReadError.set(errorText(error));
      defaultModelsLoaded.set(false);
      return;
    }
    defaultModels.set({});
  }
  defaultModelsLoaded.set(true);
}

const defaultModelsChangedHandlers = new Set<() => void>();

export function onDefaultModelsChanged(handler: () => void): () => void {
  defaultModelsChangedHandlers.add(handler);
  return () => defaultModelsChangedHandlers.delete(handler);
}

/**
 * Points one slot at a model, or clears it with `null`. Only that slot's leaf is
 * written, so the slots this page does not draw (`search`, `image_generation`)
 * and a slot another surface just changed are never put back.
 */
export async function chooseDefaultModel(slot: DefaultModelSlot, modelId: string | null): Promise<void> {
  if (defaultModelSaving() || !defaultModelsLoaded()) return;
  const device = deviceContext();
  const connection = backendConnection();
  const write = ++defaultWrite;
  const current = () => write === defaultWrite && device === deviceContext() && connection === backendConnection();
  defaultModelSaving.set(slot);
  try {
    await setConfig(`ai.default_models.${slot}`, modelId, { target: device || undefined });
    if (!current()) return;
    defaultModelsTicket++;
    defaultModels.update(current => ({ ...current, [slot]: modelId }));
    defaultModelsNotice.set("");
    for (const handler of defaultModelsChangedHandlers) handler();
  } catch (error) {
    if (current()) defaultModelsNotice.set(errorText(error));
  } finally {
    if (write === defaultWrite) defaultModelSaving.set(null);
  }
}

/** How many default slots name a model, which a delete confirmation reports. */
export function defaultModelReferences(id: string): number {
  return Object.values(defaultModels()).filter(value => value === id).length;
}

export function updateDraft(patch: Partial<ModelDraft>): void {
  modelDraft.update(current => ({ ...current, ...patch }));
}

export function openModelForm(
  initial?: Partial<Pick<ModelDraft, "provider" | "baseUrl">>,
): void {
  initialDraft = undefined;
  modelEditorError.set("");
  modelDraft.set({
    ...EMPTY_DRAFT,
    ...(storedProviderGroups() ? { action: "create" as const, device: deviceContext() } : {}),
    ...(initial?.provider ? { provider: normalizeModelFormat(initial.provider) } : {}),
    ...(initial?.baseUrl ? { baseUrl: initial.baseUrl } : {}),
  });
  modelFormOpen.set(true);
  modelSettingsNotice.set("");
  // The picker reads this machine's own catalog once; a host without the command
  // simply leaves it empty and the form stays usable by hand.
  void loadModelCatalog();
}

/**
 * Open the fields owned by the provider or model, seeding connection tests from the saved entry.
 */
export function openModelEditor(id: string, action: "editModel" | "update" | "addModels" = "editModel", providerLabel?: string): void {
  const model = storedModels().find(entry => entry.id === id);
  if (!model) {
    modelSettingsNotice.set(`${id} is not in the stored list; reload`);
    return;
  }
  modelSettingsNotice.set("");
  const scoped = storedProviderGroups() !== null;
  const adding = scoped && action === "addModels";
  modelEditorError.set("");
  modelDraft.set({
    ...(scoped ? { action, sourceId: id, device: deviceContext() } : {}),
    editingId: adding || action === "update" ? undefined : id,
    name: providerLabel ?? String(model.name ?? ""),
    provider: normalizeModelFormat(model.provider),
    modelName: adding ? "" : String(model.model_name ?? ""),
    baseUrl: String(model.base_url ?? ""),
    apiKey: String(model.api_key ?? ""),
    ...(adding ? newModelFields : {
      contextWindow: model.context_window ? String(model.context_window) : "",
      maxTokens: model.max_tokens ? String(model.max_tokens) : "",
      category: model.category || "general_chat",
    }),
    customHeaders: headerLines(model.custom_headers),
    customHeadersMode: model.custom_headers_mode === "replace" ? "replace" : "merge",
    customRequestBody: typeof model.custom_request_body === "string" ? model.custom_request_body : "",
    customRequestBodyMode: model.custom_request_body_mode === "trim" ? "trim" : "merge",
    skipSslVerify: model.skip_ssl_verify === true,
  });
  initialDraft = modelDraft();
  modelFormOpen.set(true);
}

export function closeModelForm(): void {
  initialDraft = undefined;
  modelEditorError.set("");
  modelFormOpen.set(false);
  modelDraft.set({ ...EMPTY_DRAFT });
  modelCatalogProvider.set(null);
  modelCatalogQuery.set("");
  modelCatalogExpanded.set(false);
}

export type ProviderModelInput = Pick<ModelUpsert, "modelName" | "contextWindow" | "maxTokens" | "category" | "capabilities">;

export function parseDraftModelOptions(draft: ModelDraft) {
  const contextWindow = positiveInteger(draft.contextWindow);
  const maxTokens = positiveInteger(draft.maxTokens);
  if (contextWindow === null || maxTokens === null) return null;
  return { contextWindow: contextWindow ?? null, maxTokens: maxTokens ?? null, category: draft.category };
}

function connectionPatch(draft: ModelDraft, headers: Record<string, string>): Omit<ModelUpsert, "id"> {
  const source = draft.action === "update" ? initialDraft : undefined;
  const patch: ModelUpsert = {};
  if (!source || draft.name !== source.name) patch.name = draft.name.trim();
  if (!source || draft.provider !== source.provider) patch.provider = draft.provider;
  if (!source || draft.baseUrl !== source.baseUrl) patch.baseUrl = draft.baseUrl.trim();
  if (!source || draft.apiKey !== source.apiKey) patch.apiKey = draft.apiKey.trim();
  if (!source || draft.customHeaders !== source.customHeaders) {
    patch.customHeaders = Object.keys(headers).length ? headers : null;
  }
  if (!source || patch.customHeaders !== undefined || draft.customHeadersMode !== source.customHeadersMode) {
    patch.customHeadersMode = Object.keys(headers).length ? draft.customHeadersMode : null;
  }
  if (providerCustomBodySupported()) {
    const body = draft.customRequestBody.trim();
    const previousBody = source?.customRequestBody.trim() ?? "";
    if (draft.customRequestBody !== (source?.customRequestBody ?? "")) {
      patch.customRequestBody = body || null;
    }
    if (body && (!previousBody || draft.customRequestBodyMode !== source?.customRequestBodyMode)) {
      patch.customRequestBodyMode = draft.customRequestBodyMode;
    }
  }
  if (!source || draft.skipSslVerify !== source.skipSslVerify) patch.skipSslVerify = draft.skipSslVerify;
  return patch;
}

export async function saveProviderModels(draft: ModelDraft, models: ProviderModelInput[]): Promise<boolean> {
  if (modelEditorSaving() || draft.device !== deviceContext()) return false;
  let request: Record<string, unknown>;
  if (draft.action === "addModels") {
    request = { kind: "addModels", sourceId: draft.sourceId, models };
  } else {
    const headers = parseHeaderLines(draft.customHeaders);
    if (typeof headers === "string") {
      modelEditorError.set(headers);
      return false;
    }
    const connection = connectionPatch(draft, headers);
    request = draft.action === "create" ? { kind: "create", connection, models }
      : { kind: "update", sourceId: draft.sourceId, connection };
  }
  modelEditorSaving.set(true);
  modelEditorError.set("");
  try {
    const view = await invokeSettingsMutation<ModelSettingsView & { ids: string[]; clampedIds?: string[] }>("update_ai_model_provider", request, { target: draft.device || undefined });
    if (draft.device !== deviceContext()) return false;
    setStoredModels(view.models, view.providers);
    const notices = [
      view.clampedIds?.length ? tr("settings.models.outputClamped") : "",
      imageServiceConflictNotice(view.imageServiceConflicts),
    ].filter(Boolean);
    if (notices.length > 0) modelSettingsNotice.set(notices.join(" "));
    if (draft.action !== "update") {
      const sourceId = draft.sourceId ?? view.ids[0];
      if (sourceId) revealModelProvider.set(sourceId);
    }
    return true;
  } catch (error) {
    if (draft.device === deviceContext()) modelEditorError.set(errorText(error));
    return false;
  } finally {
    modelEditorSaving.set(false);
  }
}

/**
 * Submit a provider change or an individual model patch. The form parses text; the host
 * validates the fields, normalizes the format, derives the request URL, keeps
 * the stored capabilities unless the category changed, and clamps the output
 * limit to what the context window allows.
 */
export async function saveModelDraft(): Promise<void> {
  const draft = modelDraft();
  if (draft.action && (draft.device !== deviceContext() || modelEditorSaving())) return;
  if (draft.action === "update") {
    if (await saveProviderModels(draft, [])) closeModelForm();
    return;
  }
  const options = parseDraftModelOptions(draft);
  if (!options) {
    if (draft.action) modelEditorError.set(tr("settings.models.invalidLimit"));
    else modelSettingsNotice.set(tr("settings.models.invalidLimit"));
    return;
  }
  if (draft.action) {
    const model = { modelName: draft.modelName.trim(), ...options };
    if (draft.action === "editModel") {
      modelEditorSaving.set(true);
      try {
        const patch: ModelUpsert = { id: draft.editingId };
        if (draft.modelName !== initialDraft?.modelName) patch.modelName = model.modelName;
        if (draft.category !== initialDraft?.category) patch.category = draft.category;
        if (draft.contextWindow !== initialDraft?.contextWindow) patch.contextWindow = options.contextWindow;
        if (draft.maxTokens !== initialDraft?.maxTokens) patch.maxTokens = options.maxTokens;
        if (await upsertModels([patch], () => "")) closeModelForm();
        else if (draft.device === deviceContext()) modelEditorError.set(modelSettingsNotice());
      } finally {
        modelEditorSaving.set(false);
      }
    } else if (await saveProviderModels(draft, [model])) closeModelForm();
    return;
  }
  const headers = parseHeaderLines(draft.customHeaders);
  if (typeof headers === "string") {
    modelSettingsNotice.set(headers);
    return;
  }
  const hasHeaders = Object.keys(headers).length > 0;
  // An empty name defaults to the model id, so the folded Name field is optional.
  const name = draft.name.trim() || draft.modelName.trim();
  const intent: ModelUpsert = {
    ...(draft.editingId ? { id: draft.editingId } : {}),
    name,
    provider: draft.provider,
    modelName: draft.modelName,
    baseUrl: draft.baseUrl,
    apiKey: draft.apiKey,
    ...options,
    customHeaders: hasHeaders ? headers : null,
    customHeadersMode: hasHeaders ? draft.customHeadersMode : null,
    skipSslVerify: draft.skipSslVerify,
  };
  await runStep(async () => {
    const saved = await upsertModels([intent], () => (draft.editingId ? `Saved ${name}` : `Added ${name}`));
    if (saved) closeModelForm();
  });
}

/** The model a delete is waiting to be confirmed for. */
export const modelDeletePending = signal<string | null>(null);

export function requestModelDelete(id: string | null): void {
  modelDeletePending.set(id);
}

/**
 * Removes one entry through `ai_model_delete`. The host's model reconciliation
 * clears the default slots and task selections that named it, and the answer
 * carries both lists as they are now stored.
 */
export async function deleteModel(id: string): Promise<void> {
  const device = deviceContext();
  modelDeletePending.set(null);
  await runStep(async () => {
    try {
      const target = storedModels().find(entry => entry.id === id);
      const raw = await invokeSettingsMutation<{ models?: unknown; defaultModels?: unknown; providers?: StoredProviderGroup[] }>("ai_model_delete", { id }, { target: device || undefined });
      if (device !== deviceContext()) return;
      setStoredModels(normalizeModels(raw?.models), raw.providers);
      if (raw && raw.defaultModels !== undefined) defaultModels.set(readDefaultModels(raw.defaultModels));
      modelSettingsNotice.set(`Removed ${target?.name ?? id}`);
    } catch (error) {
      if (device === deviceContext()) modelSettingsNotice.set(errorText(error));
    }
  });
}

/**
 * Removes every model of one provider group through the same `ai_model_delete`
 * the rows use, one entry after another. A failure stops the run and says how
 * many were removed; what was removed stays removed.
 */
export async function deleteProviderModels(ids: readonly string[], label: string): Promise<boolean> {
  const device = deviceContext();
  let completed = false;
  await runStep(async () => {
    let removed = 0;
    for (const id of ids) {
      try {
        const raw = await invokeSettingsMutation<{ models?: unknown; defaultModels?: unknown; providers?: StoredProviderGroup[] }>("ai_model_delete", { id }, { target: device || undefined });
        if (device !== deviceContext()) return;
        setStoredModels(normalizeModels(raw?.models), raw?.providers);
        if (raw && raw.defaultModels !== undefined) defaultModels.set(readDefaultModels(raw.defaultModels));
        removed += 1;
      } catch (error) {
        if (device === deviceContext()) {
          modelSettingsNotice.set(tr("settings.models.providerDeletePartial", { removed, total: ids.length, error: errorText(error) }));
        }
        return;
      }
    }
    modelSettingsNotice.set(tr("settings.models.providerDeleted", { name: label }));
    completed = true;
  });
  return completed;
}

/** Changes fields of one stored entry; the rest of the entry stays as stored. */
async function patchModel(id: string, patch: Omit<ModelUpsert, "id">, done: string): Promise<boolean> {
  let saved = false;
  await runStep(async () => {
    saved = (await upsertModels([{ ...patch, id }], () => done)) !== null;
  });
  return saved;
}

export async function setModelEnabled(id: string, enabled: boolean): Promise<void> {
  const model = storedModels().find(entry => entry.id === id);
  const name = model ? modelOptionLabel(model) : id;
  await patchModel(id, { enabled }, tr(enabled ? "settings.models.enabled" : "settings.models.disabled", { name }));
}

function positiveInteger(text: string): number | undefined | null {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value > 0 ? value : null;
}
