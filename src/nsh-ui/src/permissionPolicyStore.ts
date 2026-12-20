// The permission policy the host applies to tool calls, read from
// `tool_permissions` and reduced to the three modes the desktop offers.
//
// Every write is one typed intent the host applies to the policy it stores now:
// `set_permission_mode` (the host projects the mode onto `policy.preset`,
// `interaction.auto_approve_ask` and `approval.strategy`), `upsert_permission_rule`
// / `delete_permission_rule` (each carrying the rule it expects at that index, so
// an edit made elsewhere meanwhile is refused instead of overwritten) and
// `set_approval_settings` (the host validates and bounds the tuning). Each answers
// with the updated view, which is what this store publishes.

import { computed, signal } from "nsh";
import { getConfig, setConfig } from "./api";
import { fleetDeviceContext, invokeCommand } from "./bridge";
import { errorText, invokeSettingsMutation } from "./settingsMutations";
import { runStep } from "./state";
import { tr } from "./i18n";

export type PermissionMode = "ask" | "auto" | "full_access";

export const PERMISSION_MODES: ReadonlyArray<{ value: PermissionMode; label: string; hint: string }> = [
  {
    value: "ask",
    label: "Ask",
    hint: "Ordinary workspace edits and read-only commands run automatically; other commands, deletions, and sensitive operations ask",
  },
  { value: "auto", label: "Auto", hint: "A model answers the prompts for you" },
  { value: "full_access", label: "Full access", hint: "Every tool call runs without asking" },
];

/**
 * The actions the desktop's rule editor offers. The list is a convenience, not a
 * constraint: the host matches whatever action a tool reports, so the field takes
 * any action name and `*` for all of them.
 */
export const PERMISSION_ACTIONS: readonly string[] = [
  "*",
  "read",
  "edit",
  "delete",
  "process.execute",
  "process.execute.read_only",
  "bash",
  "git",
  "websearch",
  "webfetch",
  "task",
  "skill",
  "mcp",
  "computer_use",
  "process.control",
  "process.read_output",
  "process.write_input",
  "terminal.read",
  "terminal.control",
  "schedule.manage",
  "image.generate",
  "session.read",
  "session.manage",
  "session.message",
  "goal.read",
  "goal.create",
  "goal.update",
  "browser.read",
  "browser.interact",
  "review.read",
  "review.write",
  "miniapp.create",
  "miniapp.finalize",
  "miniapp.publish",
  "miniapp.read",
  "miniapp.interact",
  "control.describe",
  "external_directory",
];

export const PERMISSION_EFFECTS: ReadonlyArray<{ value: PermissionEffect; label: string }> = [
  { value: "allow", label: "Allow" },
  { value: "ask", label: "Ask" },
  { value: "deny", label: "Deny" },
];

interface ApprovalConfig {
  strategy?: string;
  model_kind?: string;
  chat_model_id?: string;
  timeout_ms?: number;
  on_ask?: string;
  on_error?: string;
}

export type PermissionEffect = "allow" | "ask" | "deny";

interface PermissionRule {
  action?: string;
  resource?: string;
  effect?: string;
}

interface ToolPermissionConfig {
  policy: { preset: string; rules: PermissionRule[] };
  interaction: { auto_approve_ask: boolean };
  approval?: ApprovalConfig;
}

/** A rule being edited; `localId` keeps rows stable while the list is reordered. */
export interface PermissionRuleDraft {
  localId: string;
  action: string;
  resource: string;
  effect: PermissionEffect;
  /** The stored index this row was opened from; absent for a row added in the draft. */
  origin?: number;
}

/** The automatic approval settings the desktop groups under one heading. */
export interface ApprovalSettings {
  modelKind: "chat" | "decision";
  chatModelId: string;
  timeoutSeconds: number;
  onAsk: "user" | "reject";
  onError: "ask" | "reject";
}

/** One choice of approval model: a role name (`fast` / `primary`) or a model id. */
export interface ApprovalModelOption {
  value: string;
  label: string;
  hint: string;
  disabled: boolean;
}

export const permissionMode = signal<PermissionMode | null>(null);
export const permissionRuleCount = signal(0);
/** The stored rules, as the list shows them outside the editor. */
export const permissionRules = signal<PermissionRuleDraft[]>([]);
/** `null` while the editor is closed; the draft is what the row writes touch. */
export const ruleDraft = signal<PermissionRuleDraft[] | null>(null);
export const rulesNotice = signal("");
/** `null` until the host has been asked; `false` means it has no such config. */
export const permissionsSupported = signal<boolean | null>(null);
export const permissionsNotice = signal("");
export const permissionModeControl = signal<boolean | null>(null);
/** Set when the user asked for full access; it takes a second press to apply. */
export const pendingFullAccess = signal(false);
export const approvalSettings = signal<ApprovalSettings | null>(null);
export const approvalNotice = signal("");
/** The chat models this host offers for automatic approval, by id and name. */
const approvalModelRows = signal<HostApprovalModel[]>([]);
export const approvalModels = computed(() => approvalOptionsOf(approvalModelRows()));
/** The decision model's own endpoint record (`ai.decision_model`). */
export const decisionModel = signal<{ modelName: string; endpoint: string } | null>(null);
/** `null` when the host has no decision-model credential command at all. */
export const decisionCredential = signal<boolean | null>(null);

let requestedDevice: string | null | undefined;
let permissionRead = 0;
let policyWrite = 0;
let visibilityWrite = 0;
let decisionRead = 0;
let stored: ToolPermissionConfig | null = null;
let draftSequence = 0;

function fieldsOf(rule: PermissionRule): Omit<PermissionRuleDraft, "localId"> {
  return {
    action: typeof rule.action === "string" && rule.action ? rule.action : "*",
    resource: typeof rule.resource === "string" ? rule.resource : "",
    effect: rule.effect === "allow" || rule.effect === "deny" ? rule.effect : "ask",
  };
}

/**
 * A rule inside the editor. The ids restart at every draft so the rows a person
 * (or an automation) presses are the same ones across sessions; the id follows the
 * rule when the list is reordered, which is what keeps a reorder from retyping it.
 */
function draftRuleOf(rule: PermissionRule): PermissionRuleDraft {
  draftSequence += 1;
  return { localId: `rule-${draftSequence}`, ...fieldsOf(rule) };
}

/** The stored rules, only used to count them and to seed a draft. */
function rulesOf(config: ToolPermissionConfig): PermissionRuleDraft[] {
  return config.policy.rules.map((rule, index) => ({ localId: `stored-${index}`, ...fieldsOf(rule) }));
}

function approvalOf(config: ToolPermissionConfig): ApprovalSettings {
  const approval = config.approval ?? {};
  const seconds = Math.round((approval.timeout_ms ?? 30000) / 1000);
  return {
    modelKind: approval.model_kind === "decision" ? "decision" : "chat",
    chatModelId: typeof approval.chat_model_id === "string" ? approval.chat_model_id : "",
    timeoutSeconds: Math.max(1, seconds),
    onAsk: approval.on_ask === "reject" ? "reject" : "user",
    onError: approval.on_error === "reject" ? "reject" : "ask",
  };
}

/** The view a typed permission command answers with. */
interface PermissionView {
  mode?: string;
  rules?: PermissionRule[];
  approval?: ApprovalConfig;
}

/** Publishes the host's answer; the record it describes is the new `stored`. */
function applyView(view: PermissionView | null | undefined): void {
  if (!view || typeof view !== "object") return;
  const rules = Array.isArray(view.rules) ? view.rules : [];
  const mode: PermissionMode =
    view.mode === "full_access" ? "full_access" : view.mode === "auto_approve" || view.mode === "auto" ? "auto" : "ask";
  stored = {
    policy: { preset: mode === "full_access" ? "full_access" : "ask", rules },
    interaction: { auto_approve_ask: mode === "auto" },
    ...(view.approval ? { approval: view.approval } : {}),
  };
  permissionMode.set(mode);
  permissionRules.set(rulesOf(stored));
  permissionRuleCount.set(rules.length);
  approvalSettings.set(approvalOf(stored));
}

/** Sends one permission intent and publishes the view the host answers with. */
async function runPolicyIntent(
  command: string,
  request: Record<string, unknown>,
  message: string,
  notice: (text: string) => void,
): Promise<boolean> {
  const device = fleetDeviceContext();
  try {
    const view = await invokeSettingsMutation<PermissionView>(command, request, { target: device });
    if (device !== fleetDeviceContext()) return false;
    policyWrite++;
    applyView(view);
    notice(message);
    return true;
  } catch (error) {
    if (device === fleetDeviceContext()) notice(errorText(error));
    return false;
  }
}

/** Reads the policy once; the settings scene calls this on every render. */
export function ensurePermissions(): void {
  if (requestedDevice !== fleetDeviceContext()) void loadPermissions();
}

/** One approval model choice as `get_permission_settings` answers it. */
interface HostApprovalModel {
  value?: string;
  role?: "fast" | "primary" | null;
  modelId?: string;
  modelName?: string | null;
  /** The secondary text beside `modelName` (the provider); absent from an older host. */
  modelDetail?: string | null;
  available?: boolean;
}

/** `get_permission_settings`: the policy view plus the page's choices. */
interface PermissionPageView extends PermissionView {
  approvalModels?: HostApprovalModel[];
  showPermissionModeControl?: boolean;
}

function approvalOptionsOf(rows: HostApprovalModel[] | undefined): ApprovalModelOption[] {
  const options: ApprovalModelOption[] = [];
  for (const row of rows ?? []) {
    if (!row?.value) continue;
    const name = row.modelName ?? "";
    const detail = row.modelDetail ?? "";
    if (row.role) {
      options.push({
        value: row.value,
        label: tr(row.role === "fast" ? "settings.defaultModels.fast" : "settings.defaultModels.primary"),
        hint: row.available ? (detail ? `${name} · ${detail}` : name) : tr("settings.permissions.unavailableModel", { model: row.modelId ?? row.value }),
        disabled: row.available !== true,
      });
    } else {
      // The model, then its provider as the host labelled it (an older host sends only the id).
      options.push({ value: row.value, label: name || row.value, hint: detail || row.modelId || row.value, disabled: false });
    }
  }
  const selected = approvalSettings()?.chatModelId ?? "";
  if (selected && !options.some(entry => entry.value === selected)) {
    options.unshift({ value: selected, label: tr("settings.permissions.unavailableModel", { model: selected }), hint: "", disabled: true });
  }
  return options;
}

export async function loadPermissions(): Promise<void> {
  const device = fleetDeviceContext();
  const ticket = ++permissionRead;
  const policyAtRead = policyWrite;
  const visibilityAtRead = visibilityWrite;
  const current = () => ticket === permissionRead && device === fleetDeviceContext();
  if (requestedDevice !== device) {
    permissionModeControl.set(null);
    permissionsSupported.set(null);
    permissionMode.set(null);
  }
  requestedDevice = device;
  await runStep(async () => {
    try {
      const view = await invokeCommand<PermissionPageView>("get_permission_settings", {}, { target: device });
      if (!current()) return;
      if (policyAtRead === policyWrite) applyView(view);
      permissionsSupported.set(true);
      if (visibilityAtRead === visibilityWrite) {
        permissionModeControl.set(view?.showPermissionModeControl ?? null);
      }
      approvalModelRows.set(view?.approvalModels ?? []);
      await loadDecisionModel();
    } catch (error) {
      if (!current() || policyAtRead !== policyWrite || visibilityAtRead !== visibilityWrite) return;
      permissionsSupported.set(false);
      permissionMode.set(null);
      permissionsNotice.set(errorText(error));
    }
  });
}

/** The decision model (`ai.decision_model`) and whether its key is in the vault. */
export async function loadDecisionModel(): Promise<void> {
  const device = fleetDeviceContext();
  const ticket = ++decisionRead;
  const current = () => ticket === decisionRead && device === fleetDeviceContext();
  try {
    const raw = (await getConfig("ai.decision_model", true, { target: device })) ?? {};
    if (!current()) return;
    const record = raw as { model_name?: unknown; endpoint?: unknown };
    decisionModel.set({
      modelName: typeof record.model_name === "string" ? record.model_name : "",
      endpoint: typeof record.endpoint === "string" ? record.endpoint : "",
    });
  } catch {
    if (!current()) return;
    decisionModel.set(null);
  }
  try {
    const status = await invokeCommand<{ configured?: boolean }>("get_decision_model_credential_status", {}, { target: device });
    if (current()) decisionCredential.set(status?.configured === true);
  } catch {
    // An older host has no decision-model credential commands at all.
    if (current()) decisionCredential.set(null);
  }
}

/**
 * Switches the policy to `mode`. `full_access` is applied only on a second
 * press, because it removes every prompt.
 */
export async function choosePermissionMode(mode: PermissionMode): Promise<void> {
  if (mode === "full_access" && !pendingFullAccess()) {
    pendingFullAccess.set(true);
    permissionsNotice.set("");
    return;
  }
  pendingFullAccess.set(false);
  await runStep(async () => {
    // The selected mode is its own confirmation; only a refusal needs words.
    await runPolicyIntent("set_permission_mode", { mode }, "", text => permissionsNotice.set(text));
  });
}

/** Opens the rule editor on a copy, so an abandoned edit changes nothing. */
export function beginRulesDraft(): void {
  if (ruleDraft() !== null) return;
  draftSequence = 0;
  rulesNotice.set("");
  ruleDraft.set(
    permissionRules().map((rule, index) => ({
      ...draftRuleOf({ action: rule.action, resource: rule.resource, effect: rule.effect }),
      origin: index,
    })),
  );
}

export function addPermissionRule(): void {
  ruleDraft.set([...(ruleDraft() ?? []), draftRuleOf({ action: "*", resource: "", effect: "ask" })]);
}

export function patchPermissionRule(
  localId: string,
  change: Partial<Omit<PermissionRuleDraft, "localId">>,
): void {
  ruleDraft.update(current =>
    (current ?? []).map(rule => (rule.localId === localId ? { ...rule, ...change } : rule)),
  );
}

export function movePermissionRule(localId: string, delta: number): void {
  ruleDraft.update(current => {
    const list = [...(current ?? [])];
    const index = list.findIndex(rule => rule.localId === localId);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= list.length) return list;
    const [rule] = list.splice(index, 1);
    list.splice(target, 0, rule);
    return list;
  });
}

export function removePermissionRule(localId: string): void {
  ruleDraft.set((ruleDraft() ?? []).filter(rule => rule.localId !== localId));
}

export function discardRuleDraft(): void {
  ruleDraft.set(null);
  rulesNotice.set("");
}

type RuleFields = Omit<PermissionRuleDraft, "localId" | "origin">;

/** One rule intent in the order the host must apply it. */
type RuleOp =
  | { command: "delete_permission_rule"; request: { index: number; expected: RuleFields } }
  | {
      command: "upsert_permission_rule";
      request: { index?: number; expected?: RuleFields; rule?: RuleFields; moveTo?: number };
    };

function fieldsOfDraft(rule: PermissionRuleDraft): RuleFields {
  return { action: rule.action.trim(), resource: rule.resource.trim(), effect: rule.effect };
}

function sameRule(left: RuleFields, right: RuleFields): boolean {
  return left.action === right.action && left.resource === right.resource && left.effect === right.effect;
}

/**
 * The rule intents that turn the stored list into the draft: removals (from the
 * end, so indexes stay valid), in-place edits, appends, then moves into the drawn
 * order. Every op names the rule it expects at its index, so a list another
 * surface changed meanwhile stops the save instead of being overwritten.
 */
export function planRuleOps(storedRules: RuleFields[], draft: PermissionRuleDraft[]): RuleOp[] {
  const ops: RuleOp[] = [];
  const list = storedRules.map((rule, index) => ({ rule, key: `s${index}` }));
  const keyOf = (row: PermissionRuleDraft, position: number) =>
    row.origin !== undefined ? `s${row.origin}` : `d${position}`;
  const kept = new Set(draft.filter(row => row.origin !== undefined).map(row => `s${row.origin}`));
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (kept.has(list[index].key)) continue;
    ops.push({ command: "delete_permission_rule", request: { index, expected: list[index].rule } });
    list.splice(index, 1);
  }
  draft.forEach((row, position) => {
    if (row.origin === undefined) return;
    const index = list.findIndex(entry => entry.key === keyOf(row, position));
    const next = fieldsOfDraft(row);
    if (index < 0 || sameRule(list[index].rule, next)) return;
    ops.push({ command: "upsert_permission_rule", request: { index, expected: list[index].rule, rule: next } });
    list[index] = { rule: next, key: list[index].key };
  });
  draft.forEach((row, position) => {
    if (row.origin !== undefined) return;
    const next = fieldsOfDraft(row);
    ops.push({ command: "upsert_permission_rule", request: { rule: next } });
    list.push({ rule: next, key: keyOf(row, position) });
  });
  draft.forEach((row, position) => {
    const index = list.findIndex(entry => entry.key === keyOf(row, position));
    if (index < 0 || index === position) return;
    ops.push({ command: "upsert_permission_rule", request: { index, expected: list[index].rule, moveTo: position } });
    const [moved] = list.splice(index, 1);
    list.splice(position, 0, moved);
  });
  return ops;
}

/**
 * Saves the rule list in the order it is drawn — order matters to the host, the
 * last matching rule decides — as the rule intents `planRuleOps` lists. The host
 * validates each rule; the first refusal stops the save and is shown.
 */
export async function saveRuleDraft(): Promise<void> {
  const draft = ruleDraft();
  if (!draft) return;
  const storedRules = permissionRules().map(rule => ({ action: rule.action, resource: rule.resource, effect: rule.effect }));
  const ops = planRuleOps(storedRules, draft);
  await runStep(async () => {
    for (const op of ops) {
      const ok = await runPolicyIntent(op.command, op.request, "", text => rulesNotice.set(text));
      if (!ok) return;
    }
    const count = permissionRuleCount();
    rulesNotice.set(`Saved ${count} rule${count === 1 ? "" : "s"}`);
    ruleDraft.set(null);
  });
}

/**
 * Writes one automatic approval change. The mode owns `approval.strategy`, so an
 * edit here never turns automatic approval on or off by itself; the host bounds
 * the timeout and validates the model choice.
 */
export async function saveApproval(change: Partial<ApprovalSettings>): Promise<void> {
  const request: Record<string, unknown> = {};
  if (change.modelKind !== undefined) request.modelKind = change.modelKind;
  if (change.chatModelId !== undefined) request.chatModelId = change.chatModelId;
  if (change.timeoutSeconds !== undefined) request.timeoutSeconds = Math.round(change.timeoutSeconds);
  if (change.onAsk !== undefined) request.onAsk = change.onAsk;
  if (change.onError !== undefined) request.onError = change.onError;
  await runStep(async () => {
    // The controls show what was stored; only a refusal needs words.
    await runPolicyIntent("set_approval_settings", request, "", text => approvalNotice.set(text));
  });
}

/** Writes the decision model's name and endpoint as the two leaves the host stores. */
export async function saveDecisionModel(modelName: string, endpoint: string): Promise<void> {
  await runStep(async () => {
    try {
      const name = modelName.trim();
      if (name) await setConfig("ai.decision_model.model_name", name);
      await setConfig("ai.decision_model.endpoint", endpoint.trim());
      await loadDecisionModel();
      approvalNotice.set("Saved the decision model");
    } catch (error) {
      approvalNotice.set(error instanceof Error ? error.message : String(error));
    }
  });
}

export async function saveDecisionCredential(secret: string): Promise<void> {
  const value = secret.trim();
  if (!value) {
    approvalNotice.set("A key is needed for the decision model");
    return;
  }
  await runStep(async () => {
    try {
      const status = await invokeCommand<{ configured?: boolean }>("save_decision_model_credential", {
        secret: value,
      });
      decisionCredential.set(status?.configured === true);
      approvalNotice.set("Saved the decision model key");
    } catch (error) {
      approvalNotice.set(error instanceof Error ? error.message : String(error));
    }
  });
}

export async function clearDecisionCredential(): Promise<void> {
  await runStep(async () => {
    try {
      const status = await invokeCommand<{ configured?: boolean }>("clear_decision_model_credential", {});
      decisionCredential.set(status?.configured === true);
      approvalNotice.set("Removed the decision model key");
    } catch (error) {
      approvalNotice.set(error instanceof Error ? error.message : String(error));
    }
  });
}

export function cancelFullAccess(): void {
  pendingFullAccess.set(false);
}

/** The composer switch a Desktop surface draws; this one keeps the setting. */
export async function setPermissionModeControl(visible: boolean): Promise<void> {
  const device = fleetDeviceContext();
  await runStep(async () => {
    try {
      await setConfig("app.flow_chat.show_permission_mode_control", visible, { target: device });
      if (device !== fleetDeviceContext()) return;
      visibilityWrite++;
      permissionModeControl.set(visible);
      permissionsNotice.set(tr(visible
        ? "settings.permissions.composerSwitchEnabledNotice"
        : "settings.permissions.composerSwitchDisabledNotice"));
    } catch (error) {
      if (device === fleetDeviceContext()) permissionsNotice.set(errorText(error));
    }
  });
}
