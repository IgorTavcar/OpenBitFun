import { cleanup, computed, effect, openUrl, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import { revealPath } from "../fileStore";
import { bindShortcutById } from "../shortcutsStore";
import { isRemoteWorkspace, resolveWorkspaceMarkdownLink } from "../shared/workspaceUtils";
import { activeWorkspace, navigateScene } from "../state";
import {
  ASSISTANT_EMOJI_PRESETS,
  PERSONA_FILES,
  activePersonaFile,
  assistantCatalogDevice,
  assistantNameDraft,
  assistantQuickPrompt,
  assistantQuickSending,
  assistantSessions,
  assistantSessionsError,
  assistantSessionsState,
  assistantView,
  assistants,
  assistantsBusy,
  assistantsError,
  assistantsLoading,
  assistantsNotice,
  avatarCustomInput,
  avatarPickerOpen,
  beginAssistantNameEdit,
  cancelAssistantConfirm,
  cancelAssistantNameEdit,
  chatWithAssistant,
  chooseAvatarEmoji,
  chooseAvatarPreset,
  closeNewAssistantModal,
  commitAssistantNameEdit,
  confirmingAssistantAction,
  confirmingPersonaReset,
  createAssistant,
  editingAssistantName,
  executeAssistantConfirm,
  galleryAssistants,
  identitySaveError,
  identitySaveStatus,
  joinPersonaFilePath,
  loadAssistantSessions,
  loadAssistants,
  loadPersonaFile,
  newAssistantModalOpen,
  newAssistantNameInput,
  openAssistantConfig,
  openAssistantGallery,
  openAssistantSession,
  openNewAssistantModal,
  personaDirty,
  personaDraft,
  personaError,
  personaLoading,
  personaNotice,
  personaPreview,
  personaReloadToken,
  personaSaving,
  primaryAssistantId,
  requestAssistantConfirm,
  resetSelectedPersonaFiles,
  savePersonaFile,
  selectPersonaFile,
  selectedAssistant,
  selectedAssistantId,
  selectedAssistantRoot,
  sendQuickPromptToAssistant,
  setPersonaDraftText,
  setPrimaryAssistant,
  submitCustomAvatar,
  syncAssistantsScope,
  toggleAvatarPicker,
  type AssistantWorkspaceView,
  type PersonaFileName,
  assistantWorkspaceBusy,
  closeAssistantWorkspace,
  isAssistantWorkspaceOpen,
  openAssistantWorkspace,
} from "../assistantStore";
import { formatCount, formatPlural, formatRelativeTime } from "../format";
import { localizeHostError, tr } from "../i18n";
import { deviceContext, sessionLastActivityMs } from "../state";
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
  textTracking,
  touchSlop,
  inputFontSans,
} from "../theme";
import { stateColor } from "../ui/fleet";
import { Icon } from "../ui/icons";
import {
  ASSISTANT_AVATAR_PRESETS,
  AssistantAvatar,
  assistantAvatarPreset,
  InsetGroup,
  InsetRow,
  STUDIO_CONTENT_MAX,
  STUDIO_TOUCH_MIN,
  StudioEmpty,
  studioCompact,
  studioGutter,
  studioTitleSize,
  trackStudioWidth,
} from "../ui/studio";
import {
  LibraryActionButton,
  LibraryDetailHeader,
  LibraryFilterBar,
  LibraryInsetDivider,
  LibraryModalField,
  LibraryRefreshButton,
  LibraryToolbar,
  libraryBodyStyle,
  libraryTouchStyle,
} from "./LibraryChrome";
import { AssistantRoutinesSection } from "./RoutinesScene";
import {
  MarkdownDocumentEditor,
  MarkdownPreview,
  copyDocumentMarkdown,
  type MarkdownDocumentMode,
  visualEditBlock,
  VisualEditNotice,
} from "../ui/markdownEditor";
import type { MarkdownImageWorkspace } from "../ui/markdownDocumentImage";
import {
  MOTION_DURATION,
  paintTransition,
  pressTransition,
  tactileActiveStyle,
} from "../ui/motion";
import { PopupPresence, PopupOverlay } from "../ui/popupPresence";
import { FloatingNotice, DropdownMenu, ModalDialog, listRowHoverBg, menuSurfaceStyle, type DropdownMenuItem } from "../ui/overlays";
import {
  FieldInput,
  Badge,
  resolveTooltip,
  Button,
  IconButton,
  InlineConfirmBar,
  InputBox,
  SearchField,
  SegmentedTabs,
  SkeletonBlock,
  UnderlineTabs,
  focusRingStyle,
} from "../ui/primitives";

// Persona documents: editable visual Markdown by default; one toggle switches to
// raw source (or read-only preview when fidelity guards block visual editing).
const personaSourceMode = signal(false);
const personaVisualAttempt = signal(0);
/** Decided on the document as it loads, so the editor does not switch while the user types. */
const personaVisualBlock = computed(() => {
  activePersonaFile();
  personaVisualAttempt();
  if (personaLoading() || personaSourceMode()) return null;
  return visualEditBlock(untracked(() => personaDraft()));
});
const personaEditsVisually = () => !personaSourceMode() && !personaVisualBlock();
const personaDocumentMode = (): MarkdownDocumentMode => personaPreview() ? "preview"
  : personaEditsVisually() ? "visual" : "source";

function selectPersonaDocumentMode(mode: MarkdownDocumentMode): void {
  if (mode === personaDocumentMode()) return;
  if (mode === "visual") personaVisualAttempt.update(version => version + 1);
  if (mode !== "preview") personaSourceMode.set(mode === "source");
  personaPreview.set(mode === "preview");
}

const PERSONA_TAB_OPTIONS: ReadonlyArray<{
  value: PersonaFileName;
  label: string;
  accessibilityLabel: string;
}> = PERSONA_FILES.map(file => ({
  value: file,
  label: file,
  accessibilityLabel: `persona-tab-${file}`,
}));

const studioMenuOpen = signal(false);
const studioMenuAnchor = signal<ViewRef | null>(null);
const assistantSearch = signal("");

const visibleGalleryAssistants = computed(() => {
  const list = galleryAssistants();
  const q = assistantSearch().trim().toLowerCase();
  if (!q) return list;
  return list.filter(item =>
    item.name.toLowerCase().includes(q) ||
    (item.identity.vibe ?? "").toLowerCase().includes(q) ||
    (item.identity.creature ?? "").toLowerCase().includes(q) ||
    (item.description ?? "").toLowerCase().includes(q),
  );
});

function buildAssistantMenuItems(assistant: AssistantWorkspaceView): DropdownMenuItem[] {
  const isPrimary = primaryAssistantId() === assistant.id;
  const workspaceOpen = isAssistantWorkspaceOpen(assistant.id);
  const workspaceBusy = Boolean(assistantWorkspaceBusy());
  return [
    workspaceOpen
      ? {
          id: "close-workspace",
          label: tr("assistants.closeWorkspace"),
          icon: "close",
          disabled: workspaceBusy,
          accessibilityLabel: `assistant-close-${assistant.id}`,
          onSelect: () => {
            void closeAssistantWorkspace(assistant);
          },
        }
      : {
          id: "open-workspace",
          label: tr("assistants.openWorkspace"),
          icon: "folder-open",
          disabled: workspaceBusy,
          accessibilityLabel: `assistant-open-${assistant.id}`,
          onSelect: () => {
            void openAssistantWorkspace(assistant);
          },
        },
    {
      id: "set-primary",
      label: isPrimary ? tr("assistants.primaryAssistant") : tr("assistants.setAsPrimary"),
      icon: "pin",
      disabled: isPrimary || assistantsBusy(),
      accessibilityLabel: `assistant-set-primary-${assistant.id}`,
      onSelect: () => {
        void setPrimaryAssistant(assistant.id);
      },
    },
    {
      id: "reset-persona-files",
      label: tr("assistants.resetFiles"),
      icon: "refresh",
      separator: true,
      disabled: personaSaving() || assistantsBusy(),
      accessibilityLabel: "persona-reset-files",
      onSelect: () => {
        studioTab.set("persona");
        confirmingPersonaReset.set(true);
      },
    },
    {
      id: "reset",
      label: tr("assistants.resetWorkspace"),
      icon: "undo",
      disabled: assistantsBusy(),
      accessibilityLabel: `assistant-reset-${assistant.id}`,
      onSelect: () => {
        requestAssistantConfirm(assistant.id, "reset");
      },
    },
    {
      id: "delete",
      label: tr("assistants.deleteAssistant"),
      icon: "trash",
      danger: true,
      confirmDelete: true,
      confirmAccessibilityLabel: `assistant-delete-confirm-${assistant.id}`,
      disabled: isPrimary || assistantsBusy(),
      accessibilityLabel: `assistant-delete-${assistant.id}`,
      onSelect: () => {
        requestAssistantConfirm(assistant.id, "delete");
        void executeAssistantConfirm();
      },
    },
  ];
}

/**
 * Compact layout: the list is the landing and an assistant's page replaces it
 * (`assistantView` is "config"), with a back control. The regular layout shows
 * both side by side, so the view only decides what the compact layout draws.
 */
function compactDetailOpen(): boolean {
  return assistantView() === "config";
}

/** Hosted in the Library: the list is the landing and an open assistant replaces it, at every width. */
const assistantsEmbedded = signal(false);

/** The list and the editor take turns (a phone-sized scene, or the Library). */
function listDetailFlow(): boolean {
  return studioCompact() || assistantsEmbedded();
}

/** True while an open assistant's editor replaces the Library list (the Library hides its header). */
export function assistantDetailShown(): boolean {
  return assistantsEmbedded() && compactDetailOpen() && Boolean(selectedAssistant());
}

/** What the studio pane shows under the assistant's header. */
type StudioTab = "persona" | "sessions";
const studioTab = signal<StudioTab>("persona");

/** The row's one line of detail: the vibe and creature, as the desktop's card writes them. */
function assistantMeta(item: AssistantWorkspaceView): string {
  return [item.identity.vibe || item.description || tr("assistants.gallery.noVibe"), item.identity.creature]
    .filter(Boolean)
    .join(" · ");
}

function CompanionGalleryRow(props: { item: AssistantWorkspaceView; first: boolean }) {
  const isSelected = () => selectedAssistantId() === props.item.id;
  const isPrimary = () => primaryAssistantId() === props.item.id;

  return (
    <View
      style={{
        position: "relative",
        minHeight: assistantsEmbedded() ? 60 : STUDIO_TOUCH_MIN + space.sm,
        flexDirection: "row",
        alignItems: "center",
        paddingRight: assistantsEmbedded() ? space.md : 0,
        borderRadius: listDetailFlow() ? 0 : radii.md,
        borderCurve: "continuous",
        backgroundColor: isSelected() && !listDetailFlow() ? palette().panelHover : "transparent",
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
    >
      <If when={listDetailFlow() && !props.first}>
        <LibraryInsetDivider inset={assistantsEmbedded() ? 68 : 56} />
      </If>
      <View
        role="button"
        accessibilityLabel={`assistant-card-${props.item.id}`}
        accessibilityState={{ selected: isSelected() }}
        onPress={() => {
          studioMenuOpen.set(false);
          openAssistantConfig(props.item.id);
        }}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: assistantsEmbedded() ? 60 : STUDIO_TOUCH_MIN + space.sm,
          flexDirection: "row",
          alignItems: "center",
          gap: assistantsEmbedded() ? space.md : space.md,
          paddingLeft: assistantsEmbedded() ? space.lg : space.md,
          paddingRight: assistantsEmbedded() ? space.sm : space.md,
          paddingVertical: assistantsEmbedded() ? space.md : space.sm,
          cursor: "pointer",
          userSelect: "none",
          ...pressTransition(MOTION_DURATION.fast),
        }}
        activeStyle={tactileActiveStyle(0.99)}
        focusVisibleStyle={{ ...focusRingStyle(), outlineOffset: -2 }}
      >
        <AssistantAvatar
          avatar={props.item.identity.avatar}
          emoji={props.item.identity.emoji}
          name={props.item.name}
          size={assistantsEmbedded() ? 36 : 32}
          active={isSelected()}
          accessibilityLabel={`assistant-avatar-${props.item.id}`}
        />
        <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
          <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: space.sm }}>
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
            <If when={isPrimary()}>
              <Badge
                label={tr("common.primary")}
                size="xs"
                tone="accent"
                accessibilityLabel={`assistant-primary-dot-${props.item.id}`}
              />
            </If>
          </View>
          <Text
            style={{
              color: palette().textMuted,
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.4),
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {assistantMeta(props.item)}
          </Text>
        </View>
      </View>
      <If when={assistantsEmbedded()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
          <IconButton
            icon="message-circle"
            size="xs"
            tooltip={tr("assistants.chat")}
            accessibilityLabel={`assistant-row-chat-${props.item.id}`}
            style={libraryTouchStyle(true)}
            onPress={() => chatWithAssistant(props.item)}
          />
          <Icon name="chevron-right" size={12} color={palette().textMuted} />
        </View>
      </If>
      <If when={!assistantsEmbedded() && listDetailFlow()}>
        <View style={{ paddingRight: space.md }}>
          <Icon name="chevron-right" size={12} color={palette().textMuted} />
        </View>
      </If>
    </View>
  );
}

/** The desktop gallery's create card, as a quiet last row while there are fewer than three assistants. */
function CreateAssistantRow() {
  return (
    <View
      role="button"
      accessibilityLabel="assistants-create-card"
      onPress={() => {
        if (!assistantsBusy()) openNewAssistantModal();
      }}
      style={{
        position: "relative",
        minHeight: STUDIO_TOUCH_MIN + space.sm,
        flexDirection: "row",
        alignItems: "center",
        gap: space.md,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        borderRadius: studioCompact() ? 0 : radii.md,
        borderCurve: "continuous",
        cursor: "pointer",
        userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
      activeStyle={tactileActiveStyle(0.985)}
      focusVisibleStyle={{ ...focusRingStyle(), outlineOffset: -2 }}
    >
      <If when={studioCompact() && assistants().length > 0}>
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 56,
            right: 0,
            height: 1,
            backgroundColor: palette().borderSubtle,
            pointerEvents: "none",
          }}
        />
      </If>
      <View style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}>
        <Icon name="plus" size={16} color={palette().textMuted} />
      </View>
      <Text
        style={{
          flex: 1,
          minWidth: 0,
          color: palette().textSecondary,
          fontSize: textSize(14),
          lineHeight: textLineHeight(14, 1.3),
          numberOfLines: 1,
          textOverflow: "ellipsis",
        }}
      >
        {tr("assistants.newAssistant")}
      </Text>
    </View>
  );
}

function CompanionsRail() {
  return (
    <View
      style={{
        width: studioCompact() ? "100%" : 264,
        flex: studioCompact() ? 1 : undefined,
        flexShrink: 0,
        minHeight: 0,
        borderRightWidth: studioCompact() ? 0 : 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().canvas,
      }}
    >
      <View
        style={{
          paddingHorizontal: studioCompact() ? studioGutter() : 16,
          paddingTop: studioCompact() ? 20 : 20,
          paddingBottom: 12,
          gap: 12,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "baseline", gap: 8 }}>
            <Text
              role="header"
              style={{
                flexShrink: 1,
                minWidth: 0,
                color: palette().text,
                fontSize: textSize(studioCompact() ? studioTitleSize() : 17),
                fontWeight: "600",
                letterSpacing: textTracking(studioCompact() ? studioTitleSize() : 17),
                lineHeight: textLineHeight(studioCompact() ? studioTitleSize() : 17, 1.25),
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {tr("assistants.title")}
            </Text>
            <Text
              style={{
                flexShrink: 0,
                color: palette().textMuted,
                fontSize: textSize(13),
                lineHeight: textLineHeight(13, 1.3),
                fontVariant: ["tabular-nums"],
              }}
            >
              {formatCount(assistants().length)}
            </Text>
          </View>
          <IconButton
            icon="refresh"
            size="sm"
            tooltip={tr("assistants.refreshTooltip")}
            disabled={assistantsLoading()}
            accessibilityLabel="assistants-refresh"
            style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
            onPress={() => void loadAssistants()}
          />
          <IconButton
            icon="plus"
            size="sm"
            tooltip={tr("assistants.newAssistant")}
            disabled={assistantsBusy()}
            accessibilityLabel="assistants-new"
            style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
            onPress={openNewAssistantModal}
          />
        </View>

        <If when={assistantsNotice()}>
          {notice => (
            <FloatingNotice tone="success" message={notice()} />
          )}
        </If>
        <If when={assistantsError() && assistants().length > 0 ? assistantsError() : ""}>
          {err => (
            <FloatingNotice tone="danger" message={localizeHostError(err())} />
          )}
        </If>
      </View>

      <Scroll smoothWheel style={{ flex: 1, minHeight: 0 }}>
        <View
          style={{
            paddingHorizontal: studioCompact() ? studioGutter() : space.sm,
            paddingBottom: space.lg,
            gap: studioCompact() ? 0 : space.hair,
          }}
        >
          <If when={assistantsLoading() && assistants().length === 0}>
            <View style={{ gap: space.sm, paddingVertical: space.xs }}>
              <SkeletonBlock height={52} borderRadius={radii.md} />
              <SkeletonBlock height={52} borderRadius={radii.md} />
            </View>
          </If>
          <If when={!assistantsLoading() && assistants().length === 0}>
            <StudioEmpty
              icon={assistantsError() ? "alert-circle" : "agent"}
              tone={assistantsError() ? "danger" : "neutral"}
              message={
                assistantsError()
                  ? tr("assistants.unavailableTitle")
                  : tr("assistants.noneYetTitle")
              }
              detail={
                assistantsError()
                  ? localizeHostError(assistantsError())
                  : tr("assistants.noneYetSubtitle")
              }
              action={
                <Button
                  label={assistantsError() ? tr("common.retry") : tr("assistants.newAssistant")}
                  variant="secondary"
                  size="sm"
                  onPress={() => {
                    if (assistantsError()) void loadAssistants();
                    else openNewAssistantModal();
                  }}
                />
              }
            />
          </If>
          <If when={assistants().length > 0}>
            <View
              style={
                studioCompact()
                  ? {
                      borderRadius: radii.lg,
                      borderCurve: "continuous",
                      borderWidth: 1,
                      borderColor: palette().borderSubtle,
                      backgroundColor: palette().panelRaised,
                      overflow: "hidden",
                    }
                  : { gap: 2 }
              }
            >
              <Each of={galleryAssistants()} key={item => item.id}>
                {(item, idx) => <CompanionGalleryRow item={item()} first={idx() === 0} />}
              </Each>
              <If when={assistants().length < 3}>
                <CreateAssistantRow />
              </If>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}

/** The Library's Assistants tab: clean uniform action bar, adaptive search (> 6), and inset list. */
function AssistantLibraryList() {
  const showSearch = () => assistants().length > 6 || assistantSearch().trim().length > 0;
  return (
    <Scroll smoothWheel style={{ flex: 1, minHeight: 0 }}>
      <LibraryToolbar
        accessibilityLabel="assistants-toolbar"
        primary={
          <>
            <LibraryRefreshButton
              tooltip={tr("assistants.refreshTooltip")}
              disabled={assistantsLoading()}
              accessibilityLabel="assistants-refresh"
              onPress={() => void loadAssistants()}
            />
            <LibraryActionButton
              label={tr("assistants.newAssistant")}
              leadingIcon="plus"
              disabled={assistantsBusy()}
              accessibilityLabel="assistants-new"
              onPress={openNewAssistantModal}
            />
          </>
        }
      />
      <If when={showSearch()}>
        <LibraryFilterBar>
          <SearchField
            surface="filter"
            size="sm"
            pill={false}
            value={assistantSearch()}
            placeholder={tr("assistants.searchPlaceholder")}
            accessibilityLabel="assistants-search-input"
            style={{ flex: 1, minWidth: 0, ...(libraryTouchStyle() ?? {}) }}
            onChange={val => assistantSearch.set(val)}
          />
        </LibraryFilterBar>
      </If>
      <View style={libraryBodyStyle()}>
        <If when={assistantsNotice()}>
          {notice => (
            <FloatingNotice
              tone="neutral"
              icon="check-circle"
              message={notice()}
              onDismiss={() => assistantsNotice.set("")}
            />
          )}
        </If>
        <If when={assistantsError() && assistants().length > 0 ? assistantsError() : ""}>
          {err => <FloatingNotice tone="danger" message={localizeHostError(err())} />}
        </If>
        <If when={assistantsLoading() && assistants().length === 0}>
          <View style={{ gap: space.sm }}>
            <SkeletonBlock height={60} borderRadius={radii.lg} />
            <SkeletonBlock height={60} borderRadius={radii.lg} />
          </View>
        </If>
        <If when={!assistantsLoading() && assistants().length === 0}>
          <StudioEmpty
            icon={assistantsError() ? "alert-circle" : "agent"}
            tone={assistantsError() ? "danger" : "neutral"}
            message={assistantsError() ? tr("assistants.unavailableTitle") : tr("assistants.noneYetTitle")}
            detail={assistantsError() ? localizeHostError(assistantsError()) : tr("assistants.noneYetSubtitle")}
            action={
              assistantsError() ? (
                <Button
                  label={tr("common.retry")}
                  variant="secondary"
                  size="sm"
                  pill={false}
                  accessibilityLabel="assistants-empty-action"
                  style={libraryTouchStyle()}
                  onPress={() => void loadAssistants()}
                />
              ) : undefined
            }
          />
        </If>
        <If when={assistants().length > 0 && visibleGalleryAssistants().length === 0}>
          <StudioEmpty
            icon="search"
            message={tr("common.noMatchingOptions")}
            action={
              <Button
                label={tr("common.clearSearch")}
                variant="secondary"
                size="sm"
                pill={false}
                style={libraryTouchStyle()}
                onPress={() => assistantSearch.set("")}
              />
            }
          />
        </If>
        <If when={visibleGalleryAssistants().length > 0}>
          <InsetGroup accessibilityLabel="assistants-list">
            <Each of={visibleGalleryAssistants()} key={item => item.id}>
              {(item, idx) => <CompanionGalleryRow item={item()} first={idx() === 0} />}
            </Each>
          </InsetGroup>
        </If>
      </View>
    </Scroll>
  );
}

const avatarAnchor = signal<ViewRef | null>(null);

function identityStatusText(): string {
  switch (identitySaveStatus()) {
    case "saving":
      return tr("assistants.avatar.saving");
    case "saved":
      return tr("assistants.avatar.saved");
    case "error":
      return tr("assistants.avatar.saveFailed");
    default:
      return "";
  }
}

function avatarOptionStyle(selected: boolean) {
  const tile = compactLayout() ? layout.touchTarget : 34;
  return {
    width: tile,
    height: tile,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    borderRadius: radii.md,
    borderCurve: "continuous" as const,
    borderWidth: 1,
    borderColor: selected ? palette().borderStrong : "transparent",
    backgroundColor: selected ? listRowHoverBg() : "transparent",
    cursor: "pointer" as const,
    userSelect: "none" as const,
    ...pressTransition(MOTION_DURATION.fast),
  };
}

function AvatarPickerLabel(props: { label: string }) {
  return (
    <Text
      style={{
        color: palette().textMuted,
        fontSize: textSize(12),
        fontWeight: "500",
        lineHeight: textLineHeight(12, 1.3),
      }}
    >
      {props.label}
    </Text>
  );
}

/**
 * The header avatar is the avatar picker: the desktop's official artwork, its
 * emoji presets and one custom symbol. Every choice is written into
 * IDENTITY.md at once (`chooseAvatarPreset` / `chooseAvatarEmoji`).
 */
function AvatarPicker(props: { assistant: AssistantWorkspaceView; size: number }) {
  const selectedPreset = () => props.assistant.identity.avatar || !props.assistant.identity.emoji
    ? assistantAvatarPreset(props.assistant.identity.avatar)
    : null;
  return (
    <View style={{ flexShrink: 0 }}>
      <View
        ref={el => avatarAnchor.set(el)}
        role="button"
        accessibilityLabel="assistant-avatar-change"
        accessibilityState={{ expanded: avatarPickerOpen() }}
        hitSlop={touchSlop(props.size)}
        tooltip={resolveTooltip(tr("assistants.avatar.title"))}
        onPress={toggleAvatarPicker}
        style={{
          position: "relative",
          borderRadius: radii.pill,
          cursor: "pointer",
          userSelect: "none",
          ...pressTransition(MOTION_DURATION.fast),
        }}
        activeStyle={tactileActiveStyle(0.96)}
        focusVisibleStyle={focusRingStyle()}
      >
        <AssistantAvatar
          avatar={props.assistant.identity.avatar}
          emoji={props.assistant.identity.emoji}
          name={props.assistant.name}
          size={props.size}
        />
        <View
          style={{
            position: "absolute",
            right: -space.hair,
            bottom: -space.hair,
            width: 16,
            height: 16,
            borderRadius: radii.pill,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().canvas,
            pointerEvents: "none",
          }}
        >
          <Icon name="edit" size={10} color={palette().textMuted} />
        </View>
      </View>
      <PopupPresence when={avatarPickerOpen()}>
        <PopupOverlay
          anchor={avatarAnchor()}
          placement="bottom"
          align="start"
          offset={space.sm}
          margin={space.sm}
          onPressOutside={() => avatarPickerOpen.set(false)}
          onCancel={() => avatarPickerOpen.set(false)}
        >
          <View
            role="dialog"
            accessibilityLabel="assistant-avatar-picker"
            style={{
              ...menuSurfaceStyle(),
              width: compactLayout() ? 300 : 320,
              maxWidth: "100%",
              gap: space.md,
              padding: space.lg,
            }}
          >
            <Text
              style={{
                color: palette().text,
                fontSize: textSize(13),
                fontWeight: "600",
                lineHeight: textLineHeight(13, 1.3),
              }}
            >
              {tr("assistants.avatar.title")}
            </Text>
            <View style={{ gap: space.xs }}>
              <AvatarPickerLabel label={tr("assistants.avatar.official")} />
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.hair }}>
                <Each of={ASSISTANT_AVATAR_PRESETS} key={item => item}>
                  {preset => (
                    <View
                      role="button"
                      accessibilityLabel={`assistant-avatar-preset-${preset()}`}
                      accessibilityState={{ selected: selectedPreset() === preset() }}
                      hitSlop={touchSlop(34)}
                      onPress={() => void chooseAvatarPreset(preset())}
                      style={avatarOptionStyle(selectedPreset() === preset())}
                      hoverStyle={compactLayout() ? undefined : { backgroundColor: listRowHoverBg() }}
                      activeStyle={tactileActiveStyle(0.95)}
                      focusVisibleStyle={focusRingStyle()}
                    >
                      <AssistantAvatar avatar={preset()} size={26} />
                    </View>
                  )}
                </Each>
              </View>
            </View>
            <View style={{ gap: space.xs }}>
              <AvatarPickerLabel label={tr("assistants.avatar.emoji")} />
              <View
                style={{
                  display: "grid",
                  gridTemplateColumns: compactLayout() ? "repeat(6, minmax(0, 1fr))" : "repeat(8, minmax(0, 1fr))",
                  gap: space.hair,
                }}
              >
                <Each of={[...ASSISTANT_EMOJI_PRESETS]} key={item => item}>
                  {(emoji, index) => (
                    <View
                      role="button"
                      accessibilityLabel={`assistant-avatar-emoji-${index()}`}
                      accessibilityState={{
                        selected: !props.assistant.identity.avatar && props.assistant.identity.emoji === emoji(),
                      }}
                      hitSlop={touchSlop(34)}
                      onPress={() => void chooseAvatarEmoji(emoji())}
                      style={avatarOptionStyle(
                        !props.assistant.identity.avatar && props.assistant.identity.emoji === emoji(),
                      )}
                      hoverStyle={compactLayout() ? undefined : { backgroundColor: listRowHoverBg() }}
                      activeStyle={tactileActiveStyle(0.95)}
                      focusVisibleStyle={focusRingStyle()}
                    >
                      <Text style={{ fontSize: textSize(16), lineHeight: textLineHeight(16, 1.2) }}>
                        {emoji()}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <InputBox
                size="sm"
                variant="soft"
                value={avatarCustomInput()}
                placeholder={tr("assistants.avatar.customPlaceholder")}
                accessibilityLabel="assistant-avatar-custom"
                style={{ flex: 1, minWidth: 0 }}
                onChange={val => avatarCustomInput.set(val)}
                onSubmit={() => void submitCustomAvatar()}
              />
              <Button
                label={tr("assistants.avatar.useCustom")}
                variant="secondary"
                size="sm"
                pill={false}
                disabled={!avatarCustomInput().trim()}
                accessibilityLabel="assistant-avatar-custom-apply"
                style={libraryTouchStyle()}
                onPress={() => void submitCustomAvatar()}
              />
            </View>
            <If when={identityStatusText()}>
              {status => (
                <Text
                  accessibilityLabel="assistant-identity-status"
                  style={{
                    color: identitySaveStatus() === "error" ? stateColor("failed") : palette().textMuted,
                    fontSize: textSize(12),
                    lineHeight: textLineHeight(12, 1.4),
                  }}
                >
                  {status()}
                </Text>
              )}
            </If>
          </View>
        </PopupOverlay>
      </PopupPresence>
    </View>
  );
}

/** The header name, pressed to edit in place: Return or leaving the field saves, Escape cancels. */
function AssistantNameEditor(props: { assistant: AssistantWorkspaceView }) {
  return (
    <If
      when={editingAssistantName()}
      else={
        <View
          role="button"
          accessibilityLabel="assistant-name-edit"
          hitSlop={touchSlop(32)}
          tooltip={resolveTooltip(tr("assistants.renameTooltip"))}
          onPress={beginAssistantNameEdit}
          style={{
            flexShrink: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            marginHorizontal: -space.xs,
            paddingHorizontal: space.xs,
            borderRadius: radii.sm,
            borderCurve: "continuous",
            cursor: "text",
            userSelect: "none",
            ...pressTransition(MOTION_DURATION.fast),
          }}
          hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
          activeStyle={tactileActiveStyle(0.985)}
          focusVisibleStyle={focusRingStyle()}
        >
          <Text
            style={{
              flexShrink: 1,
              minWidth: 0,
              color: palette().text,
              fontSize: textSize(studioCompact() ? 17 : 22),
              fontWeight: "600",
              letterSpacing: textTracking(studioCompact() ? 17 : 22),
              lineHeight: textLineHeight(studioCompact() ? 17 : 22, 1.25),
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {props.assistant.identity.name || props.assistant.name}
          </Text>
        </View>
      }
    >
      <FieldInput
        value={assistantNameDraft()}
        autoFocus={true}
        accessibilityLabel="assistant-name-input"
        submitBehavior="submit"
        style={{
          flex: 1,
          minWidth: 0,
          height: textLineHeight(22, 1.25),
          marginHorizontal: -space.xs,
          paddingHorizontal: space.xs,
          borderRadius: radii.sm,
          borderWidth: 1,
          borderColor: palette().fieldFocusBorder,
          backgroundColor: palette().inputBg,
          color: palette().text,
          placeholderColor: palette().textMuted,
          caretColor: palette().accent,
          fontFamily: inputFontSans(),
          fontSize: textSize(studioCompact() ? 17 : 22),
          fontWeight: "600",
        }}
        onChange={event => assistantNameDraft.set(event.value)}
        onSubmit={() => void commitAssistantNameEdit()}
        onBlur={() => void commitAssistantNameEdit()}
        onKeyPress={event => {
          if (event.key === "Escape") cancelAssistantNameEdit();
        }}
      />
    </If>
  );
}

/** Unified underline tabs matching the Library top bar (`palette().text` active underline). */
function StudioTabs() {
  return (
    <UnderlineTabs
      size="sm"
      style={{ borderBottomWidth: 0 }}
      options={[
        { value: "persona" as StudioTab, label: tr("assistants.tab.persona"), accessibilityLabel: "assistant-tab-persona" },
        { value: "sessions" as StudioTab, label: tr("assistants.page.sessionsTitle"), accessibilityLabel: "assistant-tab-sessions" },
      ]}
      value={studioTab()}
      onChange={next => studioTab.set(next)}
    />
  );
}

/** The assistant's own sessions (`list_persisted_sessions_page` for its workspace), newest first. */
function AssistantSessionsPane(props: { assistant: AssistantWorkspaceView }) {
  return (
    <Scroll
      smoothWheel
      style={{ flex: 1, minHeight: 0 }}
      contentStyle={{ paddingHorizontal: studioGutter(), paddingTop: space.xl, paddingBottom: space.lg, alignItems: "center" }}
    >
      <View style={{ width: "100%", maxWidth: STUDIO_CONTENT_MAX, gap: space.lg }}>
        <View style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 28, paddingHorizontal: space.xs }}>
            <Text
              style={{
                flex: 1,
                minWidth: 0,
                color: palette().textSecondary,
                fontSize: textSize(13),
                fontWeight: "600",
                lineHeight: textLineHeight(13, 1.3),
              }}
            >
              {assistantSessionsState() === "ready" && assistantSessions().length > 0
                ? formatPlural(assistantSessions().length, "format.sessionOne", "format.sessionOther")
                : tr("assistants.page.sessionsTitle")}
            </Text>
            <LibraryRefreshButton
              tooltip={tr("assistants.page.sessionsRefresh")}
              disabled={assistantSessionsState() === "loading"}
              accessibilityLabel="assistant-sessions-refresh"
              onPress={() => void loadAssistantSessions(props.assistant)}
            />
          </View>
          <If
            when={assistantSessionsState() === "ready" && assistantSessions().length > 0}
            else={
              <Text
                style={{
                  paddingVertical: space.md,
                  paddingHorizontal: space.xs,
                  color: assistantSessionsState() === "error" ? stateColor("failed") : palette().textSecondary,
                  fontSize: textSize(13),
                  lineHeight: textLineHeight(13, 1.45),
                }}
              >
                {assistantSessionsState() === "error"
                  ? tr("assistants.page.sessionsFailed", {
                      error: localizeHostError(assistantSessionsError()),
                    })
                  : assistantSessionsState() === "ready"
                    ? tr("assistants.page.sessionsEmpty")
                    : tr("common.loading")}
              </Text>
            }
          >
            <InsetGroup>
              <Each of={assistantSessions()} key={item => item.sessionId}>
                {(session, index) => (
                  <InsetRow
                    first={index() === 0}
                    label={session().sessionName || tr("assistants.page.untitledSession")}
                    value={formatRelativeTime(sessionLastActivityMs(session()))}
                    chevron
                    accessibilityLabel={`assistant-session-${session().sessionId}`}
                    onPress={() => void openAssistantSession(props.assistant, session().sessionId)}
                  />
                )}
              </Each>
            </InsetGroup>
          </If>
        </View>
        <If when={assistantCatalogDevice() === deviceContext()}>
          <AssistantRoutinesSection
            workspace={{ workspaceId: props.assistant.id, workspacePath: props.assistant.rootPath }}
            assistantSessions={assistantSessions}
          />
        </If>
      </View>
    </Scroll>
  );
}

function personaNoticeTone(notice: string): "info" | "success" {
  return notice === tr("assistants.store.personaReset") ? "success" : "info";
}

function personaImageWorkspace(assistant: AssistantWorkspaceView): MarkdownImageWorkspace {
  return { deviceId: deviceContext(), workspaceId: assistant.id, workspacePath: assistant.rootPath, remote: false };
}

function PersonaStudioPane() {
  const modeOptions = () => [
    { value: "preview" as MarkdownDocumentMode, label: tr("common.preview"), accessibilityLabel: "persona-preview" },
    { value: "visual" as MarkdownDocumentMode, label: tr("doc.richText"), accessibilityLabel: "persona-rich-text" },
    { value: "source" as MarkdownDocumentMode, label: tr("doc.source"), accessibilityLabel: "persona-source" },
  ];
  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: palette().canvas }}>
      <If
        when={selectedAssistant()}
        else={
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32 }}>
            <StudioEmpty
              icon="sparkles"
              message={tr("assistants.emptyTitle")}
              detail={tr("assistants.emptySubtitle")}
              action={
                <Button
                  label={tr("assistants.newAssistant")}
                  variant="secondary"
                  size="sm"
                  pill={false}
                  onPress={openNewAssistantModal}
                />
              }
            />
          </View>
        }
      >
        {assistant => (
          <View style={{ flex: 1, minHeight: 0 }}>
            <LibraryDetailHeader
              showBack={listDetailFlow()}
              backLabel={tr("assistants.title")}
              backAccessibilityLabel="assistants-back"
              onBack={openAssistantGallery}
              leading={<AvatarPicker assistant={assistant()} size={44} />}
              title={
                <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: space.sm }}>
                  <AssistantNameEditor assistant={assistant()} />
                  <If when={primaryAssistantId() === assistant().id && !editingAssistantName()}>
                    <Badge label={tr("common.primary")} size="xs" tone="accent" pill />
                  </If>
                </View>
              }
              subtitle={
                <>
                  <Text
                    style={{
                      color: palette().textSecondary,
                      fontSize: textSize(13),
                      lineHeight: textLineHeight(13, 1.4),
                      maxWidth: 520,
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {[
                      assistant().identity.vibe ||
                        assistant().description ||
                        tr("assistants.personaStudio"),
                      assistant().identity.creature,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                  <If when={identitySaveStatus() === "error" ? identitySaveError() : ""}>
                    {err => (
                      <FloatingNotice tone="danger" message={`${tr("assistants.avatar.saveFailed")} ${localizeHostError(err())}`} />
                    )}
                  </If>
                </>
              }
              actions={
                <>
                  <LibraryActionButton
                    label={tr("assistants.chat")}
                    variant="secondary"
                    leadingIcon="message-circle"
                    accessibilityLabel={`assistant-chat-${assistant().id}`}
                    onPress={() => chatWithAssistant(assistant())}
                  />
                  <View ref={el => studioMenuAnchor.set(el)} style={{ flexShrink: 0 }}>
                    <IconButton
                      icon="more"
                      size="sm"
                      tooltip={tr("assistants.actions")}
                      active={studioMenuOpen()}
                      accessibilityLabel={`assistant-actions-${assistant().id}`}
                      style={libraryTouchStyle(true)}
                      onPress={() => studioMenuOpen.update(open => !open)}
                    />
                  </View>
                  <DropdownMenu
                    open={studioMenuOpen()}
                    anchor={studioMenuAnchor()}
                    placement="bottom"
                    align="end"
                    items={buildAssistantMenuItems(assistant())}
                    onClose={() => studioMenuOpen.set(false)}
                  />
                </>
              }
              extra={
                <View style={{ gap: space.sm }}>
                  <If when={listDetailFlow() ? assistantsNotice() : ""}>
                    {notice => <FloatingNotice tone="success" message={notice()} />}
                  </If>
                  <If when={listDetailFlow() ? assistantsError() : ""}>
                    {err => (
                      <FloatingNotice tone="danger" message={localizeHostError(err())} />
                    )}
                  </If>
                  <If
                    when={
                      confirmingAssistantAction()?.id === assistant().id
                        ? confirmingAssistantAction()
                        : null
                    }
                  >
                    {confirm => (
                      <InlineConfirmBar
                        message={
                          confirm().kind === "delete"
                            ? tr("assistants.deleteConfirmMessage", { name: assistant().name })
                            : tr("assistants.resetConfirmMessage", { name: assistant().name })
                        }
                        confirmLabel={
                          confirm().kind === "delete"
                            ? tr("common.confirmDelete")
                            : tr("assistants.confirmReset")
                        }
                        danger={confirm().kind === "delete"}
                        onCancel={cancelAssistantConfirm}
                        onConfirm={() => void executeAssistantConfirm()}
                      />
                    )}
                  </If>
                </View>
              }
              tabs={<StudioTabs />}
            />

            <If
              when={studioTab() === "sessions"}
              else={
                <>
                    {/* Centered 720px persona document control bar (file switcher + view mode + copy + save). */}
                    <View
                      style={{
                        paddingHorizontal: studioGutter(),
                        paddingTop: space.lg,
                        paddingBottom: space.sm,
                        backgroundColor: palette().canvas,
                        alignItems: "center",
                      }}
                    >
                      <View
                        style={{
                          width: "100%",
                          maxWidth: STUDIO_CONTENT_MAX,
                          alignSelf: "center",
                          gap: space.sm,
                        }}
                      >
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            flexWrap: "wrap",
                            gap: space.sm,
                          }}
                        >
                          <Scroll smoothWheel horizontal scrollbar={false} style={{ maxWidth: "100%", minWidth: 0 }}>
                            <SegmentedTabs
                              size="sm"
                              options={PERSONA_TAB_OPTIONS}
                              value={activePersonaFile()}
                              onChange={selectPersonaFile}
                            />
                          </Scroll>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              flexShrink: 0,
                              gap: space.xs,
                            }}
                          >
                            <If when={personaLoading() || personaDirty()}>
                              <Text
                                style={{
                                  ...textStyle("caption", {
                                    color: personaDirty() ? stateColor("needs_you") : palette().textMuted,
                                  }),
                                  marginRight: space.xs,
                                }}
                              >
                                {personaLoading() ? tr("common.loading") : tr("assistants.unsavedChanges")}
                              </Text>
                            </If>
                            <LibraryActionButton
                              label={personaSaving() ? tr("common.saving") : tr("common.save")}
                              variant={personaDirty() ? "primary" : "secondary"}
                              loading={personaSaving()}
                              disabled={personaSaving() || !personaDirty()}
                              accessibilityLabel="persona-save"
                              onPress={() => void savePersonaFile()}
                            />
                          </View>
                        </View>
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: space.sm,
                            paddingBottom: space.sm,
                            borderBottomWidth: 1,
                            borderColor: palette().borderSubtle,
                          }}
                        >
                          <SegmentedTabs
                            size="xs"
                            options={modeOptions()}
                            value={personaDocumentMode()}
                            onChange={selectPersonaDocumentMode}
                          />
                          <IconButton
                            icon="copy"
                            size="xs"
                            tooltip={tr("doc.copyMarkdown")}
                            accessibilityLabel="persona-copy-markdown"
                            disabled={personaLoading()}
                            style={libraryTouchStyle(true)}
                            onPress={() => void copyDocumentMarkdown(personaDraft())}
                          />
                        </View>
                      </View>
                    </View>

                    <If when={confirmingPersonaReset()}>
                      <View
                        style={{
                          paddingHorizontal: studioGutter(),
                          paddingBottom: space.sm,
                          backgroundColor: palette().canvas,
                          alignItems: "center",
                        }}
                      >
                        <View style={{ width: "100%", maxWidth: STUDIO_CONTENT_MAX, alignSelf: "center" }}>
                          <InlineConfirmBar
                            message={tr("assistants.resetFilesConfirmMessage")}
                            confirmLabel={tr("assistants.confirmResetFiles")}
                            onCancel={() => {
                              confirmingPersonaReset.set(false);
                            }}
                            onConfirm={() => {
                              void resetSelectedPersonaFiles();
                            }}
                          />
                        </View>
                      </View>
                    </If>

                    <If when={personaNotice()}>
                      {notice => (
                        <FloatingNotice
                          tone={personaNoticeTone(notice())}
                          message={notice()}
                        />
                      )}
                    </If>
                    <If when={personaError()}>
                      {err => (
                        <FloatingNotice
                          tone="danger"
                          message={localizeHostError(err())}
                        />
                      )}
                    </If>

                    {/* Flush-aligned Editor & Preview Canvas */}
                    <View style={{ flex: 1, minHeight: 0, backgroundColor: palette().canvas }}>
                      <If
                        when={personaDocumentMode() === "preview"}
                        else={
                          <View
                            style={{
                              flex: 1,
                              minHeight: 0,
                              paddingHorizontal: studioGutter(),
                              paddingBottom: space.sm,
                              alignItems: "center",
                            }}
                          >
                            <View
                              style={{
                                flex: 1,
                                minHeight: 0,
                                width: "100%",
                                maxWidth: STUDIO_CONTENT_MAX,
                                alignSelf: "center",
                              }}
                            >
                              <If
                                when={personaDocumentMode() === "visual"}
                                else={
                                  <View style={{ flex: 1, minHeight: 0, gap: space.sm }}>
                                    <If when={personaVisualBlock()}>
                                      {block => <VisualEditNotice block={block()} inset={0} />}
                                    </If>
                                    <FieldInput
                                      value={personaDraft()}
                                      placeholder={tr("assistants.editorPlaceholder", {
                                        file: activePersonaFile(),
                                      })}
                                      accessibilityLabel="persona-editor-input"
                                      multiline={true}
                                      submitBehavior="newline"
                                      style={{
                                        flex: 1,
                                        minHeight: 190,
                                        paddingTop: space.xs,
                                        color: palette().text,
                                        placeholderColor: palette().textMuted,
                                        caretColor: palette().accent,
                                        fontFamily: fontMono(),
                                        fontSize: compactLayout() ? Math.max(16, textSize(13)) : textSize(13),
                                        lineHeight: textLineHeight(13, 1.62),
                                      }}
                                      onChange={event => setPersonaDraftText(event.value)}
                                    />
                                  </View>
                                }
                              >
                                <MarkdownDocumentEditor
                                  documentKey={joinPersonaFilePath(assistant().rootPath, activePersonaFile())}
                                  documentPath={joinPersonaFilePath(assistant().rootPath, activePersonaFile())}
                                  workspaceRoot={assistant().rootPath || activeWorkspace()?.rootPath || undefined}
                                  documentName={activePersonaFile()}
                                  text={personaDraft()}
                                  onChange={setPersonaDraftText}
                                  onSave={() => {
                                    if (personaDirty() && !personaSaving()) void savePersonaFile();
                                  }}
                                  accessibilityLabel="persona-editor-input"
                                  placeholder={tr("assistants.editorPlaceholder", { file: activePersonaFile() })}
                                  compact={true}
                                  inset={0}
                                  imageWorkspace={personaImageWorkspace(assistant())}
                                  ai={{ documentKey: JSON.stringify(["persona", deviceContext(), assistant().id, activePersonaFile()]),
                                    target: deviceContext() || null }}
                                />
                              </If>
                            </View>
                          </View>
                        }
                      >
                        <Scroll
                          smoothWheel
                          style={{ flex: 1, minHeight: 0 }}
                          contentStyle={{ paddingHorizontal: studioGutter(), paddingTop: space.sm, paddingBottom: space.xl, alignItems: "center" }}
                        >
                          <View
                            style={{
                              width: "100%",
                              maxWidth: STUDIO_CONTENT_MAX,
                            }}
                          >
                            <If
                              when={personaDraft().trim()}
                              else={
                                <View style={{ alignItems: "center", paddingVertical: space.xxl, gap: space.sm }}>
                                  <Icon name="file-text" size={28} color={palette().textMuted} />
                                  <Text
                                    style={{
                                      color: palette().textSecondary,
                                      fontSize: textSize(13),
                                      lineHeight: textLineHeight(13, 1.48),
                                      textAlign: "center",
                                    }}
                                  >
                                    {tr("assistants.emptyPreview")}
                                  </Text>
                                </View>
                              }
                            >
                              {md => (
                                <MarkdownPreview
                                  markdown={md()}
                                  documentPath={joinPersonaFilePath(assistant().rootPath, activePersonaFile())}
                                  workspaceRoot={assistant().rootPath || activeWorkspace()?.rootPath || undefined}
                                  links="report"
                                  onOpenWorkspacePath={target => {
                                    void revealPath(target);
                                    navigateScene("files");
                                  }}
                                  imageWorkspace={personaImageWorkspace(assistant())}
                                  onLinkPress={event => {
                                    const baseDir = assistant().rootPath || activeWorkspace()?.rootPath || "";
                                    const resolved = resolveWorkspaceMarkdownLink(
                                      event.url,
                                      baseDir,
                                      isRemoteWorkspace(activeWorkspace()),
                                    );
                                    if (resolved.kind === "external") {
                                      void openUrl(resolved.target).catch(() => undefined);
                                    } else if (resolved.kind === "workspace") {
                                      void revealPath(resolved.target);
                                      navigateScene("files");
                                    }
                                  }}
                                />
                              )}
                            </If>
                          </View>
                        </Scroll>
                      </If>
                    </View>
                </>
              }
            >
              <AssistantSessionsPane assistant={assistant()} />
            </If>

            {/* Quick message: one quiet field on the canvas. */}
            <View
              style={{
                paddingHorizontal: studioGutter(),
                paddingTop: space.sm,
                paddingBottom: space.lg,
                alignItems: "center",
              }}
            >
              <View
                style={{
                  width: "100%",
                  maxWidth: STUDIO_CONTENT_MAX,
                  alignSelf: "center",
                  minHeight: STUDIO_TOUCH_MIN + space.xs,
                  borderRadius: radii.lg,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  backgroundColor: palette().panelRaised,
                  paddingLeft: space.lg,
                  paddingRight: space.sm,
                  paddingVertical: space.xs,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  ...paintTransition(MOTION_DURATION.fast),
                }}
                focusWithinStyle={{ borderColor: palette().fieldFocusBorder }}
              >
                <FieldInput
                  value={assistantQuickPrompt()}
                  placeholder={tr("assistants.messagePlaceholder", { name: assistant().name })}
                  accessibilityLabel="assistant-quick-prompt"
                  submitBehavior="submit"
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: palette().text,
                    placeholderColor: palette().textMuted,
                    caretColor: palette().accent,
                    fontFamily: inputFontSans(),
                    fontSize: compactLayout() ? Math.max(16, textSize(14)) : textSize(14),
                    lineHeight: textLineHeight(14, 1.45),
                  }}
                  onChange={event => assistantQuickPrompt.set(event.value)}
                  onSubmit={() => void sendQuickPromptToAssistant()}
                />
                <LibraryActionButton
                  label={assistantQuickSending() ? tr("common.sending") : tr("common.send")}
                  variant={personaDirty() ? "secondary" : "primary"}
                  leadingIcon="arrow-up"
                  loading={assistantQuickSending()}
                  disabled={assistantQuickSending() || !assistantQuickPrompt().trim()}
                  accessibilityLabel="assistant-quick-send"
                  onPress={() => void sendQuickPromptToAssistant()}
                />
              </View>
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

function NewAssistantModal() {
  const submit = () => {
    if (!assistantsBusy()) void createAssistant();
  };
  return (
    <ModalDialog
      open={newAssistantModalOpen()}
      size="sm"
      title={tr("assistants.newModalTitle")}
      accessibilityLabel="new-assistant-modal"
      onClose={closeNewAssistantModal}
      onSubmit={submit}
      footer={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button
            label={tr("common.cancel")}
            variant="ghost"
            size="sm"
            disabled={assistantsBusy()}
            onPress={closeNewAssistantModal}
          />
          <Button
            label={assistantsBusy() ? tr("assistants.creating") : tr("assistants.createAssistant")}
            variant="primary"
            size="sm"
            pill={false}
            loading={assistantsBusy()}
            disabled={assistantsBusy()}
            accessibilityLabel="assistants-create-confirm"
            onPress={submit}
          />
        </View>
      }
    >
      <LibraryModalField label={tr("assistants.displayNameLabel")}>
        <InputBox
          size="md"
          variant="soft"
          value={newAssistantNameInput()}
          placeholder={tr("assistants.displayNamePlaceholder")}
          accessibilityLabel="new-assistant-name-input"
          onChange={val => newAssistantNameInput.set(val)}
          onSubmit={submit}
        />
      </LibraryModalField>
    </ModalDialog>
  );
}

export function AssistantsScene(props: { embedded?: boolean }) {
  assistantsEmbedded.set(Boolean(props.embedded));
  cleanup(() => assistantsEmbedded.set(false));
  bindShortcutById(
    "file.save",
    () => {
      if (studioTab() === "sessions" || !selectedAssistant()) return false;
      if (personaDirty() && !personaSaving()) void savePersonaFile();
      return true;
    },
    { active: () => studioTab() !== "sessions" && Boolean(selectedAssistant()) },
  );
  // Each visit lands on the list in the compact layout, on the Persona tab in visual mode.
  openAssistantGallery();
  studioTab.set("persona");
  personaSourceMode.set(false);
  personaPreview.set(false);
  let initialMount = true;
  let lastDevice = untracked(() => deviceContext());
  effect(() => {
    // A new device context (the Library's scope chip) reads that device's assistants.
    const device = deviceContext();
    const force = initialMount || device !== lastDevice;
    lastDevice = device;
    initialMount = false;
    untracked(() => {
      studioMenuOpen.set(false);
      syncAssistantsScope(force);
    });
  });

  effect(() => {
    const id = selectedAssistantId() ?? "";
    const rootPath = selectedAssistantRoot();
    const fileName = activePersonaFile();
    void personaReloadToken();
    if (!id) return;
    untracked(() => {
      const assistant = selectedAssistant();
      if (assistant && assistant.id === id && assistant.rootPath === rootPath) {
        void loadPersonaFile(assistant, fileName);
      }
    });
  });

  // The Sessions tab reads the selected assistant's own sessions whenever it is shown.
  effect(() => {
    const id = selectedAssistantId() ?? "";
    const tab = studioTab();
    if (!id || tab !== "sessions" || assistantCatalogDevice() !== deviceContext()) return;
    untracked(() => {
      const assistant = selectedAssistant();
      if (assistant && assistant.id === id) void loadAssistantSessions(assistant);
    });
  });

  return (
    <View
      onLayout={trackStudioWidth}
      style={{ flex: 1, minHeight: 0, flexDirection: "row", backgroundColor: palette().canvas }}
    >
      {/* Regular: list rail beside the studio. Compact: the list is the landing, the studio replaces it. */}
      <If when={!listDetailFlow() || !compactDetailOpen() || !selectedAssistant()}>
        <If when={assistantsEmbedded()} else={<CompanionsRail />}>
          <AssistantLibraryList />
        </If>
      </If>
      <If when={!listDetailFlow() || (compactDetailOpen() && Boolean(selectedAssistant()))}>
        <PersonaStudioPane />
      </If>
      <NewAssistantModal />
    </View>
  );
}
