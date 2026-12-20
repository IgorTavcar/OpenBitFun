import { cleanup, Clipboard, effect, keymap as keyboard, signal, type Bounds, type PasteEvent, type Point } from "nsh";
import {
  createRichEditor, defineExtension, Document, HardBreak, Paragraph, RichEditor, RichEditorPlugin,
  history, keymap, scrollIntoView, setTextSelection, type RichEditorRef, type RichNodeJSON, type RichStepJSON,
} from "nsh/base";
import { tr } from "../i18n";
import { hasPotentialPromptReference, promptReferenceParts, promptReferencesIn } from "../promptReferences";
import { dispatchRichEditorKey, richEditorForwardKeys, shortcutRecording } from "../shortcutsStore";
import { inputFontSans, palette } from "../theme";
import { ContextMenuOverlay, pushToast, type DropdownMenuItem } from "./overlays";
import { PromptReferenceCapsule } from "./PromptReferenceText";

const referenceNode = "promptReference";
const textNode = defineExtension({ name: "text", node: { group: "inline" } });
const referenceExtension = defineExtension({
  name: referenceNode,
  node: { inline: true, group: "inline", atom: true, selectable: true, attrs: { token: { default: "" } } },
  addOptions: () => ({ labelPrefix: "composer-prompt-reference" }),
  addNodeView: options => props => {
    const reference = () => promptReferencesIn(String(props.node.attrs.token))[0];
    return (
      <If when={reference()}>
        {item => <PromptReferenceCapsule reference={item()} labelPrefix={String(options.labelPrefix)} selected={props.selected} />}
      </If>
    );
  },
});

function draftDocument(text: string): RichNodeJSON {
  const references = hasPotentialPromptReference(text);
  function paragraph(line: string): RichNodeJSON {
    if (!references) return { type: "paragraph", content: line ? [{ type: "text", text: line }] : [] };
    return {
      type: "paragraph",
      content: promptReferenceParts(line).map(part => part.kind === "text"
        ? { type: "text", text: part.text }
        : { type: referenceNode, attrs: { token: part.token } }),
    };
  }
  return { type: "doc", content: text.split(/\r\n?|\n/).map(paragraph) };
}

/** Native positions count each reference atom once while the draft keeps its entire token. */
function draftProjection(doc: RichNodeJSON, detectTypedReferences = false) {
  const steps: RichStepJSON[] = [];
  const inline = doc.content?.length === 1 ? doc.content[0]?.content : undefined;
  const plain = inline?.length === 1 ? inline[0]?.text : undefined;
  // One plain paragraph needs only the document's opening position, even for
  // a long paste. Rich nodes and paragraph boundaries use the map below.
  if (plain !== undefined && (!detectTypedReferences || !hasPotentialPromptReference(plain))) {
    const clamp = (offset: number) => Math.max(0, Math.min(offset, plain.length));
    return {
      text: plain,
      steps,
      offsetAt: (position: number) => clamp(position - 1),
      positionAt: (offset: number) => clamp(offset) + 1,
    };
  }
  const parts: string[] = [];
  const offsets = [0];
  const positions = [1];
  function append(text: string, width: number) {
    parts.push(text);
    offsets.push(offsets[offsets.length - 1]! + text.length);
    positions.push(positions[positions.length - 1]! + width);
  }
  for (const [index, block] of (doc.content ?? []).entries()) {
    if (index > 0) append("\n", 2);
    for (const node of block.content ?? []) {
      if (node.type === referenceNode) append(String(node.attrs?.token ?? ""), 1);
      else if (node.type === "hardBreak") append("\n", 1);
      else if (node.text) {
        if (detectTypedReferences && hasPotentialPromptReference(node.text)) {
          const pos = positions[positions.length - 1]!;
          for (const reference of promptReferencesIn(node.text)) {
            steps.push({
              stepType: "replace", from: pos + reference.start, to: pos + reference.end,
              slice: { content: [{ type: referenceNode, attrs: { token: reference.token } }] },
            });
          }
        }
        append(node.text, node.text.length);
      }
    }
  }
  function translate(value: number, source: number[], target: number[]): number {
    let lo = 0;
    let hi = source.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (source[mid]! <= value) lo = mid;
      else hi = mid - 1;
    }
    if (lo === source.length - 1) return target[lo]!;
    const equalWidth = source[lo + 1]! - source[lo]! === target[lo + 1]! - target[lo]!;
    return target[lo]! + (equalWidth ? Math.max(0, value - source[lo]!) : 0);
  }
  return {
    text: parts.join(""),
    // Apply from right to left so earlier positions still refer to this revision.
    steps: steps.reverse(),
    offsetAt: (position: number) => translate(position, positions, offsets),
    positionAt: (offset: number) => translate(offset, offsets, positions),
  };
}

export interface ComposerSelection {
  text: string;
  start: number;
  end: number;
}

export type ComposerPaste = Pick<PasteEvent, "text" | "files" | "uris">;

async function readComposerClipboard(allowAttachments: boolean): Promise<ComposerPaste> {
  const text = await Clipboard.readText();
  if (text || !allowAttachments) return { text, files: [], uris: [] };
  const uris = await Clipboard.readFiles();
  if (uris.length) return { text, files: [], uris };
  const image = await Clipboard.readImage();
  if (!image) return { text, files: [], uris: [] };
  if (image.url.startsWith("file://")) return { text, files: [], uris: [image.url] };
  const response = await fetch(image.url);
  if (!response.ok) throw new Error("Could not read clipboard image");
  const blob = await response.blob();
  const file = new File([blob], "pasted-image", { type: blob.type || "image/png" });
  return { text, files: [file], uris: [] };
}

export interface ComposerInputHandle {
  focus(): void;
  setSelection(start: number, end?: number): void;
  selection(): ComposerSelection | undefined;
  insertText(text: string): void;
}

export function PromptReferenceEditor(props: {
  draft: () => string;
  inputLabel: string;
  placeholder: string;
  disabled: boolean;
  fontSize: number;
  lineHeight: number;
  minHeight: number;
  maxHeight: number;
  labelPrefix?: string;
  autoFocus?: boolean;
  suggestionActive?: () => boolean;
  onAcceptSuggestion?: () => void;
  pickerOpen?: () => boolean;
  pickerDrillOpen?: () => boolean;
  onChange: (draft: string, caret: number) => void;
  onSelection?: (selection: ComposerSelection) => void;
  onCaretMove?: (bounds: Bounds) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onComposition?: (composing: boolean) => void;
  onMount?: (handle: ComposerInputHandle | undefined) => void;
  onSubmit?: () => void;
  onEscape?: () => void;
  onPickerKey?: (key: string) => void;
  onPaste?: (event: ComposerPaste) => void;
}) {
  let ref: RichEditorRef | undefined;
  const menuPosition = signal<Point | null>(null);
  let composition = false;
  let mounted = true;
  const resetComposition = () => {
    if (!composition) return;
    composition = false;
    props.onComposition?.(false);
  };
  const submitKeys = new RichEditorPlugin("composer-enter").captureKeys(["Enter"], () => {
    if (!mounted || props.disabled || composition || editor.composing) return;
    emitChange();
    props.onSubmit?.();
  });
  const pickerKeys = new RichEditorPlugin("composer-picker").captureKeys(
    ["ArrowUp", "ArrowDown", "Escape", "Tab", "Shift-Tab"], key => {
      if (mounted && !composition && !editor.composing) props.onPickerKey?.(key);
    },
  );
  const pickerDrillKeys = new RichEditorPlugin("composer-picker-drill").captureKeys(
    ["ArrowRight", "ArrowLeft"], key => {
      if (mounted && !composition && !editor.composing) props.onPickerKey?.(key);
    },
  );
  const escapeKey = new RichEditorPlugin("composer-escape").captureKeys(["Escape"], () => {
    if (mounted && !props.disabled && !composition && !editor.composing) props.onEscape?.();
  });
  const suggestionKeys = new RichEditorPlugin("composer-suggestion").captureKeys(["Tab", "ArrowRight"], () => {
    if (mounted && !composition && !editor.composing) props.onAcceptSuggestion?.();
  });
  // Forward app/shell shortcuts through RichEditor so NSH's catch-all `ctrl+`/`cmd+`
  // binding table does not swallow them while the composer is focused.
  const shortcutKeys = new RichEditorPlugin("composer-shortcuts");
  const handleShortcutKey = (key: string) => {
    if (!mounted || shortcutRecording()) return;
    dispatchRichEditorKey(key);
  };
  const pastePlugin = new RichEditorPlugin("composer-paste")
    .handlePaste((_slice, data) => {
      if (!mounted || props.disabled) return true;
      if (!data.text) return false;
      receivePaste({ text: data.text, files: [], uris: [] });
      return true;
    });
  // Only capture Mod-c / Mod-x while the composer itself holds a non-empty selection
  // so copying highlighted text in the transcript above still works seamlessly.
  const copyKeys = new RichEditorPlugin("composer-copy")
    .captureKeys(["Mod-c", "Mod-x"], key => void copySelection(key.toLowerCase().endsWith("x")));
  const behavior = defineExtension({
    name: "composerBehavior",
    priority: 1000,
    addProseMirrorPlugins: () => [submitKeys, pickerKeys, pickerDrillKeys, escapeKey, suggestionKeys, shortcutKeys, pastePlugin, copyKeys, history(), keymap({
      "Mod-z": { command: "undo" },
      "Mod-y": { command: "redo" },
      "Mod-Shift-z": { command: "redo" },
      "Shift-Enter": { command: "splitBlock" },
      "Alt-Enter": { command: "insertContent", content: { type: "hardBreak" } },
    })],
  });
  const references = props.labelPrefix ? referenceExtension.configure({ labelPrefix: props.labelPrefix }) : referenceExtension;
  const initialText = props.draft();
  const initialDoc = draftDocument(initialText);
  let projection = draftProjection(initialDoc);
  const end = projection.positionAt(initialText.length);
  // NSH v0.10.1's RichEditor still starts with an empty native input sink (`sink_value = ""`)
  // and only primes `sink_context()` after a click, key, or outside state change (`#4862`).
  // With `autoFocus` on non-empty initial text, starting at pos 1 and advancing to `end`
  // on mount focus seeds the sink before the first keystroke so typing a character matching
  // the 8-byte macOS sink prefix (e.g. " ") cannot trip `#4440`'s strict refill check.
  let syncedInitialSink = !props.autoFocus || end <= 1;
  const editor = createRichEditor({
    doc: initialDoc,
    selection: syncedInitialSink ? { type: "text", anchor: end, head: end } : { type: "text", anchor: 1, head: 1 },
    extensions: [behavior, Document, Paragraph, textNode, HardBreak, references],
  });
  const syncInitialSink = () => {
    if (!mounted || syncedInitialSink) return;
    syncedInitialSink = true;
    if (editor.revision === lastRevision && editor.selection.head === 1) {
      editor.run(setTextSelection(end, end));
      lastRevision = editor.revision;
    }
  };
  submitKeys.capturing = Boolean(props.onSubmit);
  copyKeys.capturing = false;
  effect(() => { pickerKeys.capturing = Boolean(props.pickerOpen?.()); });
  effect(() => { pickerDrillKeys.capturing = Boolean(props.pickerDrillOpen?.()); });
  effect(() => { escapeKey.capturing = Boolean(props.onEscape) && !props.disabled && !props.pickerOpen?.(); });
  effect(() => {
    try {
      shortcutKeys.captureKeys(richEditorForwardKeys(), handleShortcutKey);
    } catch (error) {
      console.warn("Failed to update composer RichEditor shortcut forwarding", error);
    }
  });
  effect(() => { shortcutKeys.capturing = !shortcutRecording(); });
  effect(() => { suggestionKeys.capturing = Boolean(props.suggestionActive?.()) && !props.pickerOpen?.(); });
  let lastRevision = editor.revision;
  let projectionRevision = lastRevision;
  function currentProjection() {
    const revision = editor.revision;
    if (projectionRevision !== revision) {
      // Change and selection events for a transaction share one native snapshot.
      projection = draftProjection(editor.doc, true);
      projectionRevision = revision;
    }
    return projection;
  }
  function currentSelection(snapshot = currentProjection()): ComposerSelection {
    const selection = editor.selection;
    if (selection.type === "all") return { text: snapshot.text, start: 0, end: snapshot.text.length };
    const anchor = typeof selection.anchor === "number" ? selection.anchor : 1;
    const head = typeof selection.head === "number" ? selection.head : selection.type === "node" ? anchor + 1 : anchor;
    return { text: snapshot.text, start: snapshot.offsetAt(Math.min(anchor, head)), end: snapshot.offsetAt(Math.max(anchor, head)) };
  }
  async function copySelection(cut: boolean) {
    if (!mounted || (cut && props.disabled)) return;
    const selection = currentSelection();
    if (selection.end === selection.start) return;
    const revision = editor.revision;
    try {
      const result = await Clipboard.writeText(selection.text.slice(selection.start, selection.end));
      if (result === "failed") {
        pushToast(tr("common.copyFailed"), "error");
        return;
      }
      if (cut && mounted && !props.disabled && editor.revision === revision) {
        const current = currentSelection();
        if (current.start === selection.start && current.end === selection.end) {
          editor.dispatch({ steps: [], meta: { "closeHistory$": true } });
          editor.run({ command: "deleteSelection" });
          editor.dispatch({ steps: [], meta: { "closeHistory$": true } });
        }
      }
    } catch {
      pushToast(tr("common.copyFailed"), "error");
    }
  }
  function receivePaste(paste: ComposerPaste) {
    if (!mounted || props.disabled) return;
    if (props.onPaste) props.onPaste(paste);
    else insertText(paste.text);
  }
  async function pasteFromMenu() {
    if (!mounted || props.disabled) return;
    const revision = editor.revision;
    try {
      const paste = await readComposerClipboard(Boolean(props.onPaste));
      if (!mounted || props.disabled || editor.revision !== revision) return;
      if (paste.text || paste.files.length || paste.uris.length) {
        receivePaste(paste);
        return;
      }
    } catch {
      // Browsers can refuse a clipboard read outside a system paste gesture.
    }
    if (mounted) pushToast(tr("sessions.pasteUnavailable", { shortcut: keyboard.label("mod+v") }), "warning");
  }
  function editMenuItems(): DropdownMenuItem[] {
    const { start, end, text } = currentSelection();
    return [
      { id: "undo", label: tr("shell.menu.undo"), icon: "undo", shortcut: keyboard.label("mod+z"),
        disabled: props.disabled || !editor.can({ command: "undo" }),
        onSelect: () => editor.run({ command: "undo" }) },
      { id: "redo", label: tr("shell.menu.redo"), icon: "redo", shortcut: keyboard.label("mod+shift+z"),
        disabled: props.disabled || !editor.can({ command: "redo" }),
        onSelect: () => editor.run({ command: "redo" }) },
      { id: "cut", label: tr("shell.menu.cut"), icon: "scissors", shortcut: keyboard.label("mod+x"), separator: true,
        disabled: props.disabled || start === end, onSelect: () => void copySelection(true) },
      { id: "copy", label: tr("common.copy"), icon: "copy", shortcut: keyboard.label("mod+c"),
        disabled: start === end, onSelect: () => void copySelection(false) },
      { id: "paste", label: tr("common.paste"), icon: "clipboard-paste", shortcut: keyboard.label("mod+v"),
        disabled: props.disabled, onSelect: () => void pasteFromMenu() },
      { id: "select-all", label: tr("shell.menu.selectAll"), icon: "scan-text", shortcut: keyboard.label("mod+a"), separator: true,
        disabled: !text, onSelect: () => editor.run({ command: "selectAll" }) },
    ];
  }
  function insertText(rawText: string) {
    if (!mounted || props.disabled) return;
    const text = rawText.replace(/\r\n?/g, "\n");
    if (!text) return;
    const old = currentProjection();
    const selection = currentSelection(old);
    const next = selection.text.slice(0, selection.start) + text + selection.text.slice(selection.end);
    const caret = selection.start + text.length;
    const doc = draftDocument(next);
    const pos = draftProjection(doc).positionAt(caret);
    editor.dispatch({
      steps: [{ stepType: "replace", from: 0, to: old.positionAt(old.text.length) + 1, slice: { content: doc.content } }],
      selection: { type: "text", anchor: pos, head: pos },
      meta: { "closeHistory$": true },
      origin: "api",
    });
    editor.dispatch({ steps: [], meta: { "closeHistory$": true } });
    editor.run(scrollIntoView());
    lastRevision = editor.revision;
    if (next !== props.draft()) props.onChange(next, caret);
    ref?.focus();
  }
  const handle: ComposerInputHandle = {
    focus: () => { if (mounted) ref?.focus(); },
    setSelection: (start, end = start) => {
      if (!mounted) return;
      syncedInitialSink = true;
      const snapshot = currentProjection();
      editor.run(setTextSelection(snapshot.positionAt(start), snapshot.positionAt(end)));
    },
    selection: () => mounted ? currentSelection() : undefined,
    insertText,
  };
  function emitChange() {
    const snapshot = currentProjection();
    const selection = currentSelection(snapshot);
    if (!composition && !editor.composing && snapshot.steps.length) {
      editor.dispatch({ steps: snapshot.steps, meta: { addToHistory: false } });
    }
    lastRevision = editor.revision;
    if (snapshot.text !== props.draft()) props.onChange(snapshot.text, selection.end);
  }
  effect(() => {
    const text = props.draft();
    const old = currentProjection();
    if (text === old.text) return;
    const doc = draftDocument(text);
    const end = draftProjection(doc).positionAt(text.length);
    // A picker/paste replaces the draft as one undoable edit, with its caret
    // in the same transaction. Subsequent typing starts a new history group.
    editor.dispatch({
      steps: [{ stepType: "replace", from: 0, to: old.positionAt(old.text.length) + 1, slice: { content: doc.content } }],
      selection: { type: "text", anchor: end, head: end },
      meta: { "closeHistory$": true },
      origin: "api",
    });
    editor.dispatch({ steps: [], meta: { "closeHistory$": true } });
    lastRevision = editor.revision;
  });
  cleanup(() => {
    mounted = false;
    resetComposition();
    props.onBlur?.();
    if (editor.isFocused) ref?.blur();
    // Release the native view as well as its session: the focused view owns the hardware key bindings.
    ref = undefined;
    for (const plugin of [submitKeys, pickerKeys, pickerDrillKeys, escapeKey, suggestionKeys, shortcutKeys, copyKeys]) plugin.capturing = false;
    props.onMount?.(undefined);
    editor.dispose();
    behavior.dispose();
    if (references !== referenceExtension) references.dispose();
    submitKeys.dispose();
    pickerKeys.dispose();
    pickerDrillKeys.dispose();
    escapeKey.dispose();
    suggestionKeys.dispose();
    shortcutKeys.dispose();
    pastePlugin.dispose();
    copyKeys.dispose();
  });
  return <>
    <RichEditor
      ref={value => {
        ref = value;
        props.onMount?.(value ? handle : undefined);
      }}
      testID={props.inputLabel + "-editor"}
      editor={editor}
      accessibilityLabel={props.inputLabel}
      placeholder={props.placeholder}
      autoFocus={props.autoFocus}
      editable={!props.disabled}
      onContextMenu={event => {
        ref?.focus();
        menuPosition.set(event.pagePosition);
      }}
      // Let wrapping resize the viewport in the same layout pass that places the caret.
      style={{ flex: 1, minWidth: 0, minHeight: props.minHeight, maxHeight: props.maxHeight }}
      styles={{
        content: { padding: 0, color: palette().text, fontFamily: inputFontSans(), fontSize: props.fontSize, lineHeight: props.lineHeight },
        nodes: { paragraph: { margin: 0, padding: 0 } },
        caret: { backgroundColor: palette().accent },
        placeholder: { color: palette().textMuted },
      }}
      onChange={event => {
        if (mounted && event.change.revision > lastRevision) emitChange();
      }}
      onSelectionChange={() => {
        if (!mounted) return;
        const current = currentSelection();
        copyKeys.capturing = current.end > current.start;
        props.onSelection?.(current);
        if (props.onCaretMove && (props.pickerOpen?.() ?? true)) {
          const head = editor.selection.head;
          if (typeof head !== "number") return;
          const rect = editor.pageCoordsAtPos(head) as { x: number; y: number; width: number; height: number } | null;
          if (rect) props.onCaretMove({ origin: { x: rect.x, y: rect.y }, size: { width: rect.width, height: rect.height } });
        }
      }}
      onPasteFiles={props.onPaste ? ({ paste }) => receivePaste({
        text: "", uris: paste.uris,
        files: paste.files.map(file => new File([file.data], file.name, { type: file.mime })),
      }) : undefined}
      onFocus={() => {
        syncInitialSink();
        props.onFocus?.();
      }}
      onBlur={() => {
        resetComposition();
        props.onBlur?.();
      }}
      onCompositionChange={event => {
        composition = event.composing;
        props.onComposition?.(composition);
        if (mounted && !composition) emitChange();
      }}
    />
    <ContextMenuOverlay open={menuPosition() !== null} position={menuPosition()}
      items={menuPosition() ? editMenuItems() : []}
      itemShape="pill"
      onClose={() => {
        menuPosition.set(null);
        ref?.focus();
      }}
    />
  </>;
}
