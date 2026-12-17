// Draws a GenerativeUI answer inside the transcript with NSH components.
//
// The tool call's OpenUI Lang source (or free HTML document) is read by
// `genuiSource.ts`, parsed and evaluated by `openuiLang.ts`, and drawn here.
// Each GenUI card keeps the values the user changed (`$state`) for as long as
// the transcript holds it; nothing is persisted, the way the desktop's inline
// GenUI was transient. A streamed answer is re-parsed as it grows, so the
// shell appears first and statements fill in as they complete.
//
// What this surface draws differently from the React renderer, on purpose and
// visibly: images and maps are not fetched (this window has no network grant),
// so they show their caption and an Open link; HtmlView and free documents show
// their saved text in native views; YouTube is a link. Unknown components are
// listed under the card rather than dropped silently.

import { Canvas, cleanup, Clipboard, computed, openUrl, Path2D, Scroll, signal, Text, View } from "nsh";
import type { JSX, Signal } from "nsh";
import { TextView } from "nsh/base";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { Field } from "../../../../design-system/packages/nsh-ui/src/controls";
import { Checkbox, Radio } from "../../../../design-system/packages/nsh-ui/src/forms";
import { RangeSlider } from "../../../../design-system/packages/nsh-ui/src/progress";
import type { ToolCallView } from "../format";
import { tr } from "../i18n";
import { LegacyFigure } from "../visualize/LegacyFigure";
import { WebViewFigure } from "../visualize/WebViewFigure";
import { formatAxisTick, niceAxisScale } from "../visualize/chartScale";
import {
  defaultRendererCapabilities,
  observationText,
  staticHtmlText,
  type RendererCapabilities,
} from "../visualize/figureSpec";
import { documentWebViewsAvailable } from "../ui/markdownEditor";
import { canvasFont, compactLayout, componentAppearance, controlHeight, fontMono, inputFontSans, layout, palette, radii, space as themeSpace, textLineHeight, textSize, typeScale, uiFontWeight } from "../theme";
import { Icon, isIconName, type IconName } from "../ui/icons";
import { ChoiceIndicator } from "../ui/ChoiceIndicator";
import { createMarkdownStyles } from "../ui/markdown";
import { createPopupFade, MOTION_DURATION, paintTransition, pressTransition, tactileActiveStyle, desktopWheelLineHeight } from "../ui/motion";
import { SelectDropdown, pushToast } from "../ui/overlays";
import { Button, IconButton, SegmentedTabs, focusRingStyle, type ButtonVariant } from "../ui/primitives";
import type { ToolRunState } from "../ui/toolCards";
import { genuiDocumentOf, type GenUIDocument } from "./genuiSource";
import {
  display,
  Evaluator,
  isGenAction,
  isGenElement,
  parseOpenUi,
  toNumber,
  truthy,
  type GenAction,
  type GenElement,
  type ParsedProgram,
} from "./openuiLang";

// --- Per-card state ------------------------------------------------------------

/** What the user changed in each card (`$name` → value), scoped by session, turn and tool. */
const cardStates = new Map<string, Signal<Record<string, unknown>>>();

function cardState(cardId: string): Signal<Record<string, unknown>> {
  let entry = cardStates.get(cardId);
  if (!entry) {
    entry = signal<Record<string, unknown>>({});
    cardStates.set(cardId, entry);
  }
  return entry;
}

/** Forgets every card's state; the transcript calls it when it is disposed. */
export function resetGenUIState(): void {
  cardStates.clear();
}

interface GenContext {
  stateKey: string;
  capabilities: () => RendererCapabilities;
  inCard?: boolean;
  stretchCard?: boolean;
  regenerate(): void;
  set(name: string, value: unknown): void;
  run(action: GenAction | null, fallbackMessage?: string): void;
  /** Whether presses and edits act (false while the source still streams in). */
  interactive(): boolean;
}

// --- Entry point -------------------------------------------------------------------

/**
 * The transcript item of a GenerativeUI call: the rendered application, a quiet
 * placeholder while its first statements stream, or nothing for a failed
 * candidate (the model repairs it in a later call, as on the desktop).
 */
export function GenUIToolItem(props: {
  call: ToolCallView;
  cardId: string;
  status: ToolRunState;
  sessionKey: string | null;
  turnId: string;
  onRegenerate: () => void;
  onSubmit: (sessionKey: string, message: string) => Promise<boolean>;
  fallback: JSX.Element;
}) {
  const doc = computed(() => genuiDocumentOf(props.call, props.status === "running"));
  const identities = computed(() => [{
    sessionKey: props.sessionKey,
    key: JSON.stringify([props.sessionKey, props.turnId, props.call.id || props.cardId]),
  }]);
  return (
    <If
      when={doc()}
      else={
        <If when={props.status === "running"} else={<If when={props.status !== "failed"}>{props.fallback}</If>}>
          <GenUIPlaceholder />
        </If>
      }
    >
      {current => (
        <If
          when={current().kind === "openui-lang"}
          else={
            <If
              when={documentWebViewsAvailable() === true}
              else={<LegacyFigure title={current().title} text={staticHtmlText(current().content)} onRegenerate={props.onRegenerate} />}
            >
              <WebViewFigure
                figureKey={`genui-html:${props.sessionKey ?? ""}:${props.turnId}:${props.call.id || props.cardId}`}
                source={current().css ? `<style>${current().css}</style>${current().content}` : current().content}
                title={current().title || undefined}
                initialHeight={420}
                onFollowUp={text => {
                  if (!props.sessionKey) return false;
                  void props.onSubmit(props.sessionKey, text);
                  return true;
                }}
                onRegenerate={props.onRegenerate}
              />
            </If>
          }
        >
          <Each of={identities()} key={identity => identity.key}>
            {identity => {
              const origin = identity().sessionKey;
              return <GenUIApplication
                doc={current()}
                cardId={props.cardId}
                stateKey={identity().key}
                onRegenerate={props.onRegenerate}
                submit={text => origin ? props.onSubmit(origin, text) : Promise.resolve(false)}
              />;
            }}
          </Each>
        </If>
      )}
    </If>
  );
}

function GenUIPlaceholder() {
  return (
    <View
      accessibilityLabel="genui-generating"
      style={{
        width: "100%",
        minWidth: 0,
        maxWidth: "100%",
        gap: themeSpace.sm,
        paddingVertical: themeSpace.md,
        paddingHorizontal: themeSpace.lg,
        borderRadius: radii.lg,
        borderCurve: "continuous",
        backgroundColor: palette().surfaceSubtle,
      }}
    >
      <View style={{ width: "40%", height: themeSpace.md, borderRadius: radii.sm, backgroundColor: palette().skeletonBg }} />
      <View style={{ width: "70%", height: themeSpace.sm + themeSpace.hair, borderRadius: radii.sm, backgroundColor: palette().skeletonBg }} />
      <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>
        {tr("genui.generating")}
      </Text>
    </View>
  );
}

export function GenUIApplication(props: {
  doc: GenUIDocument;
  cardId: string;
  stateKey: string;
  capabilities?: RendererCapabilities;
  onRegenerate: () => void;
  submit: (message: string) => Promise<boolean>;
}) {
  const state = cardState(props.stateKey);
  const program = computed<ParsedProgram>(() => parseOpenUi(props.doc.content));
  const evaluator = computed(() => new Evaluator(program(), { ...props.doc.values, ...state() }));
  const evaluation = computed(() => evaluator().evaluateRoot());
  const roots = computed(() => {
    const root = evaluation().root;
    return root ? [root] : [];
  });
  const capabilities = () =>
    props.capabilities ?? defaultRendererCapabilities({ webView: documentWebViewsAvailable() === true });
  const ctx: GenContext = {
    stateKey: props.stateKey,
    capabilities,
    regenerate: () => props.onRegenerate(),
    interactive: () => !props.doc.streaming,
    set(name, value) {
      state.update(current => ({ ...current, [name]: value }));
    },
    run(action, fallbackMessage) {
      const steps = action
        ? evaluator().resolveAction(action)
        : fallbackMessage
          ? [{ kind: "toAssistant" as const, message: fallbackMessage }]
          : [];
      for (const step of steps) {
        switch (step.kind) {
          case "set":
            ctx.set(step.name, step.value);
            break;
          case "reset": {
            const current = evaluator();
            state.update(values => {
              const next = { ...values };
              for (const name of step.names) next[name] = current.defaultOf(name);
              return next;
            });
            break;
          }
          case "openUrl":
            if (/^https?:\/\//i.test(step.url)) void openUrl(step.url).catch(() => pushToast(tr("genui.openFailed"), "warning"));
            else pushToast(tr("genui.urlRefused"), "warning");
            break;
          case "copy":
            void Clipboard.writeText(step.text);
            break;
          case "toAssistant": {
            const context =
              step.context === undefined || step.context === null ? "" : `\n\n${tr("genui.contextLabel")} ${display(step.context)}`;
            void props.submit(`${step.message}${context}`).then(accepted => {
              if (!accepted) pushToast(tr("genui.sendFailed"), "warning");
            }, () => pushToast(tr("genui.sendFailed"), "warning"));
            break;
          }
        }
      }
    },
  };
  return (
    <UiTheme.Provider value={componentAppearance()}>
      <View accessibilityLabel={`genui-${props.cardId}`} style={{ width: "100%", minWidth: 0, maxWidth: "100%", gap: 8 }}>
      <If when={props.doc.title}>
        <Text
          style={{
            color: palette().textMuted,
            fontSize: textSize(12),
            lineHeight: textLineHeight(12, 1.3),
            fontWeight: uiFontWeight("500"),
          }}
        >
          {props.doc.title}
        </Text>
      </If>
      <Each of={roots()} key={node => node.key}>
        {node => <GenNode node={node()} ctx={ctx} />}
      </Each>
      <If when={!evaluation().root && !props.doc.streaming}>
        <Text style={{ color: palette().textMuted, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.45) }}>
          {tr("genui.empty")}
        </Text>
      </If>
      <If when={!props.doc.streaming && (!evaluation().root || evaluation().unknown.length > 0 || program().errors.length > 0)}>
        <Button label={tr("chat.figures.regenerate")} size="sm" variant="ghost" onPress={props.onRegenerate} />
      </If>
      <If when={evaluation().unknown.length > 0 ? evaluation().unknown.join(", ") : ""}>
        {names => (
          <Text
            accessibilityLabel="genui-unsupported"
            style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}
          >
            {tr("genui.unsupportedParts", { names: names() })}
          </Text>
        )}
      </If>
    </View>
    </UiTheme.Provider>
  );
}

// --- Children ------------------------------------------------------------------------

type ChildNode = GenElement | { kind: "text"; text: string; key: string };

/** A slot's value as drawable children: elements and text, nested lists flattened, keys unique. */
function childrenOf(value: unknown, parentKey: string): ChildNode[] {
  const out: ChildNode[] = [];
  const seen = new Map<string, number>();
  const unique = (key: string) => {
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    return count === 0 ? key : `${key}~${count}`;
  };
  const visit = (entry: unknown, index: string) => {
    if (entry === null || entry === undefined || entry === false || isGenAction(entry)) return;
    if (Array.isArray(entry)) {
      entry.forEach((item, position) => visit(item, `${index}.${position}`));
      return;
    }
    if (isGenElement(entry)) {
      out.push({ ...entry, key: unique(entry.key) });
      return;
    }
    const text = display(entry);
    if (text) out.push({ kind: "text", text, key: unique(`${parentKey}/text${index}`) });
  };
  visit(value, "");
  return out;
}

function Children(props: { value: unknown; parentKey: string; ctx: GenContext; inline?: boolean }) {
  return (
    <Each of={childrenOf(props.value, props.parentKey)} key={child => `${child.key}|${child.kind === "text" ? "text" : child.component}`}>
      {child => (
        <If
          when={child().kind === "element"}
          else={<InlineText text={(child() as { text: string }).text} inline={props.inline} />}
        >
          <GenNode node={child() as GenElement} ctx={props.ctx} />
        </If>
      )}
    </Each>
  );
}

// --- Tokens ----------------------------------------------------------------------------

/** OpenUI spacing units (`gap: 2`) in pixels. */
function space(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(64, value * 4));
}

const ALIGN: Record<string, "flex-start" | "center" | "flex-end" | "stretch"> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  stretch: "stretch",
};
const JUSTIFY: Record<string, "flex-start" | "center" | "flex-end" | "space-between"> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  between: "space-between",
};

/** A model-named color: a palette role or semantic diagram token, else the literal CSS color. */
function colorOf(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value.trim()) return fallback;
  const p = palette();
  const roles: Record<string, string> = {
    primary: p.accent,
    accent: p.accent,
    blue: p.accent,
    secondary: p.textSecondary,
    muted: p.textMuted,
    "muted-foreground": p.textMuted,
    foreground: p.text,
    text: p.text,
    surface: p.panelRaised,
    card: p.panelRaised,
    background: p.canvas,
    canvas: p.canvas,
    border: p.border,
    borderSubtle: p.borderSubtle,
    rule: p.borderSubtle,
    success: p.success,
    green: p.success,
    warning: p.warning,
    orange: p.warning,
    yellow: p.warning,
    danger: p.danger,
    error: p.danger,
    red: p.danger,
    info: p.accent,
    neutral: p.textSecondary,
  };
  return roles[value.trim()] ?? value;
}

function radiusOf(value: unknown, fallback: number): number {
  if (typeof value === "number") return Math.max(0, value);
  const named: Record<string, number> = { none: 0, sm: radii.sm, md: radii.md, lg: radii.lg, xl: radii.xl, full: radii.pill };
  return typeof value === "string" ? named[value] ?? fallback : fallback;
}

function dimension(value: unknown): number | `${number}%` | undefined {
  if (typeof value === "number" && value > 0) return value;
  if (typeof value === "string" && /^\d+(\.\d+)?%$/.test(value)) return value as `${number}%`;
  return undefined;
}

const TITLE_SIZES: Record<string, number> = {
  sm: typeScale.body,
  md: typeScale.prose,
  lg: 18,
  xl: 20,
  "2xl": typeScale.pageTitle,
  "3xl": 24,
};
const CARD_TITLE_SIZES: Record<string, number> = {
  sm: typeScale.label,
  md: typeScale.body,
  lg: typeScale.prose,
  xl: typeScale.modalTitle,
  "2xl": 18,
  "3xl": 20,
};
const TEXT_SIZES: Record<string, number> = {
  xs: typeScale.caption,
  sm: typeScale.label,
  md: typeScale.body,
  lg: typeScale.sectionTitle,
};
const ICON_SIZES: Record<string, number> = { sm: 14, md: 16, lg: 20, xl: 24 };

function hasMarkdown(text: string): boolean {
  return /\*\*|\*[^*\s]|`|\[[^\]]+\]\(|^#{1,6}\s|^\s*[-*]\s/m.test(text);
}

/**
 * NSH views default to `flexShrink: 0`, whereas OpenUI Lang assumes CSS Flexbox
 * (`flex-shrink: 1`). Apply this to containers and wrappable text so items inside
 * `Row` or `Box(direction="row")` shrink and wrap instead of overflowing the column.
 */
const FLEX_BOUNDED = { flexShrink: 1, minWidth: 0, maxWidth: "100%" } as const;
const COMPACT_ROW_ITEMS = new Set(["Badge", "Button", "IconButton", "Link"]);
const EQUAL_ROW_CARDS = new Set(["Card", "Flashcard"]);

function InlineText(props: { text: string; inline?: boolean; size?: number; color?: string; weight?: string }) {
  return (
    <If
      when={hasMarkdown(props.text)}
      else={
        <Text
          style={{
            ...FLEX_BOUNDED,
            color: props.color ?? palette().text,
            fontSize: textSize(props.size ?? 14),
            lineHeight: textLineHeight(props.size ?? 14, 1.5),
            fontWeight: (props.weight as "400") ?? "400",
            userSelect: "text",
          }}
        >
          {props.text}
        </Text>
      }
    >
      <View style={FLEX_BOUNDED}>
        <TextView
          markdown={props.text}
          selectable
          links="report"
          onLinkPress={event => {
            if (/^https?:/i.test(event.url)) void openUrl(event.url).catch(() => undefined);
          }}
          styles={createMarkdownStyles({ compact: true, baseFontSize: props.size ?? 14 })}
        />
      </View>
    </If>
  );
}

// --- Components --------------------------------------------------------------------------

function genUIButtonVariant(variant: unknown, color: unknown): ButtonVariant {
  if (color === "danger") return "danger";
  if (variant === "outline" || variant === "ghost") return variant;
  return variant === "soft" ? "secondary" : "primary";
}

/** One element. Its component never changes under one key, so the branch is chosen once. */
function GenNode(props: { node: GenElement; ctx: GenContext }): JSX.Element {
  const component = props.node.component;
  const p = () => props.node.props;
  const key = () => props.node.key;
  const ctx = props.ctx;
  switch (component) {
    case "Col":
    case "Form":
      return (
        <View
          style={{
            ...FLEX_BOUNDED,
            flexDirection: "column",
            gap: space(p().gap, 12),
            alignItems: ALIGN[String(p().align)] ?? "stretch",
          }}
        >
          <Children value={p().children} parentKey={key()} ctx={ctx} />
        </View>
      );
    case "Row": {
      const kids = () => childrenOf(p().children, key());
      const equalCards = () => {
        if (truthy(p().wrap)) return false;
        const list = kids();
        return list.length > 1 && list.every(child => child.kind === "element" && EQUAL_ROW_CARDS.has(child.component));
      };
      if (equalCards()) {
        return <GenEqualCardRow node={props.node} ctx={ctx} />;
      }
      const wrap = () => {
        if (p().wrap !== undefined && p().wrap !== null) return truthy(p().wrap);
        const list = kids();
        return list.length > 1 && list.every(child => child.kind === "element" && COMPACT_ROW_ITEMS.has(child.component));
      };
      const isJustifyBetween = () => String(p().justify) === "between";
      return (
        <View
          style={{
            ...FLEX_BOUNDED,
            width: isJustifyBetween() ? "100%" : undefined,
            flexDirection: "row",
            gap: space(p().gap, 8),
            alignItems: ALIGN[String(p().align)] ?? "center",
            justifyContent: JUSTIFY[String(p().justify)] ?? "flex-start",
            flexWrap: wrap() ? "wrap" : "nowrap",
          }}
        >
          <Children value={p().children} parentKey={key()} ctx={ctx} inline />
        </View>
      );
    }
    case "Box": {
      const boxWidth = () => dimension(p().width);
      const hasFlex = () => typeof p().flex === "number";
      const boxShrink = () => {
        if (hasFlex()) return undefined;
        const w = boxWidth();
        return typeof w === "number" && w <= 64 ? 0 : 1;
      };
      return (
        <View
          style={{
            flexDirection: p().direction === "row" ? "row" : "column",
            gap: space(p().gap, 8),
            padding: space(p().padding, 0),
            backgroundColor: typeof p().background === "string" ? colorOf(p().background, "transparent") : "transparent",
            borderRadius: radiusOf(p().radius, 0),
            borderWidth: truthy(p().border) ? 1 : 0,
            borderColor: palette().borderSubtle,
            width: boxWidth(),
            height: dimension(p().height),
            flex: hasFlex() ? (p().flex as number) : undefined,
            flexShrink: boxShrink(),
            minWidth: 0,
            maxWidth: "100%",
            alignItems: ALIGN[String(p().align)] ?? (p().direction === "row" ? "center" : "stretch"),
            justifyContent: JUSTIFY[String(p().justify)] ?? "flex-start",
            flexWrap: truthy(p().wrap) ? "wrap" : "nowrap",
            overflow: p().radius !== undefined ? "hidden" : "visible",
          }}
        >
          <Children value={p().children} parentKey={key()} ctx={ctx} />
        </View>
      );
    }
    case "Grid":
      return <GenGrid node={props.node} ctx={ctx} />;
    case "Card": {
      const cardCtx: GenContext = { ...ctx, inCard: true, stretchCard: false };
      return (
        <View
          style={{
            ...FLEX_BOUNDED,
            flexGrow: ctx.stretchCard ? 1 : undefined,
            gap: space(p().gap, themeSpace.sm),
            padding: space(p().padding, themeSpace.md),
            borderRadius: radii.md,
            borderCurve: "continuous",
            borderWidth: p().variant === "soft" ? 0 : 1,
            borderColor: palette().borderSubtle,
            backgroundColor: p().variant === "soft" ? palette().surfaceSubtle : palette().panelRaised,
            overflow: "hidden",
          }}
        >
          <Children value={p().children} parentKey={key()} ctx={cardCtx} />
        </View>
      );
    }
    case "Carousel":
      return (
        <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal style={{ width: "100%", ...FLEX_BOUNDED, minHeight: 0 }}>
          <View style={{ flexDirection: "row", gap: space(p().gap, 12) }}>
            <Each of={childrenOf(p().children, key())} key={child => `${child.key}|${child.kind}`}>
              {child => (
                <View style={{ width: typeof p().itemWidth === "number" ? (p().itemWidth as number) : 240 }}>
                  <If when={child().kind === "element"} else={<InlineText text={(child() as { text: string }).text} />}>
                    <GenNode node={child() as GenElement} ctx={ctx} />
                  </If>
                </View>
              )}
            </Each>
          </View>
        </Scroll>
      );
    case "Popover":
      return <GenPopover node={props.node} ctx={ctx} />;
    case "Divider":
      return <View style={{ height: 1, alignSelf: "stretch", backgroundColor: palette().borderSubtle }} />;
    case "Spacer":
      return <View style={{ flex: 1 }} />;
    case "Title": {
      const titlePx = () => {
        const table = ctx.inCard ? CARD_TITLE_SIZES : TITLE_SIZES;
        const fallback = ctx.inCard ? typeScale.body : typeScale.sectionTitle;
        return table[String(p().size)] ?? fallback;
      };
      return (
        <Text
          style={{
            ...FLEX_BOUNDED,
            color: colorOf(p().color, palette().text),
            fontSize: textSize(titlePx()),
            lineHeight: textLineHeight(titlePx(), 1.35),
            fontWeight: uiFontWeight("600"),
            userSelect: "text",
          }}
        >
          {display(p().text)}
        </Text>
      );
    }
    case "Text": {
      const bodyPx = () => TEXT_SIZES[String(p().size)] ?? (ctx.inCard ? typeScale.label : typeScale.body);
      const rawText = () => display(p().text);
      const richMarkdown = () =>
        !Array.isArray(p().text) &&
        typeof p().maxLines !== "number" &&
        !truthy(p().lineThrough) &&
        !truthy(p().italic) &&
        hasMarkdown(rawText());
      return (
        <If
          when={Array.isArray(p().text)}
          else={
            <If
              when={richMarkdown()}
              else={
                <Text
                  style={{
                    ...FLEX_BOUNDED,
                    color: colorOf(p().color, ctx.inCard ? palette().textSecondary : palette().text),
                    fontSize: textSize(bodyPx()),
                    lineHeight: textLineHeight(bodyPx(), 1.55),
                    fontWeight: uiFontWeight(p().weight === "semibold" ? "600" : p().weight === "medium" ? "500" : "400"),
                    fontStyle: truthy(p().italic) ? "italic" : "normal",
                    textDecorationLine: truthy(p().lineThrough) ? "line-through" : "none",
                    fontVariant: truthy(p().tabularNums) ? ["tabular-nums"] : undefined,
                    numberOfLines: typeof p().maxLines === "number" ? (p().maxLines as number) : undefined,
                    textOverflow: typeof p().maxLines === "number" ? "ellipsis" : undefined,
                    userSelect: "text",
                  }}
                >
                  {stripInlineMarkdown(rawText())}
                </Text>
              }
            >
              <InlineText
                text={rawText()}
                size={bodyPx()}
                color={colorOf(p().color, ctx.inCard ? palette().textSecondary : palette().text)}
              />
            </If>
          }
        >
          <View style={{ ...FLEX_BOUNDED, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
            <Children value={p().text} parentKey={key()} ctx={ctx} inline />
          </View>
        </If>
      );
    }
    case "Caption": {
      const capText = () => display(p().text);
      const compactIndex = () => capText().length > 0 && capText().length <= 6;
      return (
        <Text
          style={{
            ...FLEX_BOUNDED,
            flexShrink: compactIndex() ? 0 : 1,
            color: colorOf(p().color, palette().textMuted),
            fontFamily: compactIndex() && /^\d+/.test(capText()) ? fontMono() : undefined,
            fontSize: textSize(12),
            lineHeight: textLineHeight(12, 1.45),
          }}
        >
          {capText()}
        </Text>
      );
    }
    case "Label":
      return (
        <Text style={{ ...FLEX_BOUNDED, color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.4), fontWeight: uiFontWeight("600") }}>
          {display(p().text)}
        </Text>
      );
    case "Badge":
      return <GenBadge node={props.node} />;
    case "Link":
      return (
        <View
          role="link"
          accessibilityLabel={`genui-link-${display(p().text)}`}
          onPress={() => ctx.run({ kind: "action", steps: [{ kind: "fn", name: "OpenUrl", args: [{ kind: "literal", value: display(p().url) }] }], scope: { vars: {} } })}
          style={{
            ...FLEX_BOUNDED,
            minHeight: compactLayout() ? layout.touchTarget : undefined,
            justifyContent: "center",
            borderRadius: radii.xs,
            cursor: "pointer",
            alignSelf: "flex-start",
            userSelect: "none",
            ...pressTransition(MOTION_DURATION.fast),
          }}
          activeStyle={tactileActiveStyle(0.98)}
          focusVisibleStyle={focusRingStyle()}
        >
          <Text style={{ ...FLEX_BOUNDED, color: palette().accent, fontSize: textSize(14), lineHeight: textLineHeight(14, 1.5) }}>
            {display(p().text) || display(p().url)}
          </Text>
        </View>
      );
    case "List":
      return <GenList node={props.node} ctx={ctx} />;
    case "ListItem":
      return <GenListItem node={props.node} ctx={ctx} marker="" />;
    case "Markdown":
      return <InlineText text={`${display(p().text)}\n`} />;
    case "Quote":
      return (
        <View style={{ ...FLEX_BOUNDED, paddingLeft: 12, borderLeftWidth: 2, borderColor: palette().borderStrong, gap: 4 }}>
          <InlineText text={display(p().text)} color={palette().textSecondary} />
          <If when={display(p().cite)}>
            {cite => <Text style={{ ...FLEX_BOUNDED, color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>{`— ${cite()}`}</Text>}
          </If>
        </View>
      );
    case "Code":
      return <GenCode node={props.node} />;
    case "Math": {
      const tex = () => display(p().tex);
      return (
        <View accessibilityLabel="genui-math" style={FLEX_BOUNDED}>
          <TextView document={{ blocks: truthy(p().inline)
            ? [{ type: "paragraph", content: [{ type: "math", tex: tex() }] }]
            : [{ type: "math", tex: tex() }] }} selectable styles={createMarkdownStyles({ compact: true })} />
        </View>
      );
    }
    case "Button":
      return (
        <View style={{ alignSelf: truthy(p().block) ? "stretch" : "flex-start", ...FLEX_BOUNDED }}>
          <Button
            label={display(p().label)}
            variant={genUIButtonVariant(p().variant, p().color)}
            size={p().size === "lg" ? "md" : "sm"}
            fullWidth={truthy(p().block)}
            leadingIcon={iconNameOf(p().icon) ?? undefined}
            disabled={truthy(p().disabled) || !ctx.interactive()}
            accessibilityLabel={`genui-button-${display(p().label)}`}
            style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
            onPress={() => ctx.run(isGenAction(p().action) ? (p().action as GenAction) : null, display(p().label))}
          />
        </View>
      );
    case "IconButton":
      return (
        <IconButton
          icon={iconNameOf(p().icon) ?? "circle-dot"}
          size="sm"
          tooltip={display(p().label) || undefined}
          disabled={!ctx.interactive()}
          accessibilityLabel={`genui-icon-${display(p().label) || display(p().icon)}`}
          style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
          onPress={() => {
            const action = p().action;
            if (isGenAction(action)) ctx.run(action);
          }}
        />
      );
    case "Pressable":
      return (
        <View
          role="button"
          accessibilityLabel={`genui-pressable-${key()}`}
          onPress={() => {
            if (ctx.interactive() && isGenAction(p().action)) ctx.run(p().action as GenAction);
          }}
          style={{
            ...FLEX_BOUNDED,
            padding: space(p().padding, 0),
            borderRadius: radiusOf(p().radius, radii.md),
            borderCurve: "continuous",
            backgroundColor: truthy(p().selected) ? palette().accentSoft : typeof p().background === "string" ? colorOf(p().background, "transparent") : "transparent",
            cursor: "pointer",
            userSelect: "none",
            ...pressTransition(MOTION_DURATION.fast),
          }}
          hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
          activeStyle={tactileActiveStyle(0.98)}
          focusVisibleStyle={focusRingStyle()}
        >
          <Children value={p().children} parentKey={key()} ctx={ctx} />
        </View>
      );
    case "Input":
    case "TextArea":
    case "DatePicker":
      return <GenField node={props.node} ctx={ctx} />;
    case "Select":
    case "SegmentedControl":
    case "RadioGroup":
      return <GenChoice node={props.node} ctx={ctx} />;
    case "Slider":
      return <GenSlider node={props.node} ctx={ctx} />;
    case "Checkbox":
      return <GenCheckbox node={props.node} ctx={ctx} />;
    case "Timer":
      return <GenTimer node={props.node} ctx={ctx} />;
    case "Image":
    case "SearchImage":
      return <GenMediaTile icon="image" caption={display(p().alt) || display(p().query)} url={component === "Image" ? display(p().src) : ""} note={tr("genui.imageNotLoaded")} />;
    case "YouTube":
      return (
        <GenMediaTile
          icon="play"
          caption={display(p().title) || tr("genui.video")}
          url={/^https?:/.test(display(p().video)) ? display(p().video) : `https://www.youtube.com/watch?v=${encodeURIComponent(display(p().video))}`}
          note={tr("genui.videoExternal")}
        />
      );
    case "Map":
      return <GenMap node={props.node} />;
    case "MapMarker":
      return <Text style={{ color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.4) }}>{display(p().label)}</Text>;
    case "Icon":
      return (
        <Icon
          name={iconNameOf(p().name) ?? "circle-dot"}
          size={ICON_SIZES[String(p().size)] ?? 16}
          color={colorOf(p().color, palette().textSecondary)}
        />
      );
    case "Table":
      return <GenTable node={props.node} ctx={ctx} />;
    case "Chart":
      return <GenChart node={props.node} onRegenerate={props.ctx.regenerate} />;
    case "Flashcard":
      return <GenFlashcard node={props.node} ctx={ctx} />;
    case "Celebration":
      return (
        <If when={truthy(p().when)}>
          <View accessibilityLabel="genui-celebration" style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            <Icon name="sparkles" size={16} color={palette().accent} />
          </View>
        </If>
      );
    case "Svg":
      return <GenSvg node={props.node} />;
    case "HtmlView": {
      const html = () => display(p().html);
      const title = () => display(p().title) || undefined;
      const initialHeight = () => {
        const raw = p().height;
        return typeof raw === "number" && raw > 0 ? raw : 320;
      };
      return (
        <If
          when={ctx.capabilities().webView}
          else={<LegacyFigure text={staticHtmlText(html())} title={title()} onRegenerate={ctx.regenerate} />}
        >
          <WebViewFigure
            figureKey={`${ctx.stateKey}:html:${key()}`}
            source={html()}
            title={title()}
            initialHeight={initialHeight()}
            allowExternalLinks={ctx.capabilities().externalLinks}
            onFollowUp={text => {
              ctx.run(null, text);
              return true;
            }}
            onRegenerate={ctx.regenerate}
          />
        </If>
      );
    }
    default:
      // SVG shapes outside an Svg, and anything else this renderer has no drawing for.
      return <View />;
  }
}

function stripInlineMarkdown(text: string): string {
  return text.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
}

function iconNameOf(value: unknown): IconName | null {
  return isIconName(value) ? value : null;
}

function GenEqualCardRow(props: { node: GenElement; ctx: GenContext }) {
  const containerWidth = signal(0);
  const gapPx = () => space(props.node.props.gap, 10);
  const items = computed(() => childrenOf(props.node.props.children, props.node.key));
  const columns = () => {
    const count = Math.max(1, items().length);
    const minCardW = count === 2 ? 220 : 260;
    const width = containerWidth();
    if (width > 0) {
      const gap = gapPx();
      return Math.min(count, Math.max(1, Math.floor((width + gap) / (minCardW + gap))));
    }
    return Math.min(count, 2);
  };
  const rows = computed(() => {
    const list = items();
    const cols = columns();
    const out: Array<{ key: string; items: ChildNode[] }> = [];
    for (let index = 0; index < list.length; index += cols) {
      out.push({ key: `${props.node.key}/cardrow${index}`, items: list.slice(index, index + cols) });
    }
    return out;
  });
  return (
    <View
      onLayout={event => {
        const next = Math.round(event.bounds.size.width);
        if (next > 0 && next !== containerWidth()) containerWidth.set(next);
      }}
      style={{ width: "100%", ...FLEX_BOUNDED, gap: gapPx() }}
    >
      <Each of={rows()} key={row => row.key}>
        {row => (
          <View style={{ flexDirection: "row", width: "100%", minWidth: 0, gap: gapPx(), alignItems: "stretch" }}>
            <Each of={row().items} key={child => `${child.key}|${child.kind}`}>
              {child => (
                <View style={{ flex: 1, minWidth: 0 }}>
                  <GenNode node={child() as GenElement} ctx={{ ...props.ctx, stretchCard: true }} />
                </View>
              )}
            </Each>
            <Each of={Array.from({ length: columns() - row().items.length }, (_, index) => index)} key={index => String(index)}>
              {() => <View style={{ flex: 1, minWidth: 0 }} />}
            </Each>
          </View>
        )}
      </Each>
    </View>
  );
}

function GenGrid(props: { node: GenElement; ctx: GenContext }) {
  const containerWidth = signal(0);
  const gapPx = () => space(props.node.props.gap, 12);
  const items = computed(() => childrenOf(props.node.props.children, props.node.key));
  const hasCardChildren = computed(() =>
    items().some(child => child.kind === "element" && EQUAL_ROW_CARDS.has(child.component)),
  );
  const columns = () => {
    const rawColArg = Math.floor(toNumber(props.node.props.columns));
    const explicitMinChild = toNumber(props.node.props.minChildWidth);
    // Tolerate `Grid(items, 240)` where a pixel minChildWidth (>= 40) was passed in the 2nd positional arg.
    const argWasWidth = rawColArg >= 40 && explicitMinChild <= 0;
    const rawCols = argWasWidth ? 0 : rawColArg;
    const itemCount = Math.max(1, items().length);
    const minChild = argWasWidth
      ? Math.min(rawColArg, 300)
      : explicitMinChild > 0
        ? explicitMinChild
        : hasCardChildren()
          ? 260
          : 0;
    const maxCols = rawCols > 0
      ? Math.max(1, Math.min(6, rawCols, itemCount))
      : minChild > 0
        ? Math.max(1, Math.min(4, itemCount))
        : Math.min(2, itemCount);
    const width = containerWidth();
    if (minChild > 0) {
      if (width > 0) {
        const gap = gapPx();
        const fit = Math.max(1, Math.floor((width + gap) / (minChild + gap)));
        return Math.min(maxCols, fit);
      }
      return Math.min(maxCols, 2);
    }
    return maxCols;
  };
  const rows = computed(() => {
    const list = items();
    const cols = columns();
    const out: Array<{ key: string; items: ChildNode[] }> = [];
    for (let index = 0; index < list.length; index += cols) {
      out.push({ key: `${props.node.key}/row${index}`, items: list.slice(index, index + cols) });
    }
    return out;
  });
  return (
    <View
      onLayout={event => {
        const next = Math.round(event.bounds.size.width);
        if (next > 0 && next !== containerWidth()) containerWidth.set(next);
      }}
      style={{ width: "100%", ...FLEX_BOUNDED, gap: gapPx() }}
    >
      <Each of={rows()} key={row => row.key}>
        {row => (
          <View style={{ flexDirection: "row", width: "100%", minWidth: 0, gap: gapPx(), alignItems: "stretch" }}>
            <Each of={row().items} key={child => `${child.key}|${child.kind}`}>
              {child => (
                <View style={{ flex: 1, minWidth: 0 }}>
                  <If when={child().kind === "element"} else={<InlineText text={(child() as { text: string }).text} />}>
                    <GenNode node={child() as GenElement} ctx={{ ...props.ctx, stretchCard: true }} />
                  </If>
                </View>
              )}
            </Each>
            <Each of={Array.from({ length: columns() - row().items.length }, (_, index) => index)} key={index => String(index)}>
              {() => <View style={{ flex: 1, minWidth: 0 }} />}
            </Each>
          </View>
        )}
      </Each>
    </View>
  );
}

function GenPopover(props: { node: GenElement; ctx: GenContext }) {
  const open = signal(false);
  const fade = createPopupFade(open, MOTION_DURATION.popover);
  return (
    <View style={{ gap: themeSpace.chip, alignSelf: "flex-start" }}>
      <View
        role="button"
        accessibilityLabel={`genui-popover-${props.node.key}`}
        onPress={() => open.set(!open())}
        style={{
          minHeight: compactLayout() ? layout.touchTarget : undefined,
          borderRadius: radii.sm,
          cursor: "pointer",
          flexDirection: "row",
          alignItems: "center",
          gap: themeSpace.xs,
          userSelect: "none",
          ...pressTransition(MOTION_DURATION.fast),
        }}
        activeStyle={tactileActiveStyle(0.98)}
        focusVisibleStyle={focusRingStyle()}
      >
        <Children value={props.node.props.trigger} parentKey={`${props.node.key}/trigger`} ctx={props.ctx} inline />
      </View>
      <If when={fade.present()}>
        <View
          accessibilityElementsHidden={!open()}
          style={{
            opacity: fade.opacity,
            pointerEvents: open() ? "auto" : "none",
            padding: themeSpace.md,
            borderRadius: radii.md,
            borderCurve: "continuous",
            borderWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().popoverBg,
            maxWidth: 360,
            gap: themeSpace.chip,
          }}
        >
          <Children value={props.node.props.content} parentKey={`${props.node.key}/content`} ctx={props.ctx} />
        </View>
      </If>
    </View>
  );
}

function GenBadge(props: { node: GenElement }) {
  const tone = () => {
    const p = palette();
    switch (props.node.props.color) {
      case "success":
        return { bg: p.successSoft, fg: p.success };
      case "warning":
        return { bg: p.warningSoft, fg: p.warning };
      case "danger":
        return { bg: p.dangerSoft, fg: p.danger };
      case "info":
      case "purple":
      case "pink":
        return { bg: p.accentSoft, fg: p.accent };
      default:
        return { bg: p.surfaceSubtle, fg: p.textSecondary };
    }
  };
  return (
    <View
      style={{
        ...FLEX_BOUNDED,
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: radii.pill,
        backgroundColor: tone().bg,
      }}
    >
      <If when={iconNameOf(props.node.props.icon)}>
        {icon => <Icon name={icon()} size={12} color={tone().fg} />}
      </If>
      <Text style={{ ...FLEX_BOUNDED, color: tone().fg, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4), fontWeight: uiFontWeight("500") }}>
        {display(props.node.props.text)}
      </Text>
    </View>
  );
}

function GenList(props: { node: GenElement; ctx: GenContext }) {
  const items = computed(() => childrenOf(props.node.props.items, props.node.key));
  const timeline = () => truthy(props.node.props.timeline);
  const marker = (index: number) =>
    props.node.props.marker === "none" ? "" : props.node.props.marker === "number" ? `${index + 1}.` : "•";
  return (
    <If
      when={timeline()}
      else={
        <View style={{ ...FLEX_BOUNDED, gap: 6 }}>
          <Each of={items()} key={child => `${child.key}|${child.kind}`}>
            {(child, index) => (
              <If
                when={child().kind === "element" && (child() as GenElement).component === "ListItem"}
                else={
                  <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-start", minWidth: 0 }}>
                    <Text style={{ width: 18, color: palette().textMuted, fontSize: textSize(14), lineHeight: textLineHeight(14, 1.5) }}>
                      {marker(index())}
                    </Text>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <If when={child().kind === "element"} else={<InlineText text={(child() as { text: string }).text} />}>
                        <GenNode node={child() as GenElement} ctx={props.ctx} />
                      </If>
                    </View>
                  </View>
                }
              >
                <GenListItem node={child() as GenElement} ctx={props.ctx} marker={marker(index())} />
              </If>
            )}
          </Each>
        </View>
      }
    >
      <View accessibilityLabel={`genui-timeline-${props.node.key}`} style={{ ...FLEX_BOUNDED, gap: 0 }}>
        <Each of={items()} key={child => `${child.key}|${child.kind}`}>
          {(child, index) => {
            const first = () => index() === 0;
            const last = () => index() === items().length - 1;
            const listItem = () =>
              child().kind === "element" && (child() as GenElement).component === "ListItem"
                ? (child() as GenElement)
                : null;
            return (
              <View style={{ flexDirection: "row", alignItems: "stretch", minWidth: 0 }}>
                <View style={{ width: 18, alignItems: "center" }}>
                  <View style={{ width: 1, height: 14, backgroundColor: first() ? "transparent" : palette().border }} />
                  <View
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: radii.pill,
                      borderWidth: 1.5,
                      borderColor: first() ? palette().accent : palette().borderStrong,
                      backgroundColor: first() ? palette().accent : palette().canvas,
                    }}
                  />
                  <View style={{ width: 1, flex: 1, backgroundColor: last() ? "transparent" : palette().border }} />
                </View>
                <View
                  style={{
                    flex: 1,
                    minWidth: 0,
                    paddingLeft: themeSpace.md,
                    paddingTop: themeSpace.sm,
                    paddingBottom: last() ? themeSpace.xs : themeSpace.md,
                    borderBottomWidth: last() ? 0 : 1,
                    borderColor: palette().borderSubtle,
                    gap: themeSpace.xs,
                  }}
                >
                  <If
                    when={listItem()}
                    else={
                      <If when={child().kind === "element"} else={<InlineText text={(child() as { text: string }).text} />}>
                        <GenNode node={child() as GenElement} ctx={props.ctx} />
                      </If>
                    }
                  >
                    {item => (
                      <View style={{ ...FLEX_BOUNDED, gap: themeSpace.hair }}>
                        <If when={display(item().props.marker)}>
                          {badge => (
                            <Text
                              style={{
                                color: palette().textMuted,
                                fontFamily: fontMono(),
                                fontSize: textSize(11),
                                lineHeight: textLineHeight(11, 1.35),
                              }}
                            >
                              {badge()}
                            </Text>
                          )}
                        </If>
                        <Text
                          style={{
                            ...FLEX_BOUNDED,
                            color: palette().text,
                            fontSize: textSize(14),
                            lineHeight: textLineHeight(14, 1.4),
                            fontWeight: uiFontWeight("600"),
                            userSelect: "text",
                          }}
                        >
                          {display(item().props.title)}
                        </Text>
                        <If when={display(item().props.description)}>
                          {desc => (
                            <Text
                              style={{
                                ...FLEX_BOUNDED,
                                color: palette().textSecondary,
                                fontSize: textSize(13),
                                lineHeight: textLineHeight(13, 1.55),
                                userSelect: "text",
                              }}
                            >
                              {desc()}
                            </Text>
                          )}
                        </If>
                        <Children value={item().props.children} parentKey={item().key} ctx={props.ctx} />
                      </View>
                    )}
                  </If>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

function GenListItem(props: { node: GenElement; ctx: GenContext; marker: string }) {
  return (
    <View style={{ ...FLEX_BOUNDED, flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
      <Text style={{ minWidth: 18, color: palette().textMuted, fontSize: textSize(13), lineHeight: textLineHeight(14, 1.5) }}>
        {display(props.node.props.marker) || props.marker}
      </Text>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ ...FLEX_BOUNDED, color: palette().text, fontSize: textSize(14), lineHeight: textLineHeight(14, 1.5), fontWeight: uiFontWeight("500"), userSelect: "text" }}>
          {display(props.node.props.title)}
        </Text>
        <If when={display(props.node.props.description)}>
          {text => <Text style={{ ...FLEX_BOUNDED, color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.45) }}>{text()}</Text>}
        </If>
        <Children value={props.node.props.children} parentKey={props.node.key} ctx={props.ctx} />
      </View>
    </View>
  );
}

function GenCode(props: { node: GenElement }) {
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });
  return (
    <View style={{ width: "100%", ...FLEX_BOUNDED, borderRadius: radii.md, borderCurve: "continuous", backgroundColor: palette().surfaceSubtle, padding: themeSpace.md, gap: themeSpace.chip }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.3) }}>
          {display(props.node.props.language)}
        </Text>
        <IconButton
          icon={copied() ? "check" : "copy"}
          size="xs"
          accessibilityLabel="genui-copy-code"
          tooltip={copied() ? tr("common.copied") : tr("common.copy")}
          style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
          onPress={() => {
            void Clipboard.writeText(display(props.node.props.code)).then(() => {
              copied.set(true);
              if (copyTimer) clearTimeout(copyTimer);
              copyTimer = setTimeout(() => {
                copyTimer = null;
                copied.set(false);
              }, 1600);
            });
          }}
        />
      </View>
      <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal style={{ width: "100%", minWidth: 0, minHeight: 0 }}>
        <Text style={{ color: palette().text, fontFamily: fontMono(), fontSize: textSize(12), lineHeight: textLineHeight(12, 1.55), userSelect: "text" }}>
          {display(props.node.props.code)}
        </Text>
      </Scroll>
    </View>
  );
}

function fieldLabel(props: { label: unknown }) {
  return (
    <If when={display(props.label)}>
      {text => (
        <Text style={{ color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.4), fontWeight: uiFontWeight("500") }}>
          {text()}
        </Text>
      )}
    </If>
  );
}

function GenField(props: { node: GenElement; ctx: GenContext }) {
  const focused = signal(false);
  const p = () => props.node.props;
  const binding = () => props.node.bindings.value;
  const multiline = props.node.component === "TextArea";
  return (
    <View style={{ ...FLEX_BOUNDED, gap: themeSpace.chip }}>
      {fieldLabel({ label: p().label })}
      <Field
        value={display(p().value)}
        placeholder={display(p().placeholder) || (props.node.component === "DatePicker" ? "YYYY-MM-DD" : "")}
        multiline={multiline}
        label={`genui-field-${display(p().label) || binding() || props.node.key}`}
        readonly={!binding() || !props.ctx.interactive()}
        onFocus={() => focused.set(true)}
        onBlur={() => focused.set(false)}
        style={{
          minHeight: multiline
            ? 20 * Math.max(2, toNumber(p().rows) || 3)
            : compactLayout()
              ? layout.touchTarget
              : controlHeight.md,
          paddingHorizontal: themeSpace.md,
          paddingVertical: themeSpace.chip,
          borderRadius: radii.sm,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: focused() ? palette().fieldFocusBorder : palette().border,
          backgroundColor: palette().inputBg,
        }}
        inputStyle={{
          fontFamily: inputFontSans(),
          fontSize: compactLayout() ? Math.max(16, textSize(14)) : textSize(14),
          color: palette().text,
          ...paintTransition(MOTION_DURATION.fast),
        }}
        onChange={value => {
          const name = binding();
          if (!name) return;
          if (p().type === "number") {
            const parsed = Number(value);
            props.ctx.set(name, value.trim() === "" || Number.isNaN(parsed) ? value : parsed);
          } else props.ctx.set(name, value);
        }}
      />
    </View>
  );
}

interface ChoiceOption {
  value: string;
  label: string;
  description?: string;
}

function optionsOf(value: unknown): ChoiceOption[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",").map(part => part.trim()) : [];
  return raw.flatMap(entry => {
    if (typeof entry === "string" && entry) return [{ value: entry, label: entry }];
    if (typeof entry === "number") return [{ value: String(entry), label: String(entry) }];
    if (entry && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      const optionValue = display(record.value ?? record.label);
      if (!optionValue) return [];
      return [{ value: optionValue, label: display(record.label) || optionValue, ...(record.description ? { description: display(record.description) } : {}) }];
    }
    return [];
  });
}

function GenChoice(props: { node: GenElement; ctx: GenContext }) {
  const p = () => props.node.props;
  const options = computed(() => optionsOf(p().options));
  const current = () => display(p().value);
  const choose = (value: string) => {
    const name = props.node.bindings.value;
    if (name && props.ctx.interactive()) props.ctx.set(name, value);
  };
  const kind = () => props.node.component;
  const useSegmented = computed(
    () =>
      kind() === "SegmentedControl" ||
      p().variant === "pills" ||
      (kind() === "RadioGroup" && !p().variant && options().length <= 4 && !options().some(option => option.description)),
  );
  if (props.node.component === "Select") {
    return (
      <View style={{ gap: themeSpace.chip, alignSelf: "flex-start", minWidth: 0, maxWidth: "100%" }}>
        {fieldLabel({ label: p().label })}
        <SelectDropdown
          options={options().map(option => ({ value: option.value, label: option.label }))}
          value={current() || null}
          placeholder={display(p().placeholder) || undefined}
          accessibilityLabel={`genui-select-${display(p().label) || props.node.key}`}
          onChange={value => choose(value)}
        />
      </View>
    );
  }
  return (
    <If
      when={useSegmented()}
      else={
        <View style={{ ...FLEX_BOUNDED, gap: themeSpace.chip }}>
          {fieldLabel({ label: p().label })}
          <Each of={options()} key={option => option.value}>
            {option => (
              <Radio
                label={`genui-option-${option().value}`}
                checked={current() === option().value}
                readOnly={!props.node.bindings.value || !props.ctx.interactive()}
                onCheckedChange={() => choose(option().value)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  minHeight: compactLayout() ? layout.touchTarget : undefined,
                  gap: themeSpace.sm,
                  padding: p().variant === "cards" ? themeSpace.md : themeSpace.chip,
                  borderRadius: radii.md,
                  borderCurve: "continuous",
                  borderWidth: p().variant === "cards" ? 1 : 0,
                  borderColor: current() === option().value ? palette().accentBorder : palette().borderSubtle,
                  backgroundColor: current() === option().value && p().variant === "cards" ? palette().accentSoft : "transparent",
                  cursor: "pointer",
                  userSelect: "none",
                  ...pressTransition(MOTION_DURATION.fast),
                }}

              >
                <View style={{ flex: 1, minWidth: 0, gap: themeSpace.hair }}>
                  <Text style={{ ...FLEX_BOUNDED, color: palette().text, fontSize: textSize(14), lineHeight: textLineHeight(14, 1.4) }}>{option().label}</Text>
                  <If when={option().description ?? ""}>
                    {text => <Text style={{ ...FLEX_BOUNDED, color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>{text()}</Text>}
                  </If>
                </View>
              </Radio>
            )}
          </Each>
        </View>
      }
    >
      <View style={{ gap: themeSpace.chip, alignSelf: truthy(p().block) ? "stretch" : "flex-start", ...FLEX_BOUNDED }}>
        {fieldLabel({ label: p().label })}
        <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal scrollbar={false} style={{ maxWidth: "100%", minWidth: 0 }}>
          <SegmentedTabs
            options={options().map(option => ({ value: option.value, label: option.label }))}
            value={current()}
            size="sm"
            onChange={value => choose(value)}
          />
        </Scroll>
      </View>
    </If>
  );
}

function GenSlider(props: { node: GenElement; ctx: GenContext }) {
  const p = () => props.node.props;
  const min = () => toNumber(p().min);
  const max = () => (toNumber(p().max) > min() ? toNumber(p().max) : min() + 100);
  const value = () => Math.min(max(), Math.max(min(), toNumber(p().value)));
  const shown = () => {
    const unit = display(p().unit);
    const text = display(value());
    return unit === "$" ? `$${text}` : unit ? `${text}${unit === "%" ? "" : " "}${unit}` : text;
  };
  return (
    <View style={{ ...FLEX_BOUNDED, gap: themeSpace.chip }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        {fieldLabel({ label: p().label })}
        <Text style={{ color: palette().textSecondary, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.4), fontVariant: ["tabular-nums"] }}>
          {shown()}
        </Text>
      </View>
      <RangeSlider color={palette().accent} trackColor="transparent" radius={radii.pill}
        value={value()}
        min={min()}
        max={max()}
        step={toNumber(p().step) || 1}
        accessibilityLabel={`genui-slider-${display(p().label) || props.node.key}`}
        disabled={!props.node.bindings.value || !props.ctx.interactive()}
        style={{ height: compactLayout() ? layout.touchTarget : themeSpace.xl, justifyContent: "center" }}
        trackStyle={{ height: compactLayout() ? layout.touchTarget : themeSpace.xl, justifyContent: "center" }}
        indicatorStyle={{ height: themeSpace.xs, borderRadius: radii.pill, backgroundColor: palette().surfaceTertiary }}
        rangeStyle={{ height: themeSpace.xs, borderRadius: radii.pill, backgroundColor: palette().accent }}
        thumbStyle={{ width: themeSpace.lg, height: themeSpace.lg, borderRadius: radii.pill, backgroundColor: palette().panelRaised, borderWidth: 1, borderColor: palette().borderStrong }}
        onChange={next => {
          const name = props.node.bindings.value;
          if (name) props.ctx.set(name, next);
        }}
      />
    </View>
  );
}

function GenCheckbox(props: { node: GenElement; ctx: GenContext }) {
  const checked = () => truthy(props.node.props.checked);
  return (
    <Checkbox
      label={`genui-check-${display(props.node.props.label)}`}
      checked={checked()} readOnly={!props.node.bindings.checked || !props.ctx.interactive()}
      onCheckedChange={next => {
        const name = props.node.bindings.checked;
        if (name && props.ctx.interactive()) props.ctx.set(name, next);
      }}
      style={{
        ...FLEX_BOUNDED,
        flexDirection: "row",
        alignItems: "center",
        minHeight: compactLayout() ? layout.touchTarget : undefined,
        gap: themeSpace.sm,
        cursor: "pointer",
        alignSelf: "flex-start",
        paddingVertical: themeSpace.hair,
        borderRadius: radii.xs,
        userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast),
      }}

    >
      <Text
        style={{
          flexShrink: 1,
          minWidth: 0,
          color: checked() && truthy(props.node.props.lineThrough) ? palette().textMuted : palette().text,
          fontSize: textSize(14),
          lineHeight: textLineHeight(14, 1.4),
          textDecorationLine: checked() && truthy(props.node.props.lineThrough) ? "line-through" : "none",
        }}
      >
        {display(props.node.props.label)}
      </Text>
    </Checkbox>
  );
}

function GenTimer(props: { node: GenElement; ctx: GenContext }) {
  const running = signal(false);
  let interval: ReturnType<typeof setInterval> | null = null;
  const initial = toNumber(props.node.props.seconds);
  const local = signal(initial);
  const seconds = () => (props.node.bindings.seconds ? toNumber(props.node.props.seconds) : local());
  const write = (value: number) => {
    const name = props.node.bindings.seconds;
    if (name) props.ctx.set(name, value);
    else local.set(value);
  };
  const stop = () => {
    if (interval !== null) clearInterval(interval);
    interval = null;
    running.set(false);
  };
  cleanup(stop);
  const start = () => {
    if (interval !== null || seconds() <= 0) return;
    running.set(true);
    interval = setInterval(() => {
      const next = Math.max(0, seconds() - 1);
      write(next);
      if (next <= 0) stop();
    }, 1000);
  };
  const clock = () => {
    const total = Math.max(0, Math.floor(seconds()));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: themeSpace.sm, alignSelf: "flex-start" }}>
      <View style={{ gap: themeSpace.hair }}>
        <If when={display(props.node.props.label)}>
          {label => <Text style={{ color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.3) }}>{label()}</Text>}
        </If>
        <Text
          style={{
            color: palette().text,
            fontSize: textSize(typeScale.pageTitle),
            lineHeight: textLineHeight(typeScale.pageTitle, 1.2),
            fontWeight: uiFontWeight("600"),
            fontVariant: ["tabular-nums"],
          }}
        >
          {clock()}
        </Text>
      </View>
      <IconButton
        icon={running() ? "pause" : "play"}
        size="sm"
        accessibilityLabel="genui-timer-toggle"
        style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
        onPress={() => (running() ? stop() : start())}
      />
      <IconButton
        icon="undo"
        size="sm"
        accessibilityLabel="genui-timer-reset"
        style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
        onPress={() => {
          stop();
          write(initial);
        }}
      />
    </View>
  );
}

function GenMediaTile(props: { icon: IconName; caption: string; url: string; note: string }) {
  return (
    <View
      style={{
        ...FLEX_BOUNDED,
        flexDirection: "row",
        alignItems: "center",
        gap: themeSpace.sm,
        padding: themeSpace.md,
        borderRadius: radii.md,
        borderCurve: "continuous",
        backgroundColor: palette().surfaceSubtle,
      }}
    >
      <Icon name={props.icon} size={18} color={palette().textMuted} />
      <View style={{ flex: 1, minWidth: 0, gap: themeSpace.hair }}>
        <Text style={{ color: palette().text, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.4), numberOfLines: 2, textOverflow: "ellipsis" }}>
          {props.caption || tr("genui.image")}
        </Text>
        <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.35) }}>{props.note}</Text>
      </View>
      <If when={/^https?:\/\//i.test(props.url) ? props.url : ""}>
        {url => (
          <Button
            label={tr("genui.open")}
            variant="ghost"
            size="xs"
            trailingIcon="external-link"
            style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
            onPress={() => void openUrl(url()).catch(() => undefined)}
          />
        )}
      </If>
    </View>
  );
}

function GenMap(props: { node: GenElement }) {
  const markers = computed(() =>
    childrenOf(props.node.props.markers, props.node.key).flatMap(child =>
      child.kind === "element" && child.component === "MapMarker"
        ? [{ key: child.key, label: display(child.props.label), lat: toNumber(child.props.lat), lng: toNumber(child.props.lng) }]
        : [],
    ),
  );
  return (
    <View style={{ width: "100%", ...FLEX_BOUNDED, gap: themeSpace.xs, padding: themeSpace.md, borderRadius: radii.md, borderCurve: "continuous", backgroundColor: palette().surfaceSubtle }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: themeSpace.sm }}>
        <Icon name="compass" size={16} color={palette().textMuted} />
        <Text style={{ flex: 1, color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>
          {tr("genui.mapNotDrawn")}
        </Text>
      </View>
      <Each of={markers()} key={marker => marker.key}>
        {marker => (
          <View style={{ flexDirection: "row", alignItems: "center", gap: themeSpace.sm, minHeight: compactLayout() ? layout.touchTarget : controlHeight.sm }}>
            <Text style={{ flex: 1, minWidth: 0, color: palette().text, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.4) }}>
              {marker().label}
            </Text>
            <Button
              label={tr("genui.open")}
              variant="ghost"
              size="xs"
              trailingIcon="external-link"
              style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
              onPress={() =>
                void openUrl(`https://www.openstreetmap.org/?mlat=${marker().lat}&mlon=${marker().lng}#map=15/${marker().lat}/${marker().lng}`).catch(
                  () => undefined,
                )
              }
            />
          </View>
        )}
      </Each>
    </View>
  );
}

function GenTable(props: { node: GenElement; ctx: GenContext }) {
  const columns = computed(() => (Array.isArray(props.node.props.columns) ? props.node.props.columns.map(display) : []));
  const rows = computed(() => (Array.isArray(props.node.props.rows) ? props.node.props.rows : []).map((row, index) => ({
    key: `${props.node.key}/r${index}`,
    cells: Array.isArray(row) ? row : [row],
  })));
  const numeric = computed(() =>
    columns().map((_, column) => rows().length > 0 && rows().every(row => typeof row.cells[column] === "number")),
  );
  const wideTable = computed(() => columns().length > 4);
  const cellStyle = (column: number) => ({
    flex: 1,
    minWidth: wideTable() ? (compactLayout() ? 112 : 96) : 0,
    paddingHorizontal: themeSpace.md,
    paddingVertical: themeSpace.sm,
    alignItems: numeric()[column] ? ("flex-end" as const) : ("flex-start" as const),
  });
  return (
    <View style={{ width: "100%", ...FLEX_BOUNDED, borderRadius: radii.md, borderCurve: "continuous", borderWidth: 1, borderColor: palette().borderSubtle, overflow: "hidden" }}>
      <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal style={{ width: "100%", minWidth: 0, minHeight: 0 }} contentStyle={{ width: wideTable() ? undefined : "100%", minWidth: "100%" }}>
        <View style={{ width: wideTable() ? undefined : "100%", minWidth: "100%" }}>
          <View style={{ flexDirection: "row", backgroundColor: palette().surfaceSubtle }}>
            <Each of={columns().map((name, index) => ({ name, index }))} key={column => `${column.index}`}>
              {column => (
                <View style={cellStyle(column().index)}>
                  <Text style={{ ...FLEX_BOUNDED, color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.3), fontWeight: uiFontWeight("600") }}>
                    {column().name}
                  </Text>
                </View>
              )}
            </Each>
          </View>
          <Each of={rows()} key={row => row.key}>
            {row => (
              <View style={{ flexDirection: "row", borderTopWidth: 1, borderColor: palette().borderSubtle }}>
                <Each of={columns().map((_, index) => index)} key={index => String(index)}>
                  {index => (
                    <View style={cellStyle(index())}>
                      <If
                        when={isGenElement(row().cells[index()])}
                        else={
                          <Text
                            style={{
                              ...FLEX_BOUNDED,
                              color: palette().text,
                              fontSize: textSize(13),
                              lineHeight: textLineHeight(13, 1.4),
                              fontVariant: numeric()[index()] ? ["tabular-nums"] : undefined,
                              userSelect: "text",
                            }}
                          >
                            {display(row().cells[index()])}
                          </Text>
                        }
                      >
                        <GenNode node={row().cells[index()] as GenElement} ctx={props.ctx} />
                      </If>
                    </View>
                  )}
                </Each>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}

const SERIES_COLORS = (): string[] => {
  const p = palette();
  return p.gitLanes?.length ? [...p.gitLanes] : [p.accent, p.success, p.warning, p.danger, p.textSecondary, p.brandWarm];
};

function formatChartValue(value: number, format: unknown, currency: unknown): string {
  return formatAxisTick(value, format, currency);
}

function GenChart(props: { node: GenElement; onRegenerate: () => void }) {
  const p = () => props.node.props;
  const data = computed(() => (Array.isArray(p().data) ? (p().data as unknown[]) : []).filter(row => row && typeof row === "object") as Record<string, unknown>[]);
  const xKey = () => (typeof p().x === "string" ? (p().x as string) : Object.keys(data()[0] ?? {}).find(key => typeof data()[0]?.[key] !== "number") ?? "");
  const series = computed(() => {
    if (Array.isArray(p().series)) return (p().series as unknown[]).map(display).filter(Boolean);
    const first = data()[0] ?? {};
    return Object.keys(first).filter(key => key !== xKey() && typeof first[key] === "number");
  });
  const type = () => display(p().type) || "bar";
  const height = () => Math.max(120, Math.min(480, toNumber(p().height) || 220));
  const empty = computed(() => data().length === 0 || series().length === 0);
  return (
    <If when={["line", "bar", "area", "pie", "donut", "scatter"].includes(type())} else={<LegacyFigure text={observationText(p())} onRegenerate={props.onRegenerate} />}>
    <View style={{ width: "100%", ...FLEX_BOUNDED, gap: themeSpace.sm }} accessibilityLabel={`genui-chart-${type()}`}>
      <If
        when={!empty()}
        else={
          <View
            style={{
              padding: themeSpace.md,
              borderRadius: radii.md,
              backgroundColor: palette().surfaceSubtle,
              alignItems: "center",
            }}
          >
            <Text style={{ color: palette().textMuted, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.45) }}>
              {tr("genui.empty")}
            </Text>
          </View>
        }
      >
        <Canvas
          style={{ height: height(), alignSelf: "stretch" }}
          draw={(cx, size) => {
            const rows = data();
            const keys = series();
            const colors = SERIES_COLORS();
            const pal = palette();
            if (size.width <= 0 || size.height <= 0 || rows.length === 0 || keys.length === 0) return;
            const kind = type();
            if (kind === "pie" || kind === "donut") {
              const values = rows.map(row => Math.max(0, toNumber(row[keys[0]])));
              const total = values.reduce((sum, value) => sum + value, 0) || 1;
              const radius = Math.max(8, Math.min(size.width, size.height) / 2 - 8);
              const centerX = size.width / 2;
              const centerY = size.height / 2;
              let angle = -Math.PI / 2;
              values.forEach((value, index) => {
                const sweep = (value / total) * Math.PI * 2;
                cx.beginPath();
                cx.moveTo(centerX, centerY);
                cx.arc(centerX, centerY, radius, angle, angle + sweep);
                cx.closePath();
                cx.fillStyle = colors[index % colors.length];
                cx.fill();
                angle += sweep;
              });
              if (kind === "donut") {
                cx.beginPath();
                cx.arc(centerX, centerY, radius * 0.58, 0, Math.PI * 2);
                cx.fillStyle = pal.canvas;
                cx.fill();
              }
              return;
            }
            const stacked = truthy(p().stacked);
            const totals = rows.map(row => keys.reduce((sum, key) => sum + Math.max(0, toNumber(row[key])), 0));
            const rawMax = Math.max(1, ...(stacked && kind === "bar" ? totals : rows.flatMap(row => keys.map(key => toNumber(row[key])))));
            const rawMin = Math.min(0, ...rows.flatMap(row => keys.map(key => toNumber(row[key]))));
            const axis = niceAxisScale(rawMin, rawMax, 4);
            const minValue = axis.min;
            const maxValue = axis.max;
            cx.font = canvasFont(11);
            const yLabels = axis.ticks.map(value => ({
              value,
              text: formatChartValue(value, p().format, p().currency),
            }));
            let maxLabelWidth = 24;
            for (const entry of yLabels) {
              const measured =
                typeof cx.measureText === "function" ? cx.measureText(entry.text).width : entry.text.length * 6.5;
              if (measured > maxLabelWidth) maxLabelWidth = measured;
            }
            const left = Math.max(38, Math.min(Math.round(size.width * 0.3), Math.ceil(maxLabelWidth) + 14));
            const topPad = 12;
            const rightPad = 12;
            const bottom = 24;
            const plotWidth = Math.max(24, size.width - left - rightPad);
            const plotHeight = Math.max(24, size.height - topPad - bottom);
            const yOf = (value: number) => topPad + plotHeight - ((value - minValue) / (maxValue - minValue || 1)) * plotHeight;
            cx.lineWidth = 1;
            for (const entry of yLabels) {
              const y = yOf(entry.value);
              cx.strokeStyle = entry.value === 0 ? pal.border : pal.borderSubtle;
              cx.beginPath();
              cx.moveTo(left, y);
              cx.lineTo(size.width - rightPad, y);
              cx.stroke();
              cx.fillStyle = pal.textMuted;
              cx.textAlign = "right";
              cx.fillText(entry.text, Math.round(left - 8), Math.round(y + 4));
            }
            cx.textAlign = "left";
            const slot = plotWidth / rows.length;
            const maxXLabels = Math.max(1, Math.floor(plotWidth / 56));
            const xStep = Math.max(1, Math.ceil(rows.length / maxXLabels));
            rows.forEach((row, index) => {
              const label = display(row[xKey()]);
              if (index % xStep === 0) {
                cx.fillStyle = pal.textMuted;
                cx.textAlign = "center";
                cx.fillText(label.slice(0, 10), Math.round(left + index * slot + slot / 2), Math.round(size.height - 6));
              }
            });
            cx.textAlign = "left";
            if (kind === "bar") {
              rows.forEach((row, index) => {
                let base = 0;
                const groupWidth = Math.max(4, Math.min(48, slot * 0.64));
                const groupOffset = (slot - groupWidth) / 2;
                keys.forEach((key, seriesIndex) => {
                  const value = toNumber(row[key]);
                  cx.fillStyle = colors[seriesIndex % colors.length];
                  if (stacked) {
                    const top = yOf(base + value);
                    const barHeight = Math.max(0, yOf(base) - top);
                    cx.fillRect(left + index * slot + groupOffset, top, groupWidth, barHeight);
                    base += value;
                  } else {
                    const width = groupWidth / keys.length;
                    const barWidth = Math.max(2, width - 2);
                    const top = yOf(Math.max(0, value));
                    const barHeight = Math.abs(yOf(value) - yOf(0));
                    const x = left + index * slot + groupOffset + seriesIndex * width;
                    const r = Math.min(3, barWidth / 2, barHeight);
                    if (r > 0 && value >= 0) {
                      const barPath = new Path2D();
                      barPath.roundRect(x, top, barWidth, barHeight, r);
                      cx.fill(barPath);
                    } else {
                      cx.fillRect(x, top, barWidth, barHeight);
                    }
                  }
                });
              });
              return;
            }
            keys.forEach((key, seriesIndex) => {
              const color = colors[seriesIndex % colors.length];
              const points = rows.map((row, index) => [left + index * slot + slot / 2, yOf(toNumber(row[key]))] as const);
              if (kind === "scatter") {
                cx.fillStyle = color;
                for (const [x, y] of points) {
                  cx.beginPath();
                  cx.arc(x, y, 4, 0, Math.PI * 2);
                  cx.fill();
                }
                return;
              }
              if (kind === "area" && points.length > 1) {
                cx.beginPath();
                points.forEach(([x, y], index) => (index === 0 ? cx.moveTo(x, y) : cx.lineTo(x, y)));
                cx.lineTo(points[points.length - 1][0], yOf(0));
                cx.lineTo(points[0][0], yOf(0));
                cx.closePath();
                cx.globalAlpha = 0.14;
                cx.fillStyle = color;
                cx.fill();
                cx.globalAlpha = 1;
              }
              cx.beginPath();
              points.forEach(([x, y], index) => (index === 0 ? cx.moveTo(x, y) : cx.lineTo(x, y)));
              cx.strokeStyle = color;
              cx.lineWidth = 2;
              cx.stroke();
              if (points.length <= 24) {
                for (const [x, y] of points) {
                  cx.fillStyle = pal.canvas;
                  cx.beginPath();
                  cx.arc(x, y, 3.2, 0, Math.PI * 2);
                  cx.fill();
                  cx.strokeStyle = color;
                  cx.lineWidth = 1.6;
                  cx.stroke();
                }
              }
            });
          }}
        />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: themeSpace.md }}>
          <Each
            of={(type() === "pie" || type() === "donut" ? data().map(row => display(row[xKey()])) : series()).map((name, index) => ({ name, index }))}
            key={entry => `${entry.index}`}
          >
            {entry => (
              <View style={{ flexDirection: "row", alignItems: "center", gap: themeSpace.chip }}>
                <View style={{ width: themeSpace.sm, height: themeSpace.sm, borderRadius: radii.pill, backgroundColor: SERIES_COLORS()[entry().index % SERIES_COLORS().length] }} />
                <Text style={{ color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.3) }}>{entry().name}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
    </If>
  );
}

function GenFlashcard(props: { node: GenElement; ctx: GenContext }) {
  const flipped = signal(false);
  return (
    <View
      role="button"
      accessibilityLabel={`genui-flashcard-${props.node.key}`}
      onPress={() => flipped.set(!flipped())}
      style={{
        ...FLEX_BOUNDED,
        flexGrow: props.ctx.stretchCard ? 1 : undefined,
        minHeight: 120,
        padding: themeSpace.xl,
        gap: themeSpace.sm,
        borderRadius: radii.lg,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: flipped() ? palette().surfaceSubtle : palette().panelRaised,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
        cursor: "pointer",
        userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{ borderColor: palette().border }}
      activeStyle={tactileActiveStyle(0.985)}
      focusVisibleStyle={focusRingStyle()}
    >
      <If when={flipped()} else={<Children value={props.node.props.front} parentKey={`${props.node.key}/front`} ctx={props.ctx} />}>
        <Children value={props.node.props.back} parentKey={`${props.node.key}/back`} ctx={props.ctx} />
      </If>
      <If when={!flipped() && display(props.node.props.hint)}>
        <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.3) }}>{display(props.node.props.hint)}</Text>
      </If>
    </View>
  );
}

// --- SVG drawings ----------------------------------------------------------------------------

function applyTransform(cx: CanvasRenderingContext2DLike, transform: string): void {
  const pattern = /(translate|rotate|scale)\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(transform))) {
    const values = match[2].split(/[\s,]+/).filter(Boolean).map(Number);
    if (match[1] === "translate") cx.translate(values[0] ?? 0, values[1] ?? 0);
    else if (match[1] === "scale") cx.scale(values[0] ?? 1, values[1] ?? values[0] ?? 1);
    else {
      const angle = ((values[0] ?? 0) * Math.PI) / 180;
      if (values.length >= 3) {
        cx.translate(values[1], values[2]);
        cx.rotate(angle);
        cx.translate(-values[1], -values[2]);
      } else cx.rotate(angle);
    }
  }
}

type CanvasRenderingContext2DLike = Parameters<NonNullable<Parameters<typeof Canvas>[0]["draw"]>>[0];

function paint(cx: CanvasRenderingContext2DLike, shape: GenElement, fallbackColor: string): void {
  const p = shape.props;
  const fill = typeof p.fill === "string" && p.fill !== "none" ? colorOf(p.fill, fallbackColor) : null;
  const stroke = typeof p.stroke === "string" && p.stroke !== "none" ? colorOf(p.stroke, fallbackColor) : null;
  cx.save();
  if (typeof p.opacity === "number") cx.globalAlpha = Math.max(0, Math.min(1, p.opacity));
  cx.lineWidth = typeof p.strokeWidth === "number" ? p.strokeWidth : 1;
  const finish = (path: InstanceType<typeof Path2D>, defaultFill: boolean) => {
    if (fill || (defaultFill && !stroke)) {
      cx.fillStyle = fill ?? fallbackColor;
      cx.fill(path);
    }
    if (stroke) {
      cx.strokeStyle = stroke;
      cx.stroke(path);
    }
  };
  switch (shape.component) {
    case "G": {
      if (typeof p.transform === "string") applyTransform(cx, p.transform);
      for (const child of childrenOf(p.children, shape.key)) if (child.kind === "element") paint(cx, child, fallbackColor);
      break;
    }
    case "Circle": {
      const path = new Path2D();
      path.arc(toNumber(p.cx), toNumber(p.cy), Math.max(0, toNumber(p.r)), 0, Math.PI * 2);
      finish(path, true);
      break;
    }
    case "Ellipse": {
      const path = new Path2D();
      path.ellipse(toNumber(p.cx), toNumber(p.cy), Math.max(0, toNumber(p.rx)), Math.max(0, toNumber(p.ry)), 0, 0, Math.PI * 2);
      finish(path, true);
      break;
    }
    case "Rect": {
      const path = new Path2D();
      const rx = toNumber(p.rx);
      if (rx > 0) path.roundRect(toNumber(p.x), toNumber(p.y), toNumber(p.width), toNumber(p.height), rx);
      else path.rect(toNumber(p.x), toNumber(p.y), toNumber(p.width), toNumber(p.height));
      finish(path, true);
      break;
    }
    case "Line": {
      const path = new Path2D();
      path.moveTo(toNumber(p.x1), toNumber(p.y1));
      path.lineTo(toNumber(p.x2), toNumber(p.y2));
      cx.strokeStyle = stroke ?? fallbackColor;
      cx.stroke(path);
      break;
    }
    case "Path":
      finish(new Path2D(display(p.d)), true);
      break;
    case "Polyline":
    case "Polygon": {
      const points = display(p.points)
        .trim()
        .split(/\s+/)
        .map(pair => pair.split(",").map(Number));
      const path = new Path2D();
      points.forEach(([x, y], index) => (index === 0 ? path.moveTo(x, y) : path.lineTo(x, y)));
      if (shape.component === "Polygon") path.closePath();
      if (shape.component === "Polyline" && !fill) {
        cx.strokeStyle = stroke ?? fallbackColor;
        cx.stroke(path);
      } else finish(path, true);
      break;
    }
    case "SvgText": {
      cx.fillStyle = fill ?? fallbackColor;
      cx.font = canvasFont(toNumber(p.size) || 12, p.weight === "semibold" ? "600" : p.weight === "medium" ? "500" : "400");
      cx.textAlign = p.anchor === "middle" ? "center" : p.anchor === "end" ? "right" : "left";
      cx.fillText(display(p.text), Math.round(toNumber(p.x)), Math.round(toNumber(p.y)));
      break;
    }
  }
  cx.restore();
}

function GenSvg(props: { node: GenElement }) {
  const box = () => {
    const parts = display(props.node.props.viewBox).split(/[\s,]+/).map(Number);
    return parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0 ? parts : [0, 0, 100, 100];
  };
  const ratio = () => {
    const [, , w, h] = box();
    const rawW = dimension(props.node.props.width);
    const rawH = dimension(props.node.props.height);
    if (typeof rawW === "number" && typeof rawH === "number") return rawW / rawH;
    return w / h;
  };
  const width = (): number | `${number}%` => {
    const rawW = dimension(props.node.props.width);
    if (rawW !== undefined) return rawW;
    const rawH = dimension(props.node.props.height);
    if (typeof rawH === "number") return Math.round(rawH * ratio());
    return "100%";
  };
  return (
    <Canvas
      accessibilityLabel={`genui-svg-${props.node.key}`}
      style={{ width: width(), aspectRatio: ratio(), ...FLEX_BOUNDED }}
      draw={(cx, size) => {
        if (size.width <= 0 || size.height <= 0) return;
        const [x, y, w, h] = box();
        const scale = Math.min(size.width / w, size.height / h);
        cx.save();
        cx.scale(scale, scale);
        cx.translate(-x, -y);
        for (const child of childrenOf(props.node.props.children, props.node.key)) {
          if (child.kind === "element") paint(cx, child, palette().text);
        }
        cx.restore();
      }}
    />
  );
}
