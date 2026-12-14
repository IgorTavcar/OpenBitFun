import { TabGroup } from "../ui/TabGroup";
import { ResourceList, ResourceRow, ResourceSkeleton } from "../ui/ResourceList";
import { computed, effect, lifecycle, Scroll, signal, Text, untracked, View } from "nsh";
import {
  agentKindFilter,
  agentInspectorScopeCurrent,
  agentSearchQuery,
  agentSourceFilter,
  agentsCatalogError,
  agentsLoadedKey,
  agentsLoading,
  agentsNotice,
  allCatalogAgents,
  availableModes,
  builderDraft,
  POOL_TOKEN_PREFIX,
  parentSubagents,
  parentSubagentsError,
  parentSubagentsFor,
  parentSubagentsLoading,
  parentSubagentsSaving,
  parentSubagentsScopeCurrent,
  loadParentSubagents,
  saveParentSubagentSelection,
  modeSkills,
  modeSkillsError,
  modeSkillsFor,
  modeSkillsLoading,
  modeSkillsSaving,
  modeSkillsScopeCurrent,
  loadModeSkills,
  resetModeSkills,
  saveModeSkillSelection,
  builderError,
  builderLoading,
  builderOpen,
  builderSaving,
  closeBuilder,
  deleteCatalogAgent,
  effectiveToolCountForAgent,
  filteredAgents,
  agentCanDelete,
  agentCanEdit,
  isCustomSource,
  isRemoteAgentWorkspace,
  loadAgentsCatalog,
  openAgentInspector,
  openCreateBotBuilder,
  reloadAgentsCatalog,
  resetProfileConfig,
  saveBuilderBot,
  saveProfileToolSelection,
  saveBuiltinSubagentModel,
  selectableToolNames,
  startThreadWithMode,
  toolCatalogError,
  updateBuilderDraft,
  type AgentCatalogItem,
  type AgentSource,
  type AgentSourceFilter,
} from "../agentsCatalogStore";
import { setToolSelection } from "../agentToolGroups";
import { formatCount, formatPlural } from "../format";
import { localizeHostError, tr } from "../i18n";
import { loadModels, modelOptionText, storedModels } from "../modelSettingsStore";
import { ensurePools, pools } from "../poolStore";
import { activeWorkspace, activeWorkspaceId, deviceContext } from "../state";
import {
  compactLayout,
  layout,
  palette,
  space,
  textLineHeight,
  textSize,
  textStyle,
} from "../theme";
import {
  LibraryActionButton,
  LibraryCard,
  LibraryFilterBar,
  LibraryModalDivider,
  LibraryModalField,
  LibraryModalToggleRow,
  LibraryRefreshButton,
  LibrarySectionCount,
  LibraryToolbar,
  libraryBodyStyle,
  libraryTouchStyle,
} from "./LibraryChrome";
import { AgentSkillGroups } from "./AgentSkillGroups";
import { AgentToolGroups } from "./AgentToolGroups";
import { AgentHarnessOverview } from "./AgentHarnessOverview";
import { ChoiceCheckbox } from "../ui/ChoiceIndicator";
import { Icon, type IconName } from "../ui/icons";
import type { MessageKey } from "../locales/en-US";
import { Spinner } from "../ui/motion";
import {
  InsetGroup,
  MoreMenu,
  StudioBody,
  StudioEmpty,
  StudioHeader,
  StudioSection,
  StudioToolbar,
  studioCompact,
  trackStudioWidth,
} from "../ui/studio";
import {
  FloatingNotice,
  ModalDialog,
  SelectDropdown,
  type DropdownMenuItem,
  type SelectDropdownOption,
} from "../ui/overlays";
import {
  Badge,
  Button,
  IconButton,
  InlineBanner,
  InlineConfirmBar,
  InputBox,
  SearchField,
  SegmentedTabs,
} from "../ui/primitives";

/** Strips simple inline Markdown emphasis (`**bold**`, `__bold__`, `` `code` ``) for plain-text summary lines. */
function plainDescriptionText(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function sourceOptions(): ReadonlyArray<SelectDropdownOption<AgentSourceFilter>> {
  return [
    { value: "all", label: tr("agents.allSources"), accessibilityLabel: "agent-scope-all" },
    { value: "builtin", label: tr("common.builtin"), accessibilityLabel: "agent-scope-builtin" },
    { value: "user", label: tr("common.user"), accessibilityLabel: "agent-scope-user" },
    { value: "project", label: tr("common.project"), accessibilityLabel: "agent-scope-project" },
    { value: "external", label: tr("common.external"), accessibilityLabel: "agent-scope-external" },
  ];
}

function sourceLabel(source: AgentSource): string {
  if (source === "builtin") return tr("common.builtin");
  if (source === "user") return tr("common.user");
  if (source === "project") return tr("common.project");
  return tr("common.external");
}

function cardBadgeLabel(item: AgentCatalogItem): string {
  if (item.kind === "subagent") return tr("agents.subagent");
  if (item.source === "builtin") return tr("common.builtin");
  if (item.source === "external") return tr("common.external");
  return tr("common.custom");
}

function distinctSubtitle(item: AgentCatalogItem): string {
  return item.externalProviderLabel || "";
}

function builderTitle(): string {
  const draft = builderDraft();
  if (draft.mode === "create") return tr("agents.createBot");
  if (draft.mode === "edit-custom") {
    const name = draft.name || draft.id;
    return draft.kind === "mode"
      ? tr("agents.editPrimaryTitle", { name })
      : tr("agents.editSubagentTitle", { name });
  }
  if (draft.mode === "configure-profile") {
    return tr("agents.configureProfileTitle", { name: draft.name });
  }
  if (draft.mode === "configure-subagent") {
    return tr("agents.configureSubagentTitle", { name: draft.name });
  }
  return tr("agents.inspectBotTitle", { name: draft.name });
}

function builderSubtitle(): string | undefined {
  const draft = builderDraft();
  return draft.path || undefined;
}

function botSummaryLine(item: AgentCatalogItem): string {
  const count = effectiveToolCountForAgent(item);
  const parts: string[] = [];
  parts.push(formatPlural(count, "agents.toolCountOne", "agents.toolCountOther"));
  parts.push(
    item.model
      ? tr("sessions.modelLabel", { name: item.model })
      : tr("agents.inheritModel"),
  );
  if (item.kind === "subagent" && item.source !== "builtin") {
    parts.push(sourceLabel(item.source));
  }
  if (item.isReadonly) parts.push(tr("common.readonly"));
  return parts.join(" · ");
}

const hasActiveFilter = computed(
  () => agentKindFilter() !== "all" || agentSourceFilter() !== "all" || agentSearchQuery().trim().length > 0,
);

function resetCatalogFilters(): void {
  agentKindFilter.set("all");
  agentSourceFilter.set("all");
  agentSearchQuery.set("");
}

function cardMetaLine(item: AgentCatalogItem): string {
  return [cardBadgeLabel(item), distinctSubtitle(item)].filter(Boolean).join(" · ");
}

function botMenuItems(item: AgentCatalogItem): DropdownMenuItem[] {
  const open = () => {
    void openAgentInspector(item);
  };
  const remote = !agentCanEdit(item);
  const items: DropdownMenuItem[] = isCustomSource(item.source)
    ? [
        {
          id: "edit",
          label: remote ? tr("agents.inspectBot") : tr("agents.editBot"),
          hint: remote ? tr("agents.remoteReadonlyHint") : tr("agents.editBotHint"),
          icon: remote ? "eye" : "edit",
          accessibilityLabel: `agent-menu-edit-${item.id}`,
          onSelect: open,
        },
      ]
    : [
        {
          id: "configure",
          label: item.source === "external" ? tr("agents.inspectBot") : tr("agents.configureTools"),
          icon: item.source === "external" ? "eye" : "sliders",
          accessibilityLabel: `agent-menu-configure-${item.id}`,
          onSelect: open,
        },
      ];
  if (isCustomSource(item.source)) {
    items.push({
      id: "delete",
      label: tr("common.delete"),
      icon: "trash",
      danger: true,
      separator: true,
      confirmDelete: true,
      confirmAccessibilityLabel: "agent-delete-confirm",
      cancelAccessibilityLabel: "agent-delete-cancel",
      disabled: !agentCanDelete(item),
      accessibilityLabel: `agent-menu-delete-${item.id}`,
      onSelect: () => void deleteCatalogAgent(item),
    });
  }
  return items;
}

function AgentRow(props: { item: AgentCatalogItem }) {
  const description = () => plainDescriptionText(props.item.description) || tr("common.noDescription");
  return (
    <ResourceRow
      title={props.item.name}
      leading={<Icon name={props.item.kind === "subagent" ? "sparkles" : "agent"} size={space.lg} color={palette().textSecondary} />}
      metadata={<Text style={{ ...textStyle("caption"), numberOfLines: 1, flexShrink: 1,
        textOverflow: "ellipsis" }}>{cardMetaLine(props.item)}</Text>}
      description={description()}
      detail={botSummaryLine(props.item)}
      testID={`agent-configure-${props.item.id}`}
      onOpen={() => void openAgentInspector(props.item)}
      actions={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <If when={props.item.kind === "mode"}>
            <IconButton
              icon="message-circle"
              tooltip={tr("agents.startThread")}
              accessibilityLabel={`agent-start-thread-${props.item.id}`}
              size={compactLayout() ? "lg" : "sm"}
              boxSize={compactLayout() ? layout.touchTarget : undefined}
              onPress={() => startThreadWithMode(props.item.id)}
            />
          </If>
          <MoreMenu
            size="xs"
            accessibilityLabel={`agent-actions-${props.item.id}`}
            tooltip={tr("agents.botActions")}
            items={botMenuItems(props.item)}
          />
        </View>
      }
    />
  );
}

type AgentCapability = "tools" | "skills" | "subagents";

const capabilityCopy = {
  tools: {
    title: "agents.toolsTitle", description: "agents.toolPermissionsSubtitle",
    discard: "agents.toolsDiscardConfirm", icon: "wrench", id: "profile",
  },
  skills: {
    title: "agents.modeSkillsTitle", description: "agents.modeSkillsHint",
    discard: "agents.modeSkillsDiscardConfirm", icon: "sparkles", id: "mode-skills",
  },
  subagents: {
    title: "agents.parentSubagentsTitle", description: "agents.parentSubagentsHint",
    discard: "agents.subagentsDiscardConfirm", icon: "agent", id: "mode-subagents",
  },
} as const satisfies Record<AgentCapability, {
  title: MessageKey;
  description: MessageKey;
  discard: MessageKey;
  icon: IconName;
  id: string;
}>;

function capabilityAvailable(capability: AgentCapability): boolean {
  const draft = builderDraft();
  if (draft.kind !== "mode" || !agentInspectorScopeCurrent()) return false;
  if (capability === "tools") return draft.mode === "configure-profile";
  if (draft.mode !== "configure-profile" && draft.mode !== "edit-custom") return false;
  return capability === "skills"
    ? modeSkillsFor() === draft.id && modeSkillsScopeCurrent()
    : parentSubagentsFor() === draft.id && parentSubagentsScopeCurrent();
}

function savedCapabilitySelection(capability: AgentCapability): readonly string[] {
  if (capability === "tools") return builderDraft().tools;
  if (capability === "skills") return modeSkills().filter(skill => skill.effectiveEnabled).map(skill => skill.key);
  return parentSubagents().filter(agent => agent.effectiveEnabled).map(agent => agent.id);
}

function capabilityAvailableCount(capability: AgentCapability): number {
  if (capability === "tools") return selectableToolNames().length;
  if (capability === "skills") return modeSkills().length;
  return parentSubagents().length;
}

function capabilityLoading(capability: AgentCapability): boolean {
  if (capability === "tools") return agentsLoading();
  return capability === "skills" ? modeSkillsLoading() : parentSubagentsLoading();
}

function capabilityError(capability: AgentCapability): string | null {
  if (capability === "tools") return toolCatalogError();
  return capability === "skills" ? modeSkillsError() : parentSubagentsError();
}

function AgentBuilderModal() {
  const capability = signal<AgentCapability | null>(null);
  const selectionDraft = signal<ReadonlyMap<string, boolean> | null>(null);
  const discardTarget = signal<"back" | "close" | null>(null);
  const inCapability = () => capability() !== null;
  const copy = () => capabilityCopy[capability() ?? "skills"];
  const saving = () => builderSaving() || modeSkillsSaving() || parentSubagentsSaving();
  const busy = () => saving() || capabilityLoading(capability() ?? "skills");
  const canManageCapability = (active: AgentCapability | null) => {
    if (!active || isRemoteAgentWorkspace()) return false;
    if (active === "tools") return !toolCatalogError() && selectableToolNames().length > 0;
    if (active === "skills") return modeSkills().some(skill => skill.globallyEnabled);
    return parentSubagents().some(agent => agent.source !== "external");
  };
  const canManage = () => !busy() && canManageCapability(capability());
  const editing = () => selectionDraft() !== null;
  const hasUnsavedCapability = () => Boolean(selectionDraft()?.size);

  const leaveCapability = () => {
    selectionDraft.set(null);
    discardTarget.set(null);
    capability.set(null);
  };
  const openCapability = (next: AgentCapability) => {
    discardTarget.set(null);
    capability.set(next);
    // Open directly into interactive checkboxes when writable (no useless intermediate read-only screen).
    selectionDraft.set(canManageCapability(next) ? new Map() : null);
  };
  const backFromCapability = () => {
    if (saving()) return;
    if (hasUnsavedCapability()) discardTarget.set("back");
    else leaveCapability();
  };
  const handleClose = () => {
    if (saving()) return;
    if (inCapability() && hasUnsavedCapability()) {
      discardTarget.set("close");
      return;
    }
    leaveCapability();
    closeBuilder();
  };
  const stage = (keys: readonly string[], enabled: boolean) => {
    const active = capability();
    const draft = selectionDraft();
    if (!active || !draft || !canManage() || !capabilityAvailable(active)) return;
    const changes = new Map(draft);
    const selected = new Set(savedCapabilitySelection(active));
    for (const key of keys) {
      if (selected.has(key) === enabled) changes.delete(key);
      else changes.set(key, enabled);
    }
    selectionDraft.set(changes);
  };
  const save = async () => {
    const active = capability();
    const draft = selectionDraft();
    if (!active || !draft?.size || busy() || !capabilityAvailable(active)) return;
    if (active === "subagents") {
      const remaining = await saveParentSubagentSelection(builderDraft().id, draft);
      if (remaining && selectionDraft() === draft) {
        selectionDraft.set(remaining.size ? remaining : new Map());
      }
      return;
    }
    const saved = active === "skills"
      ? await saveModeSkillSelection(builderDraft().id, draft)
      : await saveProfileToolSelection(draft);
    if (saved && selectionDraft() === draft) {
      selectionDraft.set(new Map());
    }
  };
  const subagentDefaults = () => parentSubagents()
    .filter(agent => agent.source !== "external" && agent.defaultEnabled !== undefined && agent.defaultEnabled !== agent.effectiveEnabled);
  const reset = async () => {
    const active = capability();
    if (!active || busy() || !capabilityAvailable(active) || isRemoteAgentWorkspace()) return;
    if (active === "tools") {
      await resetProfileConfig();
      if (capability() === active) selectionDraft.set(new Map());
    } else if (active === "skills") {
      await resetModeSkills(builderDraft().id);
      if (capability() === active) selectionDraft.set(new Map());
    } else {
      const changes = new Map(subagentDefaults().map(agent => [agent.id, agent.defaultEnabled === true]));
      const remaining = await saveParentSubagentSelection(builderDraft().id, changes);
      if (capability() === active) selectionDraft.set(remaining?.size ? remaining : new Map());
    }
  };

  effect(() => {
    const active = capability();
    if (!builderOpen()) {
      untracked(leaveCapability);
    } else if (!agentInspectorScopeCurrent()) {
      untracked(() => { leaveCapability(); closeBuilder(); });
    } else if (active && !capabilityAvailable(active)) {
      untracked(leaveCapability);
    } else if (active && !capabilityLoading(active) && canManageCapability(active) && untracked(selectionDraft) === null) {
      untracked(() => selectionDraft.set(new Map()));
    }
  });

  const editableRootMode = () => {
    const mode = builderDraft().mode;
    return mode === "create" || mode === "edit-custom" || mode === "configure-subagent";
  };

  const hasFooter = () => {
    if (inCapability()) return Boolean(discardTarget()) || editing();
    return editableRootMode();
  };

  const submitCurrent = () => {
    if (inCapability()) {
      if (hasUnsavedCapability() && !busy()) void save();
      return;
    }
    const mode = builderDraft().mode;
    if ((mode === "create" || mode === "edit-custom") && !builderSaving() && !builderLoading()) {
      void saveBuilderBot();
    } else if (mode === "configure-subagent" && !builderSaving()) {
      void saveBuiltinSubagentModel();
    }
  };

  const showScopeSwitcher = () =>
    builderDraft().mode === "create" && builderDraft().kind === "subagent" && Boolean(activeWorkspaceId());

  return (
    <ModalDialog
      open={builderOpen()}
      title={inCapability() ? tr(copy().title) : builderTitle()}
      subtitle={inCapability() ? undefined : builderSubtitle()}
      leading={
        inCapability() ? (
          <IconButton
            icon="arrow-left"
            size="sm"
            disabled={saving()}
            tooltip={tr("common.back")}
            accessibilityLabel={`${copy().id}-back`}
            style={libraryTouchStyle(true)}
            onPress={backFromCapability}
          />
        ) : undefined
      }
      size="lg"
      keepOpenOnBackdrop={inCapability() && hasUnsavedCapability()}
      accessibilityLabel="agent-builder-dialog"
      onClose={handleClose}
      onSubmit={editableRootMode() || inCapability() ? submitCurrent : undefined}
      footer={
        hasFooter() ? (
          <If
            when={inCapability()}
            else={
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Button
                  label={tr("common.cancel")}
                  variant="ghost"
                  size="sm"
                  accessibilityLabel="agent-builder-close"
                  onPress={handleClose}
                />
                <If when={builderDraft().mode === "create" || builderDraft().mode === "edit-custom"}>
                  <Button
                    label={
                      builderSaving()
                        ? tr("common.saving")
                        : builderDraft().mode === "create"
                          ? tr("agents.createBot")
                          : tr("common.saveChanges")
                    }
                    variant="primary"
                    size="sm"
                    pill={false}
                    loading={builderSaving()}
                    disabled={builderSaving() || builderLoading()}
                    accessibilityLabel="builder-save"
                    onPress={() => void saveBuilderBot()}
                  />
                </If>
                <If when={builderDraft().mode === "configure-subagent"}>
                  <Button
                    label={builderSaving() ? tr("common.saving") : tr("agents.saveSubagentConfig")}
                    variant="primary"
                    size="sm"
                    pill={false}
                    loading={builderSaving()}
                    disabled={builderSaving()}
                    accessibilityLabel="subagent-config-save"
                    onPress={() => void saveBuiltinSubagentModel()}
                  />
                </If>
              </View>
            }
          >
            <If
              when={Boolean(discardTarget())}
              else={
                <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                  <Button
                    label={tr("common.resetDefaults")}
                    variant="ghost"
                    size="sm"
                    accessibilityLabel={`${copy().id}-reset`}
                    disabled={
                      busy() ||
                      isRemoteAgentWorkspace() ||
                      (capability() === "tools" && Boolean(toolCatalogError())) ||
                      (capability() === "subagents" && subagentDefaults().length === 0)
                    }
                    onPress={() => void reset()}
                  />
                  <Button
                    label={tr("common.saveChanges")}
                    variant="primary"
                    size="sm"
                    pill={false}
                    accessibilityLabel={`${copy().id}-save`}
                    loading={saving()}
                    disabled={busy() || !hasUnsavedCapability()}
                    onPress={() => void save()}
                  />
                </View>
              }
            >
              <InlineConfirmBar
                message={tr(copy().discard)}
                danger
                confirmLabel={tr("common.discardChanges")}
                cancelLabel={tr("common.cancel")}
                onConfirm={() => {
                  const target = discardTarget();
                  leaveCapability();
                  if (target === "close") closeBuilder();
                }}
                onCancel={() => discardTarget.set(null)}
              />
            </If>
          </If>
        ) : undefined
      }
    >
      <If
        when={inCapability()}
        else={
          <View style={{ gap: space.lg }}>
            <If when={builderLoading()}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Spinner size={14} />
                <Text style={textStyle("caption")}>{tr("agents.loadingDefinition")}</Text>
              </View>
            </If>

            <If when={builderError() ?? ""}>
              {err => <FloatingNotice tone="danger" message={localizeHostError(err())} />}
            </If>

            {/* Create / Edit Custom Agent — flat, clean fields without nested bordered cards */}
            <If when={builderDraft().mode === "create" || builderDraft().mode === "edit-custom"}>
              <View style={{ gap: space.lg }}>
                <If when={builderDraft().mode === "create"}>
                  <View style={{ gap: space.md }}>
                    <LibraryModalField label={tr("agents.botKind")}>
                      <SegmentedTabs
                        size="md"
                        fill
                        options={[
                          { value: "mode", label: tr("agents.primaryAgent"), accessibilityLabel: "builder-kind-mode" },
                          { value: "subagent", label: tr("agents.subagent"), accessibilityLabel: "builder-kind-subagent" },
                        ]}
                        value={builderDraft().kind}
                        onChange={next => {
                          updateBuilderDraft({
                            kind: next,
                            readonly: next === "subagent",
                            level: next === "mode" ? "user" : builderDraft().level,
                          });
                        }}
                      />
                    </LibraryModalField>

                    <If when={showScopeSwitcher()}>
                      <LibraryModalField label={tr("agents.scope")}>
                        <SegmentedTabs
                          size="md"
                          fill
                          options={[
                            { value: "user", label: tr("common.user"), accessibilityLabel: "builder-level-user" },
                            { value: "project", label: tr("common.project"), accessibilityLabel: "builder-level-project" },
                          ]}
                          value={builderDraft().level}
                          onChange={next => updateBuilderDraft({ level: next })}
                        />
                      </LibraryModalField>
                    </If>

                    <LibraryModalField label={tr("agents.botId")}>
                      <InputBox
                        size="md"
                        variant="soft"
                        value={builderDraft().id}
                        placeholder={tr("agents.botIdPlaceholder")}
                        accessibilityLabel="builder-id-input"
                        onChange={id => updateBuilderDraft({ id })}
                      />
                    </LibraryModalField>
                  </View>
                  <LibraryModalDivider />
                </If>

                <View style={{ gap: space.md }}>
                  <LibraryModalField label={tr("common.name")}>
                    <InputBox
                      size="md"
                      variant="soft"
                      value={builderDraft().name}
                      placeholder={tr(builderDraft().mode === "create"
                        ? "agents.createDisplayNamePlaceholder"
                        : "agents.displayNamePlaceholder")}
                      accessibilityLabel="builder-name-input"
                      onChange={name => updateBuilderDraft({ name })}
                    />
                  </LibraryModalField>
                  <LibraryModalField label={tr("common.description")}>
                    <InputBox
                      size="md"
                      variant="soft"
                      value={builderDraft().description}
                      placeholder={tr("agents.descriptionPlaceholder")}
                      accessibilityLabel="builder-description-input"
                      onChange={description => updateBuilderDraft({ description })}
                    />
                  </LibraryModalField>
                  <If when={builderDraft().kind === "subagent"}>
                    <SubagentModelField />
                  </If>
                  <LibraryModalField label={tr("agents.systemPrompt")}>
                    <InputBox
                      variant="soft"
                      multiline
                      minHeight={96}
                      value={builderDraft().prompt}
                      placeholder={tr("agents.systemPromptPlaceholder")}
                      accessibilityLabel="builder-prompt-input"
                      onChange={prompt => updateBuilderDraft({ prompt })}
                    />
                  </LibraryModalField>
                </View>

                <LibraryModalDivider />

                <LibraryModalToggleRow
                  label={tr("agents.readonlyTools")}
                  description={tr("agents.readonlyToolsHint")}
                  value={builderDraft().readonly}
                  accessibilityLabel="builder-readonly-toggle"
                  onChange={next => updateBuilderDraft({ readonly: next })}
                />

                <AgentCapabilityCards onOpen={openCapability} />

                <LibraryModalDivider />

                <AgentToolGroups
                  tools={builderDraft().tools}
                  editing
                  disabled={builderSaving() || builderLoading() || agentsLoading() || Boolean(toolCatalogError())}
                  onChange={(names, enabled) => updateBuilderDraft({ tools: setToolSelection(builderDraft().tools, names, enabled) })}
                />
              </View>
            </If>

            {/* Built-in Profile Overview — crisp summary + direct-entry capability cards */}
            <If when={builderDraft().mode === "configure-profile"}>
              <View style={{ gap: space.lg }}>
                <View style={{ gap: space.xs }}>
                  <Text style={textStyle("smallBody", { color: palette().textSecondary })}>
                    {builderDraft().description || tr("agents.builtinProfileDesc")}
                  </Text>
                  <Text style={textStyle("caption", { color: palette().textMuted })}>
                    {[
                      tr("common.builtin"),
                      builderDraft().readonly ? tr("common.readonly") : tr("common.readWrite"),
                      builderDraft().id,
                    ].join(" · ")}
                  </Text>
                </View>

                <AgentCapabilityCards onOpen={openCapability} />
              </View>
            </If>

            {/* Built-in Subagent Config — flat clean form */}
            <If when={builderDraft().mode === "configure-subagent"}>
              <View style={{ gap: space.lg }}>
                <Text style={textStyle("smallBody", { color: palette().textSecondary })}>
                  {builderDraft().description || tr("agents.builtinSubagentDesc")}
                </Text>

                <SubagentModelField includePools />

                <LibraryModalDivider />

                <LibraryModalField
                  label={tr("agents.defaultToolsTitle", { count: formatCount(builderDraft().tools.length) })}
                >
                  <ToolListText empty={tr("agents.noDefaultTools")} />
                </LibraryModalField>
              </View>
            </If>

            {/* External / Read-only Agent Inspector */}
            <If when={builderDraft().mode === "inspect-external"}>
              <View style={{ gap: space.md }}>
                <View style={{ gap: space.xs }}>
                  <Text style={textStyle("smallBody", { color: palette().textSecondary })}>
                    {builderDraft().description || tr("agents.externalAgentDesc")}
                  </Text>
                  <Text style={textStyle("caption", { color: palette().textMuted })}>
                    {`${sourceLabel(builderDraft().source)} · ${tr("agents.readonlyNotice")}`}
                  </Text>
                </View>
                <LibraryModalDivider />
                <LibraryModalField label={tr("agents.toolsTitle")}>
                  <ToolListText empty={tr("agents.noToolBindings")} />
                </LibraryModalField>
              </View>
            </If>
          </View>
        }
      >
        <If when={capability() === "tools"}>
          <View style={{ gap: space.md }}>
            <If when={builderError()}>{error => <FloatingNotice tone="danger" message={localizeHostError(error())} />}</If>
            <AgentToolGroups
              tools={builderDraft().tools}
              changes={selectionDraft() ?? undefined}
              editing={editing()}
              disabled={busy()}
              hideHeader
              onChange={stage}
            />
          </View>
        </If>
        <If when={capability() === "skills"}>
          <ModeSkillsPanel changes={selectionDraft() ?? undefined} onChange={stage} />
        </If>
        <If when={capability() === "subagents"}>
          <ParentSubagentsPanel changes={selectionDraft() ?? undefined} disabled={busy()} onChange={stage} />
        </If>
      </If>
    </ModalDialog>
  );
}

/** The draft's tools as one quiet, selectable line instead of a wall of badges. */
function ToolListText(props: { empty: string }) {
  return (
    <Text
      style={{
        minWidth: 0,
        color: builderDraft().tools.length > 0 ? palette().textSecondary : palette().textMuted,
        fontSize: textSize(13),
        lineHeight: textLineHeight(13, 1.55),
        userSelect: "text",
      }}
    >
      {builderDraft().tools.length > 0 ? builderDraft().tools.join(" · ") : props.empty}
    </Text>
  );
}

function AgentCapabilityCards(props: { onOpen: (capability: AgentCapability) => void }) {
  const cards = computed(() => (["tools", "skills", "subagents"] as const).filter(capabilityAvailable));
  const narrow = signal(compactLayout());
  return (
    <If when={cards().length > 0}>
      <View
        role="group"
        style={{
          display: "grid",
          minWidth: 0,
          gap: space.md,
          gridTemplateColumns: narrow() ? "minmax(0, 1fr)" : "repeat(2, minmax(0, 1fr))",
        }}
        onLayout={event => narrow.set(event.bounds.size.width <= 460)}
      >
        <Each of={cards()} key={card => card}>
          {(card, index) => {
            const copy = () => capabilityCopy[card()];
            const lastOddCard = () => !narrow() && cards().length % 2 === 1 && index() === cards().length - 1;
            return (
              <LibraryCard
                label={tr(copy().title)}
                description={tr(copy().description)}
                style={{ minHeight: 96, gridColumn: lastOddCard() ? "1 / 3" : undefined }}
                testID={`agent-capability-${card()}`}
                onOpen={() => props.onOpen(card())}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Icon name={copy().icon} size={15} color={palette().textSecondary} />
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      color: palette().text,
                      fontSize: textSize(14),
                      fontWeight: "600",
                      lineHeight: textLineHeight(14, 1.35),
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {tr(copy().title)}
                  </Text>
                  <If when={!capabilityLoading(card()) && !capabilityError(card())}>
                    <Text style={textStyle("caption", { tabular: true })}>
                      {formatCount(savedCapabilitySelection(card()).length)}/{formatCount(capabilityAvailableCount(card()))}
                    </Text>
                  </If>
                  <Icon name="chevron-right" size={13} color={palette().textMuted} />
                </View>
                <Text style={{ ...textStyle("caption", { color: palette().textSecondary }), flexGrow: 1 }}>
                  {tr(copy().description)}
                </Text>
              </LibraryCard>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

function CapabilitySelection(props: { entries: ReadonlyArray<{ id: string; label: string }> }) {
  return (
    <If when={props.entries.length > 0} else={<Text style={textStyle("caption")}>{tr("common.none")}</Text>}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        <Each of={props.entries} key={entry => entry.id}>{entry => <Badge label={entry().label} tone="neutral" />}</Each>
      </View>
    </If>
  );
}

function ModeSkillsPanel(props: {
  changes?: ReadonlyMap<string, boolean>;
  onChange: (keys: readonly string[], enabled: boolean) => void;
}) {
  return (
    <View style={{ gap: space.md }}>
      <If when={modeSkillsError()}>
        {err => (
          <FloatingNotice tone="danger" message={localizeHostError(err())}
            actionLabel={!modeSkills().length ? tr("common.retry") : undefined}
            onAction={!modeSkills().length ? () => void loadModeSkills(builderDraft().id) : undefined} />
        )}
      </If>
      <If when={modeSkillsLoading() && !modeSkills().length}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Spinner size={14} />
          <Text style={textStyle("caption")}>{tr("common.loading")}</Text>
        </View>
      </If>
      <If when={!modeSkillsLoading() && !modeSkills().length && !modeSkillsError()}>
        <Text style={textStyle("caption")}>{tr("agents.modeSkillsEmpty")}</Text>
      </If>
      <If when={modeSkills().length > 0}>
        <AgentSkillGroups
          skills={modeSkills()}
          changes={props.changes}
          disabled={modeSkillsSaving() || modeSkillsLoading() || isRemoteAgentWorkspace()}
          onChange={props.onChange}
        />
      </If>
    </View>
  );
}

function ParentSubagentsPanel(props: {
  changes?: ReadonlyMap<string, boolean>;
  disabled: boolean;
  onChange: (keys: readonly string[], enabled: boolean) => void;
}) {
  const rowLabel = (agent: AgentCatalogItem) => agent.source === "external"
    ? `${agent.name} · ${tr("common.external")}`
    : agent.name;
  const selected = () => parentSubagents().filter(agent => agent.effectiveEnabled)
    .map(agent => ({ id: agent.uid, label: rowLabel(agent) }));
  return (
    <View style={{ gap: space.md }}>
      <If when={parentSubagentsError()}>
        {error => (
          <FloatingNotice tone="danger" message={localizeHostError(error())}
            actionLabel={!parentSubagents().length && !props.changes ? tr("common.retry") : undefined}
            onAction={!parentSubagents().length && !props.changes ? () => void loadParentSubagents(builderDraft().id) : undefined} />
        )}
      </If>
      <If when={parentSubagentsLoading() && !parentSubagents().length}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Spinner size={14} />
          <Text style={textStyle("caption")}>{tr("common.loading")}</Text>
        </View>
      </If>
      <If when={!parentSubagentsLoading() && !parentSubagents().length && !parentSubagentsError()}>
        <Text style={textStyle("caption")}>{tr("agents.parentSubagentsEmpty")}</Text>
      </If>
      <If when={parentSubagents().length > 0}>
        <If when={props.changes} else={<CapabilitySelection entries={selected()} />}>
          <InsetGroup>
            <Each of={parentSubagents()} key={item => item.uid}>
              {(item, index) => (
                <ChoiceCheckbox
                  checked={props.changes?.get(item().id) ?? item().effectiveEnabled}
                  disabled={props.disabled || item().source === "external"}
                  accessibilityLabel={rowLabel(item())}
                  testID={`parent-subagent-${item().id}`}
                  style={{
                    minHeight: compactLayout() ? layout.touchTarget : 44,
                    paddingVertical: space.sm,
                    paddingHorizontal: space.md,
                    borderTopWidth: index() > 0 ? 1 : 0,
                    borderColor: palette().borderSubtle,
                  }}
                  onChange={enabled => props.onChange([item().id], enabled)}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
                    <Text style={{ ...textStyle("label"), fontWeight: "500" }}>{rowLabel(item())}</Text>
                    <Text style={{ ...textStyle("caption"), numberOfLines: 1, textOverflow: "ellipsis" }}>
                      {plainDescriptionText(item().description) || item().id}
                    </Text>
                  </View>
                </ChoiceCheckbox>
              )}
            </Each>
          </InsetGroup>
        </If>
      </If>
    </View>
  );
}

function SubagentModelField(props: { includePools?: boolean }) {
  return (
    <LibraryModalField label={tr("agents.modelOverride")}>
      <SelectDropdown
        size="md"
        fullWidth
        searchable
        options={subagentModelOptions(props.includePools === true)}
        value={builderDraft().model}
        disabled={builderLoading() || builderSaving()}
        accessibilityLabel="subagent-model-select"
        onChange={model => updateBuilderDraft({ model })}
      />
    </LibraryModalField>
  );
}

function subagentModelOptions(includePools: boolean): SelectDropdownOption<string>[] {
  const options: SelectDropdownOption<string>[] = [
    { value: "", label: tr("agents.modelDefault"), accessibilityLabel: "subagent-model-default" },
    { value: "inherit", label: tr("agents.modelInherit"), accessibilityLabel: "subagent-model-inherit" },
    { value: "primary", label: tr("agents.modelPrimary"), accessibilityLabel: "subagent-model-primary" },
    { value: "fast", label: tr("agents.modelFast"), accessibilityLabel: "subagent-model-fast" },
  ];
  for (const model of storedModels()) {
    if (!model.id || model.enabled === false) continue;
    options.push({
      value: model.id,
      label: modelOptionText(model),
      accessibilityLabel: `subagent-model-${model.id}`,
    });
  }
  if (includePools) {
    for (const pool of pools()) {
      options.push({
        value: `${POOL_TOKEN_PREFIX}${pool.id}`,
        label: tr("agents.modelPool", { name: pool.name }),
        icon: "layers",
        accessibilityLabel: `subagent-model-pool-${pool.id}`,
      });
    }
  }
  const current = builderDraft().model.trim();
  if (current && !options.some(option => option.value === current)) {
    options.push({ value: current, label: current });
  }
  return options;
}

const filteredModeAgents = computed(() => filteredAgents().filter(item => item.kind === "mode"));
const filteredSubagentAgents = computed(() => filteredAgents().filter(item => item.kind === "subagent"));

export function AgentsScene(props: { embedded?: boolean }) {
  effect(() => {
    deviceContext();
    untracked(() => {
      void loadModels();
      ensurePools();
    });
  });
  let enteredScene = false;
  effect(() => {
    const device = deviceContext();
    const workspace = activeWorkspace();
    const key = `${device || "local"}:${workspace?.id ?? "none"}:${workspace?.rootPath ?? ""}`;
    if (!enteredScene || untracked(() => agentsLoadedKey()) !== key) {
      enteredScene = true;
      void loadAgentsCatalog(key);
    }
  });
  let lastLifecycle = untracked(() => lifecycle());
  effect(() => {
    const state = lifecycle();
    const regained = state === "active" && lastLifecycle !== "active";
    lastLifecycle = state;
    if (!regained) return;
    const device = untracked(() => deviceContext());
    const workspace = untracked(() => activeWorkspace());
    const key = `${device || "local"}:${workspace?.id ?? "none"}:${workspace?.rootPath ?? ""}`;
    void loadAgentsCatalog(key);
  });

  const openCreate = () => {
    openCreateBotBuilder("mode");
  };
  const harnessGalleryOpen = signal(false);

  const kindTabs = () => (
    <TabGroup
      wrap
      size="sm"
      items={[
        { value: "all", label: tr("common.all"), accessibilityLabel: "agents-tab-all" },
        { value: "mode", label: tr(compactLayout() ? "agents.tabPrimaryShort" : "agents.tabPrimary"), accessibilityLabel: "agents-tab-mode" },
        { value: "subagent", label: tr("agents.subagents"), accessibilityLabel: "agents-tab-subagent" },
      ]}
      value={agentKindFilter()}
      onChange={next => agentKindFilter.set(next)}
    />
  );

  const filterControls = () => (
    <>
      <SearchField
        surface="filter"
        size="sm"
        pill={false}
        value={agentSearchQuery()}
        placeholder={tr(compactLayout() ? "common.search" : "agents.searchPlaceholder")}
        countLabel={
          hasActiveFilter()
            ? `${formatCount(filteredAgents().length)}/${formatCount(allCatalogAgents().length)}`
            : undefined
        }
        accessibilityLabel="agents-search-input"
        style={{ flex: 1, minWidth: compactLayout() ? 120 : 160, ...(libraryTouchStyle() ?? {}) }}
        onChange={val => agentSearchQuery.set(val)}
      />
      <SelectDropdown
        surface="filter"
        size="sm"
        minWidth={studioCompact() ? 120 : 132}
        options={sourceOptions()}
        value={agentSourceFilter()}
        accessibilityLabel="agents-source-select"
        style={compactLayout() ? { maxWidth: "44%" } : studioCompact() ? { width: "100%" } : undefined}
        onChange={next => agentSourceFilter.set(next)}
      />
      <If when={agentSourceFilter() !== "all"}>
        <Button
          label={tr("common.clear")}
          variant="ghost"
          size="sm"
          accessibilityLabel="agents-filters-clear"
          style={libraryTouchStyle()}
          onPress={resetCatalogFilters}
        />
      </If>
    </>
  );

  const reloadButton = () => (
    <LibraryRefreshButton
      accessibilityLabel="agents-reload"
      tooltip={tr("agents.reload")}
      disabled={agentsLoading()}
      onPress={() => void reloadAgentsCatalog()}
    />
  );

  const createButton = () => (
    <LibraryActionButton
      label={tr("agents.newAgent")}
      leadingIcon="plus"
      accessibilityLabel="agents-create-bot"
      disabled={isRemoteAgentWorkspace()}
      tooltip={isRemoteAgentWorkspace() ? tr("agents.unavailableRemote") : undefined}
      onPress={openCreate}
    />
  );
  const harnessButton = () => <LibraryActionButton label={tr("agents.harness.title")} variant="secondary"
    leadingIcon="layers" accessibilityLabel="agents-open-harnesses" onPress={() => harnessGalleryOpen.set(true)} />;

  return (
    <View
      onLayout={trackStudioWidth}
      style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column", backgroundColor: palette().canvas }}
    >
      <Scroll smoothWheel style={{ flex: 1, minHeight: 0 }}>
        <If
          when={props.embedded}
          else={
            <StudioHeader
              title={tr("agents.title")}
              subtitle={tr("agents.subtitle")}
              actions={
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  {reloadButton()}
                  {createButton()}
                  {harnessButton()}
                </View>
              }
              extra={<StudioToolbar leading={kindTabs()} trailing={filterControls()} />}
            />
          }
        >
          <>
            <LibraryToolbar
              accessibilityLabel="agents-toolbar"
              leading={kindTabs()}
              primary={
                <>
                  {reloadButton()}
                  {createButton()}
                  {harnessButton()}
                </>
              }
            />
            <If when={allCatalogAgents().length > 0 || hasActiveFilter()}>
              <LibraryFilterBar inlineFilters accessibilityLabel="agents-filter-bar">
                {filterControls()}
              </LibraryFilterBar>
            </If>
          </>
        </If>

        <StudioBody style={props.embedded ? libraryBodyStyle() : undefined}>
          <If when={isRemoteAgentWorkspace()}>
            <InlineBanner tone="warning" message={tr("agents.remoteUnsupportedBanner")} />
          </If>

          <If when={agentsCatalogError() ?? ""}>
            {err => <FloatingNotice tone="danger" message={localizeHostError(err())} />}
          </If>

          <If when={agentsNotice() ?? ""}>
            {notice => (
              <FloatingNotice
                tone="neutral"
                icon="check-circle"
                message={localizeHostError(notice())}
                onDismiss={() => agentsNotice.set(null)}
              />
            )}
          </If>

          <If when={agentsLoading() && allCatalogAgents().length === 0}>
            <ResourceSkeleton />
          </If>

          <If when={!agentsLoading() && filteredAgents().length === 0}>
            <StudioEmpty
              icon="agent"
              message={hasActiveFilter() ? tr("agents.emptyFilteredTitle") : tr("agents.emptyTitle")}
              detail={hasActiveFilter() ? tr("agents.emptyFilteredSubtitle") : tr("agents.emptySubtitle")}
              action={
                hasActiveFilter() ? (
                  <Button
                    label={tr("common.resetFilter")}
                    variant="secondary"
                    size="sm"
                    pill={false}
                    onPress={resetCatalogFilters}
                  />
                ) : isRemoteAgentWorkspace() ? undefined : (
                  <Button
                    label={tr("agents.newAgent")}
                    variant="secondary"
                    size="sm"
                    pill={false}
                    leadingIcon="plus"
                    onPress={openCreate}
                  />
                )
              }
            />
          </If>

          <If when={filteredModeAgents().length > 0}>
            <StudioSection
              title={tr("agents.sectionPrimary")}
              trailing={<LibrarySectionCount count={formatCount(filteredModeAgents().length)} />}
            >
              <ResourceList items={filteredModeAgents()} keyOf={item => item.uid}>
                {item => <AgentRow item={item()} />}
              </ResourceList>
            </StudioSection>
          </If>

          <If when={filteredSubagentAgents().length > 0}>
            <StudioSection
              title={tr("agents.subagents")}
              trailing={<LibrarySectionCount count={formatCount(filteredSubagentAgents().length)} />}
            >
              <ResourceList items={filteredSubagentAgents()} keyOf={item => item.uid}>
                {item => <AgentRow item={item()} />}
              </ResourceList>
            </StudioSection>
          </If>
        </StudioBody>
      </Scroll>
      <ModalDialog open={harnessGalleryOpen()} size="lg" accessibilityLabel="agents-harness-gallery"
        title={tr("agents.harness.title")} onClose={() => harnessGalleryOpen.set(false)}>
        <AgentHarnessOverview agents={availableModes()} loading={agentsLoading()}
          scope={JSON.stringify([deviceContext(), activeWorkspaceId()])} onManage={() => harnessGalleryOpen.set(false)} />
      </ModalDialog>

      <AgentBuilderModal />
    </View>
  );
}
