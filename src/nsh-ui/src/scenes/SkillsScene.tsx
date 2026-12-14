import { TabGroup } from "../ui/TabGroup";
import { cleanup, computed, effect, lifecycle, openUrl, Scroll, signal, Text, untracked, View } from "nsh";
import { fleetActive } from "../bridge";
import { revealPath } from "../fileStore";
import { fleetDeviceById } from "../fleetStore";
import { formatCount, formatPlural } from "../format";
import { localizeHostError, tr } from "../i18n";
import { dirnameOfPath, isRemoteWorkspace, resolveWorkspaceMarkdownLink } from "../shared/workspaceUtils";
import { navigateScene } from "../state";
import {
  addingFolderSkill,
  browseFolderForSkill,
  canDeleteInstalledSkill,
  canToggleInstalledSkill,
  closeSkillInspector,
  directSkillManagementSupported,
  downloadingPackage,
  filteredInstalledSkills,
  folderInstallError,
  folderInstallUnsupportedReason,
  folderLevel,
  folderPathInput,
  folderValidation,
  inspectSkill,
  inspectedSkill,
  inspectedSkillContent,
  inspectedSkillError,
  inspectedSkillKey,
  inspectedSkillLoading,
  installDrawerOpen,
  installFolderSkill,
  installMarketSkill,
  installedSkills,
  isMarketItemInstalled,
  isSkillDisabled,
  loadSkillMarketCatalog,
  loadSkillsCatalog,
  marketError,
  marketLoadedKey,
  marketLoading,
  marketSearchQuery,
  marketSkills,
  marketSourceErrors,
  removeInstalledSkill,
  setFolderPathValue,
  skillDiagnostics,
  skillScopeFilter,
  skillSearchQuery,
  skillsError,
  skillsCatalogContextKey,
  skillsLoadedKey,
  skillsLoading,
  skillsNotice,
  skillsTab,
  toggleSkillGlobalDisabled,
  togglingSkillKey,
  validateFolderSkillPath,
  validatingFolder,
  type SkillMarketRecord,
  type SkillRecord,
  type SkillScopeFilter,
  type SkillTab,
} from "../skillsCatalogStore";
import { activeWorkspace, activeWorkspaceId, deviceContext } from "../state";
import {
  compactLayout,
  fontMono,
  layout,
  palette,
  radii,
  space,
  textLineHeight,
  textSize,
  textStyle,
  touchSlop,
} from "../theme";
import {
  LibraryActionButton,
  LibraryFilterBar,
  LibraryInsetDivider,
  LibraryModalField,
  LibraryRefreshButton,
  LibrarySectionCount,
  LibraryToolbar,
  libraryBodyStyle,
  libraryTouchStyle,
} from "./LibraryChrome";
import {
  SkillGroupsView,
  skillGroupsBusy,
  triggerCreateSkillGroup,
  triggerRefreshSkillGroups,
} from "./SkillGroupsView";
import { stateColor } from "../ui/fleet";
import { Icon, type IconName } from "../ui/icons";
import { MarkdownPreview } from "../ui/markdownEditor";
import {
  GallerySkeleton,
  InsetGroup,
  MoreMenu,
  STUDIO_TOUCH_MIN,
  StudioBody,
  StudioEmpty,
  StudioHeader,
  StudioSection,
  StudioToolbar,
  studioCompact,
  trackStudioWidth,
} from "../ui/studio";
import { MOTION_DURATION, paintTransition, pressTransition, Spinner, tactileActiveStyle } from "../ui/motion";
import { FloatingNotice, ModalDialog, SelectDropdown, type SelectDropdownOption } from "../ui/overlays";
import {
  Button,
  focusRingStyle,
  InlineBanner,
  InputBox,
  SearchField,
  SegmentedTabs,
  ToggleSwitch,
  configRowInset,
} from "../ui/primitives";

/** Removes a leading YAML frontmatter block (`--- ... ---`) so SKILL.md metadata isn't rendered as a giant heading. */
function stripYamlFrontmatter(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, "");
  const match = normalized.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return raw;
  const body = normalized.slice(match[0].length).replace(/^\r?\n+/, "");
  return body || raw;
}

function scopeOptions(): ReadonlyArray<SelectDropdownOption<SkillScopeFilter>> {
  return [
    { value: "all", label: tr("skills.allScopes"), accessibilityLabel: "skills-scope-all" },
    { value: "builtin", label: tr("common.builtin"), accessibilityLabel: "skills-scope-builtin" },
    { value: "user", label: tr("common.user"), accessibilityLabel: "skills-scope-user" },
    { value: "project", label: tr("common.project"), accessibilityLabel: "skills-scope-project" },
  ];
}

const hasActiveInstalledFilter = computed(
  () => skillScopeFilter() !== "all" || skillSearchQuery().trim().length > 0,
);

function resetInstalledFilters(): void {
  skillScopeFilter.set("all");
  skillSearchQuery.set("");
}

function skillScopeTag(skill: SkillRecord): string {
  if (skill.isBuiltin) return tr("skills.scopeBuiltin");
  return skill.level === "project" ? tr("common.project") : tr("common.user");
}

function normalizeTagToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

function distinctSkillSourceLabel(skill: SkillRecord): string {
  const raw = (skill.sourceLabel || "").trim();
  if (!raw) return "";
  const rawNorm = normalizeTagToken(raw);
  const scopeNorm = normalizeTagToken(skillScopeTag(skill));
  if (rawNorm === scopeNorm) return "";
  if (
    skill.isBuiltin &&
    (rawNorm === "builtin"
      || rawNorm === normalizeTagToken(tr("skills.scopeBuiltin"))
      || rawNorm === normalizeTagToken(tr("common.builtin")))
  ) {
    return "";
  }
  return raw;
}

function inspectSubtitle(skill: SkillRecord | null): string | undefined {
  if (!skill) return undefined;
  const parts = [
    skillScopeTag(skill),
    distinctSkillSourceLabel(skill),
    isSkillDisabled(skill.key) ? tr("common.disabled") : tr("common.enabled"),
  ].filter(Boolean);
  return parts.join(" · ");
}

function semanticSkillIcon(text: string, fallback: IconName): IconName {
  const lower = text.toLowerCase();
  if (lower.includes("review") || lower.includes("pr") || lower.includes("diff")) return "git-pull-request";
  if (lower.includes("git") || lower.includes("branch") || lower.includes("commit")) return "git-branch";
  if (lower.includes("test") || lower.includes("qa") || lower.includes("check")) return "check-square";
  if (lower.includes("security") || lower.includes("auth") || lower.includes("audit")) return "shield";
  if (lower.includes("sql") || lower.includes("db") || lower.includes("data")) return "database";
  if (lower.includes("shell") || lower.includes("cli") || lower.includes("terminal")) return "terminal";
  if (lower.includes("design") || lower.includes("ui") || lower.includes("theme") || lower.includes("css")) {
    return "palette";
  }
  if (lower.includes("doc") || lower.includes("guide") || lower.includes("write") || lower.includes("note")) {
    return "file-text";
  }
  if (lower.includes("code") || lower.includes("rust") || lower.includes("ts") || lower.includes("python")) {
    return "file-code";
  }
  if (lower.includes("deploy") || lower.includes("cloud") || lower.includes("docker")) return "cloud";
  if (lower.includes("perf") || lower.includes("fast") || lower.includes("speed")) return "zap";
  return fallback;
}

function marketMetadataLine(item: SkillMarketRecord): string {
  const parts: string[] = [];
  parts.push(item.source || item.id);
  if (item.marketName) parts.push(item.marketName);
  if (item.installs > 0) {
    parts.push(formatPlural(item.installs, "skills.installsOne", "skills.installsOther"));
  }
  return parts.join(" · ");
}

function projectScopeUnavailableReason(): string | null {
  if (!activeWorkspaceId()) return tr("skills.projectScopeNoWorkspace");
  if (activeWorkspace()?.workspaceKind === "remote") {
    return tr("skills.projectScopeRemote");
  }
  return null;
}

function FolderInstallModal() {
  const projectDisabledReason = () => projectScopeUnavailableReason();
  const canInstall = () =>
    !folderInstallUnsupportedReason() &&
    !addingFolderSkill() &&
    Boolean(folderPathInput().trim()) &&
    folderValidation()?.valid === true;

  const folderModalSubtitle = (): string | undefined => {
    if (!fleetActive()) return undefined;
    const dev = fleetDeviceById(deviceContext());
    if (dev && !dev.isClientDevice && dev.name) {
      return tr("ssh.deviceWorkspaceSubtitle", { device: dev.name });
    }
    return undefined;
  };

  return (
    <ModalDialog
      open={installDrawerOpen()}
      title={tr("skills.installModalTitle")}
      subtitle={folderModalSubtitle()}
      size="md"
      accessibilityLabel="skills-folder-install-dialog"
      onClose={() => installDrawerOpen.set(false)}
      onSubmit={() => {
        if (canInstall()) void installFolderSkill();
        else if (!folderInstallUnsupportedReason() && !validatingFolder() && folderPathInput().trim()) {
          void validateFolderSkillPath();
        }
      }}
      footer={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button
            label={tr("common.cancel")}
            variant="ghost"
            size="sm"
            accessibilityLabel="skill-folder-close"
            onPress={() => installDrawerOpen.set(false)}
          />
          <Button
            label={addingFolderSkill() ? tr("common.installing") : tr("skills.installSkill")}
            variant="primary"
            size="sm"
            pill={false}
            loading={addingFolderSkill()}
            disabled={!canInstall()}
            tooltip={
              !folderInstallUnsupportedReason() && folderPathInput().trim() && folderValidation()?.valid !== true
                ? tr("skills.validateBeforeInstall")
                : undefined
            }
            accessibilityLabel="skill-folder-install"
            onPress={() => void installFolderSkill()}
          />
        </View>
      }
    >
      <View style={{ gap: space.lg }}>
        <If when={folderInstallUnsupportedReason() ?? ""}>
          {reason => <InlineBanner tone="warning" message={reason()} />}
        </If>

        <LibraryModalField label={tr("skills.folderSource")}>
          <InputBox
            size="md"
            variant="soft"
            value={folderPathInput()}
            placeholder={tr("skills.folderPlaceholder")}
            leadingIcon="folder-open"
            readonly={Boolean(folderInstallUnsupportedReason())}
            accessibilityLabel="skill-folder-path-input"
            trailing={
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <Button
                  label={tr("common.browse")}
                  variant="ghost"
                  size="xs"
                  pill={false}
                  disabled={Boolean(folderInstallUnsupportedReason()) || validatingFolder() || addingFolderSkill()}
                  accessibilityLabel="skill-folder-browse"
                  onPress={() => void browseFolderForSkill()}
                />
                <Button
                  label={validatingFolder() ? tr("common.validating") : tr("skills.validate")}
                  variant="secondary"
                  size="xs"
                  pill={false}
                  loading={validatingFolder()}
                  disabled={
                    Boolean(folderInstallUnsupportedReason())
                    || validatingFolder()
                    || !folderPathInput().trim()
                  }
                  accessibilityLabel="skill-folder-validate"
                  onPress={() => void validateFolderSkillPath()}
                />
              </View>
            }
            onChange={val => setFolderPathValue(val)}
            onSubmit={() => void validateFolderSkillPath()}
          />
        </LibraryModalField>

        <If when={folderValidation()}>
          {validation => (
            <View
              style={{
                gap: space.xs,
                padding: space.md,
                borderRadius: radii.md,
                borderCurve: "continuous",
                borderWidth: 1,
                borderColor: validation().valid ? palette().borderSubtle : palette().dangerBorder,
                backgroundColor: validation().valid ? palette().canvasSubtle : palette().dangerSoft,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 }}>
                <Icon
                  name={validation().valid ? "check-circle" : "warning"}
                  size={14}
                  color={validation().valid ? stateColor("done") : stateColor("failed")}
                />
                <Text
                  style={{
                    flexShrink: 0,
                    color: validation().valid ? palette().text : stateColor("failed"),
                    fontSize: textSize(13),
                    fontWeight: "600",
                    lineHeight: textLineHeight(13, 1.35),
                  }}
                >
                  {validation().name || (validation().valid ? tr("common.valid") : tr("common.invalid"))}
                </Text>
              </View>
              <If when={validation().description ?? ""}>
                {desc => <Text style={textStyle("caption", { color: palette().textSecondary })}>{desc()}</Text>}
              </If>
              <If when={validation().error ?? ""}>
                {err => <Text style={textStyle("caption", { color: stateColor("failed") })}>{localizeHostError(err())}</Text>}
              </If>
            </View>
          )}
        </If>

        <If when={folderInstallError() ?? ""}>
          {err => <FloatingNotice tone="danger" message={localizeHostError(err())} />}
        </If>

        <If
          when={!projectDisabledReason()}
          else={
            <Text style={textStyle("caption", { color: palette().textMuted })}>
              {projectDisabledReason() ?? ""}
            </Text>
          }
        >
          <LibraryModalField label={tr("skills.targetScope")}>
            <SegmentedTabs
              size="md"
              fill
              options={[
                { value: "user", label: tr("common.user"), accessibilityLabel: "skill-folder-scope-user" },
                { value: "project", label: tr("common.project"), accessibilityLabel: "skill-folder-scope-project" },
              ]}
              value={folderLevel()}
              onChange={next => folderLevel.set(next)}
            />
          </LibraryModalField>
        </If>
      </View>
    </ModalDialog>
  );
}

/** One installed skill: the pressable text column opens SKILL.md; the switch and "…" sit beside it. */
function InstalledSkillRow(props: { skill: SkillRecord; first: boolean }) {
  const isInspected = () => inspectedSkillKey() === props.skill.key;
  const isEnabled = () => !isSkillDisabled(props.skill.key);
  const distinctSource = () => distinctSkillSourceLabel(props.skill);

  return (
    <View
      style={{
        position: "relative",
        minHeight: compactLayout() ? layout.touchTarget : STUDIO_TOUCH_MIN,
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        paddingRight: configRowInset(compactLayout()),
        minWidth: 0,
        backgroundColor: isInspected() ? palette().panelHover : "transparent",
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
    >
      <If when={!props.first}>
        <LibraryInsetDivider inset={layout.touchTarget} />
      </If>
      <View
        role="button"
        accessibilityLabel={`skill-inspect-${props.skill.key}`}
        hitSlop={touchSlop(STUDIO_TOUCH_MIN)}
        onPress={() => void inspectSkill(props.skill)}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: compactLayout() ? layout.touchTarget : STUDIO_TOUCH_MIN,
          flexDirection: "row",
          alignItems: "center",
          gap: space.md,
          paddingLeft: space.lg,
          paddingVertical: space.sm,
          cursor: "pointer",
          userSelect: "none",
          ...pressTransition(MOTION_DURATION.fast),
        }}
        activeStyle={tactileActiveStyle(0.99)}
        focusVisibleStyle={{ ...focusRingStyle(), outlineOffset: -2 }}
      >
        <View style={{ alignSelf: "flex-start", height: textLineHeight(14, 1.35), flexShrink: 0, justifyContent: "center" }}>
          <Icon
            name={semanticSkillIcon(`${props.skill.name} ${props.skill.description ?? ""}`, "bulb")}
            size={16}
            color={palette().textMuted}
          />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm, minWidth: 0 }}>
            <Text
              style={{
                flexShrink: 1,
                minWidth: 0,
                color: isEnabled() ? palette().text : palette().textSecondary,
                fontSize: textSize(14),
                fontWeight: "500",
                lineHeight: textLineHeight(14, 1.35),
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {props.skill.name}
            </Text>
            <If when={distinctSource()}>
              {src => (
                <Text
                  style={{
                    flexShrink: 2,
                    minWidth: 0,
                    color: palette().textMuted,
                    fontSize: textSize(12),
                    lineHeight: textLineHeight(12, 1.35),
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                  }}
                >
                  {src()}
                </Text>
              )}
            </If>
          </View>
          <Text
            style={{
              minWidth: 0,
              color: palette().textSecondary,
              fontSize: textSize(13),
              lineHeight: textLineHeight(13, 1.45),
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {props.skill.description || tr("common.noDescription")}
          </Text>
          <If when={props.skill.isShadowed}>
            <Text
              style={{
                minWidth: 0,
                color: stateColor("needs_you"),
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.4),
                numberOfLines: 2,
                textOverflow: "ellipsis",
              }}
            >
              {props.skill.shadowedByKey
                ? tr("skills.shadowedBy", { key: props.skill.shadowedByKey })
                : tr("skills.shadowedGeneric")}
            </Text>
          </If>
        </View>
      </View>

      <MoreMenu
        size="xs"
        accessibilityLabel={`skill-actions-${props.skill.key}`}
        tooltip={tr("skills.skillActions")}
        items={[
          {
            id: "inspect",
            label: tr("skills.inspectSkillMd"),
            icon: "eye",
            accessibilityLabel: `skill-menu-inspect-${props.skill.key}`,
            onSelect: () => void inspectSkill(props.skill),
          },
          ...(canDeleteInstalledSkill(props.skill)
            ? [
                {
                  id: "delete",
                  label: tr("common.delete"),
                  icon: "trash" as const,
                  danger: true,
                  separator: true,
                  confirmDelete: true,
                  confirmAccessibilityLabel: "skill-delete-confirm",
                  cancelAccessibilityLabel: "skill-delete-cancel",
                  accessibilityLabel: `skill-menu-delete-${props.skill.key}`,
                  onSelect: () => void removeInstalledSkill(props.skill),
                },
              ]
            : []),
        ]}
      />
      <ToggleSwitch
        value={isEnabled()}
        disabled={!canToggleInstalledSkill(props.skill) || Boolean(togglingSkillKey())}
        accessibilityLabel={`skill-toggle-${props.skill.key}`}
        onChange={next => void toggleSkillGlobalDisabled(props.skill, next)}
      />
    </View>
  );
}

function SkillInspectModal() {
  return (
    <ModalDialog
      open={Boolean(inspectedSkill())}
      title={inspectedSkill()?.name ?? tr("skills.inspectTitle")}
      subtitle={inspectSubtitle(inspectedSkill())}
      size="lg"
      accessibilityLabel="skill-inspect-dialog"
      onClose={closeSkillInspector}
    >
      <If when={inspectedSkill()}>
        {skill => (
          <View style={{ gap: space.lg }}>
            {/* Clean compact metadata strip (zero redundant card nesting or repeated scope labels) */}
            <View style={{ gap: space.xs }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, minWidth: 0 }}>
                <Text
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: palette().textSecondary,
                    fontFamily: fontMono(),
                    fontSize: textSize(12),
                    lineHeight: textLineHeight(12, 1.44),
                    userSelect: "text",
                    numberOfLines: 1,
                    textOverflow: "ellipsis-middle",
                  }}
                >
                  {tr("skills.pathLabel", { path: skill().path || tr("common.unavailable") })}
                </Text>
                <If when={canToggleInstalledSkill(skill())}>
                  <ToggleSwitch
                    value={!isSkillDisabled(skill().key)}
                    disabled={Boolean(togglingSkillKey())}
                    accessibilityLabel={`skill-inspect-toggle-${skill().key}`}
                    onChange={next => void toggleSkillGlobalDisabled(skill(), next)}
                  />
                </If>
              </View>
              <If when={skill().installationSource ?? ""}>
                {src => (
                  <Text style={textStyle("caption")}>
                    {tr("skills.sourcePackageLabel", { source: src() })}
                  </Text>
                )}
              </If>
              <If when={skill().argumentHint ?? ""}>
                {hint => (
                  <Text style={textStyle("caption")}>
                    {tr("skills.argumentHintLabel", { hint: hint() })}
                  </Text>
                )}
              </If>
            </View>

            {/* Clean SKILL.md reading canvas */}
            <View style={{ gap: space.sm }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <Icon name="file-text" size={14} color={palette().textMuted} />
                  <Text style={{ ...textStyle("label"), fontWeight: "600" }}>SKILL.md</Text>
                </View>
                <If when={skill().entryFile && skill().entryFile !== "SKILL.md" ? skill().entryFile! : ""}>
                  {entry => (
                    <Text style={{ ...textStyle("mono", { color: palette().textMuted }), numberOfLines: 1 }}>
                      {entry()}
                    </Text>
                  )}
                </If>
              </View>

              <If when={inspectedSkillLoading()}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    padding: space.lg,
                    borderRadius: radii.md,
                    borderCurve: "continuous",
                    borderWidth: 1,
                    borderColor: palette().borderSubtle,
                    backgroundColor: palette().panelRaised,
                  }}
                >
                  <Spinner size={14} />
                  <Text style={textStyle("caption")}>{tr("skills.readingSkillMd")}</Text>
                </View>
              </If>

              <If when={inspectedSkillError() ?? ""}>
                {err => (
                  <View style={{ gap: space.sm }}>
                    <FloatingNotice
                      tone="warning"
                      message={tr("skills.readError", { error: localizeHostError(err()) })}
                    />
                    <Text style={textStyle("smallBody", { color: palette().textSecondary })}>
                      {skill().description || tr("common.noDescription")}
                    </Text>
                  </View>
                )}
              </If>

              <If when={!inspectedSkillLoading() && !inspectedSkillError() && inspectedSkillContent() !== null}>
                <View
                  style={{
                    minWidth: 0,
                    padding: space.xl,
                    borderRadius: radii.lg,
                    borderCurve: "continuous",
                    borderWidth: 1,
                    borderColor: palette().borderSubtle,
                    backgroundColor: palette().canvas,
                  }}
                >
                  <View style={{ width: "100%", maxWidth: 624, minWidth: 0 }}>
                    <If
                      when={(inspectedSkillContent() ?? "").trim()}
                      else={<Text style={textStyle("caption")}>{tr("skills.emptySkillMd")}</Text>}
                    >
                      <MarkdownPreview
                        markdown={stripYamlFrontmatter(inspectedSkillContent() ?? "")}
                        documentPath={inspectedSkill()?.entryFile || inspectedSkill()?.path || undefined}
                        links="report"
                        compact={true}
                        onOpenWorkspacePath={target => {
                          closeSkillInspector();
                          void revealPath(target);
                          navigateScene("files");
                        }}
                        onLinkPress={event => {
                          const remote = isRemoteWorkspace(activeWorkspace());
                          const skillPath = inspectedSkill()?.entryFile || inspectedSkill()?.path || "";
                          const baseDir = skillPath
                            ? skillPath.endsWith(".md")
                              ? dirnameOfPath(skillPath, remote)
                              : skillPath
                            : activeWorkspace()?.rootPath || "";
                          const resolved = resolveWorkspaceMarkdownLink(event.url, baseDir, remote);
                          if (resolved.kind === "external") {
                            void openUrl(resolved.target).catch(() => undefined);
                          } else if (resolved.kind === "workspace") {
                            closeSkillInspector();
                            void revealPath(resolved.target);
                            navigateScene("files");
                          }
                        }}
                      />
                    </If>
                  </View>
                </View>
              </If>
            </View>
          </View>
        )}
      </If>
    </ModalDialog>
  );
}

/** One marketplace package row inside `InsetGroup`. */
function MarketSkillRow(props: { item: SkillMarketRecord; first: boolean }) {
  const installed = () => isMarketItemInstalled(props.item);
  const busy = () => downloadingPackage() === (props.item.installId || props.item.id);
  const projectReason = () => projectScopeUnavailableReason();

  return (
    <View
      style={{
        position: "relative",
        minHeight: compactLayout() ? layout.touchTarget : STUDIO_TOUCH_MIN,
        flexDirection: compactLayout() ? "column" : "row",
        alignItems: compactLayout() ? "stretch" : "center",
        gap: space.md,
        paddingLeft: space.lg,
        paddingRight: space.md,
        paddingVertical: space.md,
        minWidth: 0,
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
    >
      <If when={!props.first}>
        <LibraryInsetDivider inset={compactLayout() ? space.lg : layout.touchTarget} />
      </If>
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "flex-start", gap: space.md }}>
        <View style={{ height: textLineHeight(14, 1.35), flexShrink: 0, justifyContent: "center" }}>
          <Icon
            name={semanticSkillIcon(`${props.item.name} ${props.item.description ?? ""}`, "package")}
            size={16}
            color={palette().textMuted}
          />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0 }}>
            <Text
              style={{
                flexShrink: 1,
                minWidth: 0,
                color: palette().text,
                fontSize: textSize(14),
                fontWeight: "500",
                lineHeight: textLineHeight(14, 1.35),
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {props.item.name}
            </Text>
            <If when={installed()}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
                <Icon name="check-circle" size={12} color={stateColor("done")} />
                <Text style={textStyle("caption")}>{tr("skills.installed")}</Text>
              </View>
            </If>
          </View>
          <Text
            style={{
              minWidth: 0,
              color: palette().textSecondary,
              fontSize: textSize(13),
              lineHeight: textLineHeight(13, 1.45),
              numberOfLines: 2,
              textOverflow: "ellipsis",
            }}
          >
            {props.item.description || tr("common.noDescription")}
          </Text>
          <Text
            style={{
              minWidth: 0,
              color: palette().textMuted,
              fontSize: textSize(12),
              fontVariant: ["tabular-nums"],
              lineHeight: textLineHeight(12, 1.4),
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {marketMetadataLine(props.item)}
          </Text>
        </View>
      </View>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: compactLayout() ? "flex-end" : "flex-start",
          gap: space.xs,
          flexShrink: 0,
        }}
      >
        <Button
          label={busy() ? tr("common.installing") : tr("skills.installUser")}
          variant="secondary"
          size="xs"
          pill={false}
          leadingIcon="download"
          loading={busy()}
          disabled={busy()}
          accessibilityLabel={`market-install-user-${props.item.id}`}
          style={libraryTouchStyle()}
          onPress={() => void installMarketSkill(props.item, "user")}
        />
        <MoreMenu
          size="xs"
          accessibilityLabel={`market-actions-${props.item.id}`}
          tooltip={tr("skills.packageActions")}
          disabled={busy()}
          items={[
            {
              id: "install-project",
              label: tr("skills.installProject"),
              hint: projectReason() ?? undefined,
              icon: "folder",
              disabled: Boolean(projectReason()),
              accessibilityLabel: `market-install-project-${props.item.id}`,
              onSelect: () => void installMarketSkill(props.item, "project"),
            },
          ]}
        />
      </View>
    </View>
  );
}

type SkillGroupId = "project" | "user" | "builtin";

function skillGroupOf(skill: SkillRecord): SkillGroupId {
  if (skill.isBuiltin) return "builtin";
  return skill.level === "project" ? "project" : "user";
}

function skillGroupTitle(id: SkillGroupId): string {
  if (id === "project") return tr("common.project");
  if (id === "user") return tr("common.user");
  return tr("common.builtin");
}

const installedSkillGroups = computed(() => {
  const buckets: Record<SkillGroupId, SkillRecord[]> = { project: [], user: [], builtin: [] };
  for (const skill of filteredInstalledSkills()) buckets[skillGroupOf(skill)].push(skill);
  return (["project", "user", "builtin"] as const)
    .filter(id => buckets[id].length > 0)
    .map(id => ({ id, skills: buckets[id] }));
});

export function SkillsScene(props: { embedded?: boolean }) {
  let enteredScene = false;
  const groupSearch = signal("");
  let marketSearchTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (marketSearchTimer) clearTimeout(marketSearchTimer);
  });

  const groupsActive = () => skillsTab() === "groups";
  const marketActive = () => skillsTab() === "marketplace";
  const installedActive = () => skillsTab() === "installed";
  // Keep the expensive row controls only after the first visit, within this device and workspace.
  const installedContext = signal<string | null>(null);
  effect(() => {
    if (installedActive()) installedContext.set(skillsCatalogContextKey());
  });

  effect(() => {
    const key = skillsCatalogContextKey();
    if (!enteredScene || untracked(() => skillsLoadedKey()) !== key) {
      enteredScene = true;
      untracked(() => { void loadSkillsCatalog(); });
    }
  });
  let lastLifecycle = untracked(() => lifecycle());
  effect(() => {
    const state = lifecycle();
    const regained = state === "active" && lastLifecycle !== "active";
    lastLifecycle = state;
    if (!regained) return;
    untracked(() => { void loadSkillsCatalog(); });
  });

  let lastMarketDevice = "";
  effect(() => {
    const tab = skillsTab();
    const dev = deviceContext() || "local";
    if (tab !== "marketplace") return;
    const query = untracked(() => marketSearchQuery()).trim();
    const loaded = untracked(() => marketLoadedKey());
    if (loaded === null || (!untracked(() => marketLoading()) && lastMarketDevice !== dev)) {
      lastMarketDevice = dev;
      void loadSkillMarketCatalog(query);
    }
  });

  const chooseTab = (next: SkillTab) => {
    skillsTab.set(next);
    if (next === "marketplace" && marketLoadedKey() === null && !marketLoading()) {
      void loadSkillMarketCatalog();
    }
  };

  const onMarketSearchChange = (val: string) => {
    marketSearchQuery.set(val);
    if (marketSearchTimer) clearTimeout(marketSearchTimer);
    marketSearchTimer = setTimeout(() => {
      marketSearchTimer = null;
      void loadSkillMarketCatalog(val);
    }, 280);
  };

  const submitMarketSearch = (override?: string) => {
    if (marketSearchTimer) {
      clearTimeout(marketSearchTimer);
      marketSearchTimer = null;
    }
    void loadSkillMarketCatalog(override);
  };

  const viewTabs = () => (
    <TabGroup
      wrap
      size="sm"
      items={[
        { value: "installed" as SkillTab, label: tr("skills.installed"), accessibilityLabel: "skills-tab-installed" },
        { value: "groups" as SkillTab, label: tr(compactLayout() ? "skills.groups.titleShort" : "skills.groups.title"), accessibilityLabel: "skills-tab-groups" },
        { value: "marketplace" as SkillTab, label: tr(compactLayout() ? "market.viewMarket" : "skills.marketplace"), accessibilityLabel: "skills-tab-marketplace" },
      ]}
      value={skillsTab()}
      onChange={chooseTab}
    />
  );

  const filterBarContent = () => (
    <If
      when={groupsActive()}
      else={
        <If
          when={skillsTab() === "installed"}
          else={
            <SearchField
              surface="filter"
              size="sm"
              pill={false}
              value={marketSearchQuery()}
              placeholder={tr(compactLayout() ? "skills.groups.searchSkills" : "skills.searchMarketplace")}
              accessibilityLabel="market-search-input"
              style={{ flex: 1, minWidth: compactLayout() ? 120 : 160, ...(libraryTouchStyle() ?? {}) }}
              onChange={onMarketSearchChange}
              onClear={() => {
                marketSearchQuery.set("");
                submitMarketSearch("");
              }}
              onSubmit={() => submitMarketSearch()}
            />
          }
        >
          <>
            <SearchField
              surface="filter"
              size="sm"
              pill={false}
              value={skillSearchQuery()}
              placeholder={tr(compactLayout() ? "common.search" : "skills.searchInstalled")}
              countLabel={
                hasActiveInstalledFilter()
                  ? `${formatCount(filteredInstalledSkills().length)}/${formatCount(installedSkills().length)}`
                  : undefined
              }
              accessibilityLabel="skills-search-input"
              style={{ flex: 1, minWidth: compactLayout() ? 120 : 160, ...(libraryTouchStyle() ?? {}) }}
              onChange={val => skillSearchQuery.set(val)}
            />
            <SelectDropdown
              surface="filter"
              size="sm"
              minWidth={studioCompact() ? 120 : 132}
              options={scopeOptions()}
              value={skillScopeFilter()}
              accessibilityLabel="skills-scope-select"
              style={compactLayout() ? { maxWidth: "44%" } : studioCompact() ? { width: "100%" } : undefined}
              onChange={next => skillScopeFilter.set(next)}
            />
            <If when={skillScopeFilter() !== "all"}>
              <Button
                label={tr("common.clear")}
                variant="ghost"
                size="sm"
                accessibilityLabel="skills-filters-clear"
                style={libraryTouchStyle()}
                onPress={resetInstalledFilters}
              />
            </If>
          </>
        </If>
      }
    >
      <SearchField
        surface="filter"
        size="sm"
        pill={false}
        value={groupSearch()}
        placeholder={tr(compactLayout() ? "common.search" : "skills.groups.search")}
        accessibilityLabel="skills-groups-search-input"
        style={{ flex: 1, minWidth: compactLayout() ? 120 : 160, ...(libraryTouchStyle() ?? {}) }}
        onChange={value => groupSearch.set(value)}
        onClear={() => groupSearch.set("")}
      />
    </If>
  );

  const refreshButton = () => (
    <LibraryRefreshButton
      accessibilityLabel={groupsActive() ? "skills-groups-refresh" : "skills-refresh"}
      tooltip={groupsActive() ? tr("skills.groups.refresh") : marketActive() ? tr("skills.reloadMarketplace") : tr("skills.refreshTooltip")}
      disabled={groupsActive() ? skillGroupsBusy() || skillsLoading() : marketActive() ? marketLoading() : skillsLoading()}
      onPress={() => {
        if (groupsActive()) triggerRefreshSkillGroups();
        else if (marketActive()) void loadSkillMarketCatalog();
        else void loadSkillsCatalog(true);
      }}
    />
  );

  const primaryActions = () => (
    <>
      {refreshButton()}
      <If when={skillsTab() === "installed"}>
        <LibraryActionButton
          label={tr("skills.installFromFolder")}
          leadingIcon="plus"
          variant={folderInstallUnsupportedReason() ? "secondary" : "primary"}
          tooltip={folderInstallUnsupportedReason() ?? undefined}
          accessibilityLabel="skills-install-folder-toggle"
          onPress={() => installDrawerOpen.update(open => !open)}
        />
      </If>
      <If when={groupsActive()}>
        <LibraryActionButton
          label={tr("skills.groups.create")}
          leadingIcon="plus"
          disabled={skillGroupsBusy()}
          accessibilityLabel="skill-group-create"
          onPress={triggerCreateSkillGroup}
        />
      </If>
    </>
  );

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
              title={tr("skills.title")}
              subtitle={tr("skills.subtitle")}
              actions={<View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>{primaryActions()}</View>}
              extra={<StudioToolbar leading={viewTabs()} trailing={filterBarContent()} />}
            />
          }
        >
          <>
            <LibraryToolbar
              accessibilityLabel="skills-toolbar"
              leading={viewTabs()}
              primary={primaryActions()}
            />
            <LibraryFilterBar inlineFilters accessibilityLabel="skills-filter-bar">
              {filterBarContent()}
            </LibraryFilterBar>
          </>
        </If>

        <StudioBody style={props.embedded ? libraryBodyStyle() : undefined}>
          <If
            when={
              (!groupsActive() && (isRemoteWorkspace(activeWorkspace())
                || (!directSkillManagementSupported() && !skillsLoading())))
              || Boolean(skillsNotice())
            }
          >
            <View style={{ gap: space.sm }}>
              <If when={skillsTab() === "installed" && isRemoteWorkspace(activeWorkspace()) ? (folderInstallUnsupportedReason() ?? "") : ""}>
                {warning => <InlineBanner tone="warning" message={warning()} />}
              </If>
              <If when={skillsTab() === "installed" && !directSkillManagementSupported() && !skillsLoading()}>
                <InlineBanner tone="neutral" icon="lock" message={tr("skills.togglesReadOnly")} />
              </If>
              <If when={skillsNotice() ?? ""}>
                {notice => (
                  <FloatingNotice
                    tone="neutral"
                    icon="check-circle"
                    message={localizeHostError(notice())}
                    onDismiss={() => skillsNotice.set(null)}
                  />
                )}
              </If>
            </View>
          </If>

          <If when={groupsActive()}>
            <SkillGroupsView search={groupSearch()} />
          </If>

          <If when={installedContext() === skillsCatalogContextKey()}>
            <View accessibilityElementsHidden={!installedActive()}
              style={{ display: installedActive() ? "flex" : "none", gap: space.xxl }}>
              <If when={skillsError() ?? ""}>
                {err => <FloatingNotice tone="danger" message={localizeHostError(err())} />}
              </If>

              <If when={skillsLoading() && installedSkills().length === 0}>
                <GallerySkeleton count={3} height={60} minColumn={560} />
              </If>

              <If when={!skillsLoading() && !skillsError() && filteredInstalledSkills().length === 0}>
                <StudioEmpty
                  icon="bulb"
                  message={hasActiveInstalledFilter() ? tr("skills.emptyFilteredTitle") : tr("skills.emptyTitle")}
                  detail={hasActiveInstalledFilter() ? tr("skills.emptyFilteredSubtitle") : tr("skills.emptySubtitle")}
                  action={
                    <Button
                      label={hasActiveInstalledFilter() ? tr("common.resetFilter") : tr("skills.emptyAction")}
                      variant="secondary"
                      size="sm"
                      pill={false}
                      style={libraryTouchStyle()}
                      onPress={() => {
                        if (hasActiveInstalledFilter()) resetInstalledFilters();
                        else chooseTab("marketplace");
                      }}
                    />
                  }
                />
              </If>

              <Each of={installedSkillGroups()} key={group => group.id}>
                {group => (
                  <StudioSection
                    title={skillGroupTitle(group().id)}
                    trailing={<LibrarySectionCount count={formatCount(group().skills.length)} />}
                  >
                    <InsetGroup>
                      <Each of={group().skills} key={skill => skill.key}>
                        {(skill, index) => <InstalledSkillRow skill={skill()} first={index() === 0} />}
                      </Each>
                    </InsetGroup>
                  </StudioSection>
                )}
              </Each>

              <If when={skillDiagnostics().length > 0}>
                <StudioSection
                  title={tr("skills.diagnostics")}
                  footnote={formatPlural(skillDiagnostics().length, "skills.scanNoticeOne", "skills.scanNoticeOther")}
                >
                  <InsetGroup>
                    <Each of={skillDiagnostics()} key={(diag, index) => `${diag.path}:${index}`}>
                      {(diag, idx) => (
                        <View
                          style={{
                            position: "relative",
                            minHeight: compactLayout() ? layout.touchTarget : STUDIO_TOUCH_MIN,
                            flexDirection: "row",
                            alignItems: "flex-start",
                            gap: space.md,
                            paddingHorizontal: space.lg,
                            paddingVertical: space.md,
                            minWidth: 0,
                          }}
                        >
                          <If when={idx() > 0}>
                            <LibraryInsetDivider inset={44} />
                          </If>
                          <View style={{ paddingTop: space.hair, flexShrink: 0 }}>
                            <Icon name="warning" size={16} color={stateColor("needs_you")} />
                          </View>
                          <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
                            <Text style={textStyle("smallBody")}>
                              {localizeHostError(diag().message)}
                            </Text>
                            <Text
                              style={{
                                ...textStyle("mono", { color: palette().textMuted }),
                                numberOfLines: 1,
                                textOverflow: "ellipsis-middle",
                              }}
                            >
                              {[diag().sourceId, diag().path].filter(Boolean).join(" · ")}
                            </Text>
                          </View>
                        </View>
                      )}
                    </Each>
                  </InsetGroup>
                </StudioSection>
              </If>
            </View>
          </If>

          <If when={skillsTab() === "marketplace"}>
            <View style={{ gap: space.lg }}>
              <If when={marketError() ?? ""}>
                {err => <FloatingNotice tone="danger" message={localizeHostError(err())} />}
              </If>

              <If when={marketSourceErrors().length > 0}>
                <View role="alert" style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm, paddingHorizontal: space.xs }}>
                  <View style={{ paddingTop: space.hair, flexShrink: 0 }}>
                    <Icon name="warning" size={16} color={stateColor("needs_you")} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
                    <Text style={{ ...textStyle("label"), fontWeight: "600" }}>
                      {tr("skills.marketWarnings")}
                    </Text>
                    <Each of={marketSourceErrors()} key="index">
                      {err => (
                        <Text style={textStyle("caption", { color: palette().textSecondary })}>
                          {localizeHostError(err())}
                        </Text>
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              <If when={marketLoading() && marketSkills().length === 0}>
                <GallerySkeleton count={3} height={72} minColumn={560} />
              </If>

              <If when={!marketLoading() && marketSkills().length === 0 && !marketError()}>
                <StudioEmpty
                  icon="package"
                  message={
                    marketSearchQuery().trim()
                      ? tr("skills.emptyFilteredTitle")
                      : tr("skills.marketEmptyTitle")
                  }
                  detail={
                    marketSearchQuery().trim()
                      ? tr("skills.emptyFilteredSubtitle")
                      : tr("skills.marketEmptySubtitle")
                  }
                  action={
                    <Button
                      label={
                        marketSearchQuery().trim()
                          ? tr("common.clearSearch")
                          : tr("skills.reloadMarketplace")
                      }
                      variant="secondary"
                      size="sm"
                      pill={false}
                      style={libraryTouchStyle()}
                      onPress={() => {
                        if (marketSearchQuery().trim()) {
                          marketSearchQuery.set("");
                          submitMarketSearch("");
                        } else {
                          void loadSkillMarketCatalog();
                        }
                      }}
                    />
                  }
                />
              </If>

              <If when={marketSkills().length > 0}>
                <InsetGroup>
                  <Each of={marketSkills()} key={item => item.installId || item.id}>
                    {(item, index) => <MarketSkillRow item={item()} first={index() === 0} />}
                  </Each>
                </InsetGroup>
              </If>
            </View>
          </If>
        </StudioBody>
      </Scroll>

      <FolderInstallModal />
      <SkillInspectModal />
    </View>
  );
}
