// The companion pet as the desktop draws it (tauri-gap §1.5, §4.4): one
// sprite cell of a Petdex spritesheet, animated along the row of the fleet's
// attention state, in its own transparent floating window
// (`desktopPresence.ts`), and every pet as a still in Settings › Pet. The
// stills come from the backend, so the picker never decodes a spritesheet.
//
// Everything it shows comes from `companionStore.ts`; colors come only from
// the palette (the selection ring), the pet itself is its artwork.

import { cleanup, computed, effect, Image, platform, Scroll, signal, Text, untracked, View, type ScrollRef, type WheelEvent } from "nsh";
import { Menu } from "nsh/desktop";
import {
  companionBusy,
  companionPets,
  deleteCompanionPet,
  isPetBubbleUnread,
  loadPetSheet,
  loadPetStill,
  markAllPetBubblesRead,
  markPetBubbleRead,
  MAX_PET_BUBBLES,
  PET_COLUMNS,
  PET_FRAME_MS,
  PET_ROW_FRAMES,
  petRowFor,
  petRows,
  petSessionBubbles,
  petSheetErrors,
  petSheets,
  petState,
  petStillErrors,
  petStills,
  selectCompanionPet,
  selectedPet,
  unreadPetBubbles,
  type CompanionPet,
  type PetSessionBubble,
} from "../companionStore";
import { tr } from "../i18n";
import { compactLayout, lineBoxHeight, palette, radii, space, textLineHeight, textStyle, touchSlop } from "../theme";
import { StateMark, stateBorderColor, stateColor, stateWord, type MarkState } from "./fleet";
import { Icon } from "./icons";
import { pressTransition, tactileActiveStyle } from "./motion";
import { focusRingStyle, SkeletonBlock, TooltipBubble } from "./primitives";
import { MoreMenu } from "./studio";

/** Dimensions shared with `desktopPresence.tsx` so the pet window fits bubbles without clipping. */
export const PET_BUBBLE_MAX_WIDTH = space.x6l * 2 + space.x4l;
export const PET_BUBBLE_HEIGHT = space.x3l + space.xs;
export const PET_BUBBLE_GAP = space.sm;
export const PET_BUBBLE_LIST_GAP = space.chip;
export const PET_BUBBLE_STRIDE = PET_BUBBLE_HEIGHT + PET_BUBBLE_LIST_GAP;
const PET_BUBBLE_BORDER = 1;

const titleLineHeight = () => textLineHeight(12, 1.35);
const promptLineHeight = () => textLineHeight(11, 1.35);

function petBubbleHeight(bubble: PetSessionBubble): number {
  if (bubble.state !== "needs_you") return PET_BUBBLE_HEIGHT;
  return Math.max(lineBoxHeight(titleLineHeight()), space.lg) + space.hair
    + lineBoxHeight(promptLineHeight()) + (space.chip + PET_BUBBLE_BORDER) * 2;
}

/** The highest-priority rows are first. Size both the viewport and native window to fit them. */
export function petBubbleViewportHeight(bubbles: readonly PetSessionBubble[]): number {
  const visible = Math.min(bubbles.length, MAX_PET_BUBBLES);
  let height = Math.max(0, visible - 1) * PET_BUBBLE_LIST_GAP;
  for (let i = 0; i < visible; i++) height += petBubbleHeight(bubbles[i]);
  return height;
}

function petBubbleMaxScrollY(bubbles: readonly PetSessionBubble[]): number {
  let overflow = 0;
  for (let i = MAX_PET_BUBBLES; i < bubbles.length; i++) {
    overflow += petBubbleHeight(bubbles[i]) + PET_BUBBLE_LIST_GAP;
  }
  return overflow;
}

/** Petdex cells are 192 × 208; a sheet whose size is unknown yet uses that shape. */
const DEFAULT_CELL_ASPECT = 192 / 208;
const PET_TILE_WIDTH = space.x6l + space.x4l + space.sm;
const PET_PREVIEW_HEIGHT = space.x5l + space.sm;

/** A pet's picture before it arrives (skeleton) and when it cannot (the glyph). */
function PetPicturePlaceholder(props: { width: number; height: number; failed: boolean }) {
  return (
    <If when={props.failed} else={<SkeletonBlock width={props.width} height={props.height} borderRadius={radii.sm} />}>
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radii.sm,
          backgroundColor: palette().surfaceTertiary,
        }}
      >
        <Icon name="agent" size={20} color={palette().textMuted} />
      </View>
    </If>
  );
}

/**
 * A pet's rest pose for a tile: the backend's small still, read when the tile
 * mounts. What a tile shows never depends on hover or selection.
 */
function PetStill(props: { pet: CompanionPet; height: number }) {
  const src = () => petStills()[props.pet.packagePath] ?? "";
  const width = () => Math.round(props.height * DEFAULT_CELL_ASPECT);
  effect(() => {
    const path = props.pet.packagePath;
    untracked(() => void loadPetStill(path));
  });
  return (
    <View
      testID={`pet-${props.pet.id}-still`}
      accessibilityLabel={`pet-sprite-${props.pet.id}`}
      style={{ width: width(), height: props.height, overflow: "hidden" }}
    >
      <If
        when={src()}
        else={
          <PetPicturePlaceholder
            width={width()}
            height={props.height}
            failed={Boolean(petStillErrors()[props.pet.packagePath])}
          />
        }
      >
        {still => (
          <Image
            src={still()}
            accessibilityLabel={`pet-still-image-${props.pet.id}`}
            style={{ width: width(), height: props.height, objectFit: "contain" }}
          />
        )}
      </If>
    </View>
  );
}

export interface PetSpriteProps {
  pet: CompanionPet;
  /** The row's state. */
  state: MarkState;
  /** The cell's height in points. */
  height: number;
}

/** One cell of the pet's spritesheet, stepping through its row's frames. */
export function PetSprite(props: PetSpriteProps) {
  const sheet = () => petSheets()[props.pet.spritesheetPath] ?? "";
  const aspect = signal(DEFAULT_CELL_ASPECT);
  const frame = signal(0);
  const rows = () => petRows(props.pet.spriteVersionNumber);
  const row = () => petRowFor(props.state);
  const width = () => Math.round(props.height * aspect());

  effect(() => {
    const path = props.pet.spritesheetPath;
    untracked(() => void loadPetSheet(path));
  });
  effect(() => {
    const src = sheet();
    if (!src) return;
    void Image.getSize(src)
      .then(size => {
        if (size.width > 0 && size.height > 0) aspect.set(size.width / PET_COLUMNS / (size.height / rows()));
      })
      .catch(() => undefined);
  });
  // Animate every state row (including row 0 idle breathing/blinking) even when
  // the main window is in the background.
  effect(() => {
    const frames = PET_ROW_FRAMES[row()] ?? 1;
    frame.set(0);
    if (frames <= 1) return;
    const timer = setInterval(() => frame.update(current => (current + 1) % frames), PET_FRAME_MS);
    cleanup(() => clearInterval(timer));
  });

  return (
    <View
      testID={`pet-${props.pet.id}-${props.state}`}
      accessibilityLabel={`pet-sprite-${props.pet.id}`}
      accessibilityValue={{ text: stateWord(props.state) }}
      style={{ width: width(), height: props.height, overflow: "hidden" }}
    >
      <If when={sheet()}>
        {src => (
          <Image
            src={src()}
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: width() * PET_COLUMNS,
              height: props.height * rows(),
              transform: [
                { translateX: -frame() * width() },
                { translateY: -row() * props.height },
              ],
            }}
          />
        )}
      </If>
      <If when={!sheet()}>
        <PetPicturePlaceholder
          width={width()}
          height={props.height}
          failed={Boolean(petSheetErrors()[props.pet.spritesheetPath])}
        />
      </If>
    </View>
  );
}

export interface PetWindowContentProps {
  pet: CompanionPet;
  height: number;
  /** A press on the pet: shows the main window. */
  onOpen: () => void;
  /** A press on a session bubble: the main window opened straight to that session. */
  onOpenSession?: (bubble: PetSessionBubble) => void;
  onHide: () => void;
  onSettings: () => void;
}

function petPromptText(bubble: PetSessionBubble): string {
  if (!bubble.prompt) return stateWord("needs_you");
  const label = bubble.prompt.kind === "permission" ? tr("pet.bubble.permission") : tr("pet.bubble.question");
  const detail = bubble.prompt.detail?.trim().replace(/\s+/g, " ");
  return detail && detail !== bubble.title ? `${label} · ${detail}` : label;
}

function PetSessionBubbleCard(props: {
  bubble: PetSessionBubble;
  onOpenSession?: (bubble: PetSessionBubble) => void;
}) {
  const b = () => props.bubble;
  const targetId = () => b().sessionId ?? b().conversationId ?? b().key;
  const openTarget = () => {
    if (props.onOpenSession) props.onOpenSession(b());
  };
  const waiting = () => b().state === "needs_you";
  const isWindows = platform.os === "windows";
  return (
    <View
      testID={`pet-bubble-${targetId()}`}
      role="button"
      accessibilityLabel={`pet-bubble-${b().key}`}
      onPress={openTarget}
      onContextMenu={event => {
        const current = b();
        void Menu.popup(
          [
            {
              label: tr("pet.bubble.markRead"),
              disabled: !isPetBubbleUnread(current),
              onSelect: () => markPetBubbleRead(current),
            },
            {
              label: tr("pet.bubble.markAllRead"),
              disabled: unreadPetBubbles().length === 0,
              onSelect: markAllPetBubblesRead,
            },
          ],
          isWindows ? undefined : event.pagePosition,
        );
      }}
      hoverStyle={{ opacity: 1, borderColor: stateColor(b().state) }}
      activeStyle={tactileActiveStyle(0.98)}
      focusVisibleStyle={focusRingStyle()}
      style={{
        boxSizing: "border-box",
        maxWidth: PET_BUBBLE_MAX_WIDTH,
        height: petBubbleHeight(b()),
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "stretch",
        borderRadius: radii.md,
        borderCurve: "continuous",
        overflow: "hidden",
        borderWidth: PET_BUBBLE_BORDER,
        borderColor: stateBorderColor(b().state),
        backgroundColor: palette().popoverBg,
        opacity: 0.88,
        cursor: "pointer",
        userSelect: "none",
        ...pressTransition(120),
      }}
    >
      {/* Keep `popoverBg` opaque on the card so translucent `panelHover` overlays stay legible over light desktop backgrounds. */}
      <View
        hoverStyle={{ backgroundColor: palette().panelHover }}
        style={{
          flexShrink: 1,
          minWidth: 0,
          height: "100%",
          justifyContent: "center",
          gap: space.hair,
          paddingLeft: space.sm,
          paddingRight: space.xs,
          paddingVertical: space.chip,
          backgroundColor: "transparent",
          ...pressTransition(120),
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <Text
            testID={`pet-bubble-title-${targetId()}`}
            maxFontSizeMultiplier={waiting() ? undefined : (PET_BUBBLE_HEIGHT - 2 * (space.chip + PET_BUBBLE_BORDER)) / titleLineHeight()}
            style={{
              ...textStyle("caption", { color: palette().text }),
              fontWeight: "500",
              lineHeight: titleLineHeight(),
              flexShrink: 1,
              minWidth: 0,
              flexGrow: 1,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {b().title}
          </Text>
          <StateMark
            testID={`pet-bubble-indicator-${targetId()}`}
            state={b().state}
          />
        </View>
        <If when={waiting()}>
          <Text
            testID={`pet-bubble-prompt-${targetId()}`}
            style={{
              ...textStyle("micro", { color: stateColor("needs_you") }),
              fontWeight: "500",
              lineHeight: promptLineHeight(),
              marginRight: space.xs,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {petPromptText(b())}
          </Text>
        </If>
      </View>
    </View>
  );
}

/**
 * The pet window's content: active/unread session bubbles to the left of the
 * pet, vertically centered against the pet on a transparent ground. At most
 * `MAX_PET_BUBBLES` (2) bubbles are visible at once; when more than 2 sessions
 * are active/unread, mouse-wheel/trackpad scrolling reveals the rest. The pet
 * drags the window, shows the main window on press, and carries its own context menu;
 * each bubble opens its session on press and offers Mark as read / Mark all as read on
 * right-click.
 */
export function PetWindowContent(props: PetWindowContentProps) {
  const bubbles = () => petSessionBubbles();
  const maxScrollY = computed(() => petBubbleMaxScrollY(bubbles()));
  const isWindows = platform.os === "windows";
  // Use a compact row as the wheel step. Windows sends 3 lines per notch,
  // macOS and Linux send 1 line per notch; precision trackpads bypass this.
  const wheelLineHeight = isWindows ? Math.round(PET_BUBBLE_STRIDE / 3) : PET_BUBBLE_STRIDE;
  const scrollRef = signal<ScrollRef | null>(null);
  const scrollOffsetY = signal(0);
  let petWheelTargetY = 0;
  let petWheelAt = 0;

  effect(() => {
    const count = bubbles().length;
    if (count === 0) {
      scrollOffsetY.set(0);
      petWheelTargetY = 0;
      petWheelAt = 0;
      untracked(() => scrollRef.set(null));
      return;
    }
    const maxY = maxScrollY();
    const currentY = untracked(() => scrollOffsetY());
    // Let NSH's ScrollContent clamping + `<Each>` resize-anchor `ScrollBy` pull the
    // viewport back to `maxY`; issuing a synchronous `scrollTo` in the same commit
    // puts `ScrollBy` after `Command::ScrollTo` in NSH v0.9.0 and double-shifts the list.
    if (currentY > maxY) {
      scrollOffsetY.set(maxY);
      petWheelTargetY = maxY;
    }
  });

  const handlePetWheel = (event: WheelEvent) => {
    const count = bubbles().length;
    if (count <= MAX_PET_BUBBLES) return;
    const node = scrollRef();
    if (!node) return;
    const dy = event.delta.y;
    if (!Number.isFinite(dy) || dy === 0) return;
    const maxY = maxScrollY();
    const step = event.deltaMode === "lines" ? dy * wheelLineHeight : dy;
    const now = Date.now();
    const base = now - petWheelAt < 250 ? petWheelTargetY : scrollOffsetY();
    const nextY = Math.max(0, Math.min(maxY, base + step));
    petWheelTargetY = nextY;
    petWheelAt = now;
    scrollOffsetY.set(nextY);
    node.scrollTo({ y: nextY, animated: event.deltaMode === "lines" });
  };

  return (
    <View
      accessibilityLabel="pet-window"
      style={{
        flex: 1,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: PET_BUBBLE_GAP,
        padding: space.sm,
        backgroundColor: "transparent",
      }}
    >
      <If when={bubbles().length > 0}>
        <Scroll
          ref={node => scrollRef.set(node)}
          testID="pet-session-bubbles"
          accessibilityLabel="pet-session-bubbles"
          smoothWheel
          wheelLineHeight={wheelLineHeight}
          scrollbar={false}
          scrollEventThrottle={16}
          scrollable={bubbles().length > MAX_PET_BUBBLES}
          onScroll={event => {
            const next = Math.round(event.offset.y);
            if (next !== untracked(scrollOffsetY)) scrollOffsetY.set(next);
          }}
          style={{
            width: PET_BUBBLE_MAX_WIDTH,
            height: petBubbleViewportHeight(bubbles()),
            minHeight: 0,
            flexShrink: 0,
          }}
          contentStyle={{
            width: PET_BUBBLE_MAX_WIDTH,
            flexDirection: "column",
            alignItems: "flex-end",
            gap: PET_BUBBLE_LIST_GAP,
          }}
        >
          <Each of={bubbles()} key={item => item.key}>
            {item => (
              <PetSessionBubbleCard
                bubble={item()}
                onOpenSession={props.onOpenSession}
              />
            )}
          </Each>
        </Scroll>
      </If>
      <View
        desktop={{ windowDrag: true }}
        role="button"
        accessibilityLabel="pet-show-main"
        hitSlop={touchSlop(props.height)}
        onPress={() => props.onOpen()}
        onWheel={handlePetWheel}
        onMouseLeave={() => {
          petWheelAt = 0;
        }}
        onContextMenu={event =>
          void Menu.popup(
            [
              { label: tr("shell.tray.show"), onSelect: () => props.onOpen() },
              ...(unreadPetBubbles().length > 0
                ? [{ label: tr("pet.bubble.markAllRead"), onSelect: () => markAllPetBubblesRead() }]
                : []),
              { type: "separator" },
              { label: tr("pet.hide"), onSelect: () => props.onHide() },
              { label: tr("pet.settings"), onSelect: () => props.onSettings() },
            ],
            // The non-activating pet panel can leave another NSH window focused.
            // Anchor to the pointer on Windows so that window cannot offset the menu.
            isWindows ? undefined : event.pagePosition,
          )
        }
        activeStyle={tactileActiveStyle(0.96)}
        focusVisibleStyle={focusRingStyle()}
        style={{
          flexShrink: 0,
          borderRadius: radii.md,
          cursor: "grab",
          userSelect: "none",
          ...pressTransition(120),
        }}
      >
        <PetSprite pet={props.pet} state={petState()} height={props.height} />
      </View>
    </View>
  );
}

/** Settings › Pet: the characters to pick from, the chosen one ringed. */
export function PetCharacterGrid() {
  const busy = () => companionBusy() !== null;
  const isSelected = (pet: CompanionPet) => {
    const current = selectedPet();
    return Boolean(current && (current.spritesheetPath === pet.spritesheetPath || (current.id === pet.id && current.source === pet.source)));
  };
  return (
    <View style={{ gap: space.sm }}>
      <If when={companionPets() === null}>
        <View accessibilityLabel="pet-characters-loading" style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <SkeletonBlock width={PET_TILE_WIDTH} height={space.x6l + space.xxl} borderRadius={radii.md} />
          <SkeletonBlock width={PET_TILE_WIDTH} height={space.x6l + space.xxl} borderRadius={radii.md} />
          <SkeletonBlock width={PET_TILE_WIDTH} height={space.x6l + space.xxl} borderRadius={radii.md} />
        </View>
      </If>
      <If when={companionPets() !== null && (companionPets() ?? []).length === 0}>
        <Text accessibilityLabel="pet-characters-empty" style={textStyle("caption")}>
          {tr("common.none")}
        </Text>
      </If>
      <If when={(companionPets() ?? []).length > 0}>
        <View accessibilityLabel="pet-characters" style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <Each of={companionPets() ?? []} key={pet => `${pet.source}:${pet.packagePath}`}>
            {pet => (
              <View
                style={{
                  position: "relative",
                  width: PET_TILE_WIDTH,
                  borderRadius: radii.md,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: isSelected(pet()) ? palette().borderFocus : palette().borderSubtle,
                  backgroundColor: isSelected(pet()) ? palette().accentSoft : palette().panelRaised,
                  opacity: busy() ? 0.45 : 1,
                }}
              >
                <View
                  role="radio"
                  accessibilityLabel={`pet-choose-${pet().id}`}
                  accessibilityState={{ selected: isSelected(pet()), disabled: busy() }}
                  disabled={busy()}
                  tooltip={compactLayout() ? undefined : <TooltipBubble text={pet().displayName} />}
                  onPress={() => {
                    if (busy()) return;
                    void selectCompanionPet(pet());
                  }}
                  hoverStyle={busy() || compactLayout() ? undefined : { backgroundColor: palette().panelHover }}
                  activeStyle={busy() ? undefined : tactileActiveStyle(0.97)}
                  focusVisibleStyle={focusRingStyle()}
                  style={{
                    alignItems: "center",
                    gap: space.xs,
                    padding: space.sm,
                    borderRadius: radii.md,
                    cursor: busy() ? "default" : "pointer",
                    userSelect: "none",
                    ...pressTransition(120),
                  }}
                >
                  <PetStill pet={pet()} height={PET_PREVIEW_HEIGHT} />
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs, alignSelf: "stretch", minWidth: 0 }}>
                    <If when={isSelected(pet())}>
                      <Icon name="check" size={12} color={palette().textSecondary} />
                    </If>
                    <Text
                      style={{
                        ...textStyle("caption", { color: isSelected(pet()) ? palette().text : palette().textSecondary }),
                        fontWeight: isSelected(pet()) ? "600" : "400",
                        flexShrink: 1,
                        minWidth: 0,
                        textAlign: "center",
                        numberOfLines: 1,
                        textOverflow: "ellipsis",
                      }}
                    >
                      {pet().displayName}
                    </Text>
                  </View>
                </View>
                <If when={pet().source !== "builtin"}>
                  <View style={{ position: "absolute", top: space.xs, right: space.xs }}>
                    <MoreMenu
                      size="xs"
                      accessibilityLabel={`pet-menu-${pet().id}`}
                      items={[
                        {
                          id: "delete",
                          label: tr("pet.delete"),
                          icon: "trash",
                          danger: true,
                          confirmDelete: true,
                          confirmAccessibilityLabel: `pet-delete-confirm-${pet().id}`,
                          disabled: busy(),
                          accessibilityLabel: `pet-delete-${pet().id}`,
                          onSelect: () => void deleteCompanionPet(pet()),
                        },
                      ]}
                    />
                  </View>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}
