import { PopupOverlay, PopupPresence } from "./popupPresence";
import { cleanup, computed, context, effect, signal, untracked, View, type Bounds, type ViewRef } from "nsh";
import type { TextViewRef, TextViewSelectionEvent } from "nsh/base";
import { getConfig } from "../api";
import { listenEvent } from "../bridge";
import { tr } from "../i18n";
import { compactLayout, palette, space } from "../theme";
import { Button } from "./primitives";
import { menuSurfaceStyle } from "./overlays";

const PREFERENCE_PATH = "app.flow_chat.auto_show_selection_toolbar";

export function appendTranscriptQuote(draft: string, text: string): string {
  const quote = text.replace(/\r\n?/g, "\n").split("\n").map(line => `> ${line}`).join("\n");
  const prefix = draft ? draft.replace(/\n{0,2}$/, "\n\n") : "";
  return prefix + quote + "\n\n";
}

interface Excerpt {
  text: string;
  anchor: Bounds | ViewRef;
  source: ViewRef;
  current: () => boolean;
}

export function useTranscriptSelection(deviceId: () => string) {
  const enabled = signal(false);
  const excerpt = signal<Excerpt | null>(null);
  let lastScrollY = 0;
  let pressing = false;
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  const dismiss = () => {
    clearTimeout(clearTimer);
    pressing = false;
    excerpt.set(null);
  };
  effect(() => {
    const device = deviceId();
    let revision = 0;
    enabled.set(false);
    dismiss();
    const reload = () => {
      const read = ++revision;
      void getConfig(PREFERENCE_PATH, true, { target: device }).then(value => {
        if (revision === read) enabled.set(value !== false);
      }).catch(() => {
        if (revision === read) enabled.set(false);
      });
    };
    reload();
    const relevant = (origin: string) => !origin || !device || origin === device;
    const stopSync = listenEvent<{ keys?: string[] }>("account://settings-applied", (change, meta) => {
      const keys = change?.keys;
      if (relevant(meta.origin) && (!keys?.length || keys.some(key => key === PREFERENCE_PATH || PREFERENCE_PATH.startsWith(key + ".")))) {
        reload();
      }
    });
    const stopControl = listenEvent<{ optionId?: string }>("agentic://openbitfun-control-applied", (change, meta) => {
      if (relevant(meta.origin) && change?.optionId === "auto-show-selection-toolbar") reload();
    });
    cleanup(() => {
      ++revision;
      stopSync();
      stopControl();
    });
  });
  cleanup(dismiss);
  return {
    visible: computed(() => {
      const selected = excerpt();
      return enabled() && selected?.current() ? selected : null;
    }),
    changed(source: ViewRef, event: TextViewSelectionEvent, current: () => boolean) {
      if (event.dragging) {
        if (excerpt()?.source === source) dismiss();
        return;
      }
      if (event.text.trim()) {
        clearTimeout(clearTimer);
        pressing = false;
        excerpt.set({ source, text: event.text, anchor: event.pageBounds ?? source, current });
      } else if (excerpt()?.source === source) {
        // Some hosts collapse the selection on pointer-down, before the button's press.
        clearTimeout(clearTimer);
        clearTimer = setTimeout(() => { if (!pressing) dismiss(); }, 0);
      }
    },
    dismiss,
    scrolled(y: number) {
      // Called once per scroll frame: touch the signal and timer only when there
      // is a toolbar to dismiss.
      if (y !== lastScrollY && untracked(excerpt) !== null) dismiss();
      lastScrollY = y;
    },
    beginPress: () => { pressing = true; },
    endPress: () => { pressing = false; },
    release(source: ViewRef | undefined) {
      if (source && excerpt()?.source === source) dismiss();
    },
  };
}

type TranscriptSelection = ReturnType<typeof useTranscriptSelection>;
export const TranscriptSelectionContext = context<TranscriptSelection | null>(null);

/** Bind only the message body. A recycled list cell can display another item on the same native node. */
export function useTranscriptSelectionSource(key: () => string | undefined) {
  const selection = TranscriptSelectionContext();
  let node: ViewRef | undefined;
  const ref = (value?: ViewRef) => {
    if (value !== node) selection?.release(node);
    node = value;
  };
  cleanup(() => ref(undefined));
  return {
    ref,
    textViewRef: (value?: TextViewRef) => ref(value?.node),
    changed(event: TextViewSelectionEvent) {
      if (!selection || !node) return;
      const itemKey = key();
      selection.changed(node, event, () => key() === itemKey);
    },
  };
}

export function TranscriptSelectionToolbar(props: {
  selection: TranscriptSelection;
  onQuote: (text: string) => void;
  onBtw: (text: string) => void;
}) {
  const choose = (action: (text: string) => void) => {
    const excerpt = props.selection.visible();
    if (!excerpt) return;
    props.selection.dismiss();
    excerpt.source.clearSelection();
    action(excerpt.text);
  };
  return (
    <PopupPresence when={props.selection.visible()}>
      {excerpt => (
        <PopupOverlay anchor={excerpt().anchor} placement="top" align="center" offset={space.xs} margin={space.sm}
          onCancel={props.selection.dismiss} onPressOutside={props.selection.dismiss}>
          <View onTouchStartCapture={props.selection.beginPress} onTouchEndCapture={props.selection.endPress}
            onTouchCancelCapture={props.selection.dismiss}
            style={{ ...menuSurfaceStyle(), padding: space.hair, flexDirection: "row", alignItems: "center" }}>
            <Button label={tr("chat.selectionQuote")} variant="ghost" size={compactLayout() ? "md" : "xs"}
              onPress={() => choose(props.onQuote)} />
            <View style={{ width: 1, height: space.md, backgroundColor: palette().border }} />
            <Button label={tr("chat.selectionBtw")} variant="ghost" size={compactLayout() ? "md" : "xs"}
              onPress={() => choose(props.onBtw)} />
          </View>
        </PopupOverlay>
      )}
    </PopupPresence>
  );
}
