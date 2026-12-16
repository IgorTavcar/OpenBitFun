import { cleanup, effect, Overlay, safeArea, Scroll, signal, split, View, windowSize, type JSX, type OverlayProps, type ScrollProps,
  type StyleProp, type TextStyle, type ViewProps, type ViewStyle } from "nsh";
import { Dialog as NativeDialog, Popover, Sheet as NativeSheet, Toast as NativeToast, Tooltip as NativeTooltip } from "nsh/base";
import { Glyph, sizeToken, space, TextLabel, textRecipe, token, type GlyphArtwork } from "./appearance";
import { ScrollArea } from "./content";
import { Button, IconButton } from "./controls";
import { Spinner } from "./spinner";
import { overlayFrameStyle } from "./surfaces";
import { ToastSurface } from "./toastSurface";
import { desktopWheelLineHeight } from "./motion";

export { ToastSurface } from "./toastSurface";

export type AlertTone = "neutral" | "info" | "success" | "warning" | "danger" | "error";
type SurfaceStyle = StyleProp<ViewStyle>;
const symbols = {
  info: "info", success: "check-circle", warning: "warning", danger: "alert-circle",
} as const;
const severity = (tone?: AlertTone) => tone === "error" ? "danger" : tone ?? "info";

export function Alert(props: {
  title?: string; message?: string; tone?: AlertTone; icon?: JSX.Element; actions?: JSX.Element; children?: JSX.Element;
  glyph?: GlyphArtwork; accessibilityLabel?: string; assertive?: boolean;
  presentation?: "inline"; closeLabel?: string; onClose?: () => void; style?: SurfaceStyle; testID?: string;
}) {
  const tone = () => severity(props.tone);
  const symbol = () => props.glyph ?? (tone() === "neutral" ? undefined : symbols[tone() as keyof typeof symbols]);
  const contentColor = () => token(tone() === "neutral" ? "color.content.secondary" : `color.status.${tone()}.content`);
  const inline = () => props.presentation === "inline";
  return <View testID={props.testID} role={props.assertive || tone() === "danger" || tone() === "warning" ? "alert" : "region"}
    accessibilityLabel={props.accessibilityLabel ?? props.title} style={[{ flexDirection: "row", alignItems: props.title ? "flex-start" : "center", minWidth: 0 }, inline() ? undefined : {
      gap: space(3), paddingHorizontal: space(4), paddingVertical: space(3), borderWidth: 1, borderRadius: sizeToken("radius.base"),
      borderColor: token(tone() === "neutral" ? "color.border.subtle" : `color.status.${tone()}.border`),
      backgroundColor: token(tone() === "neutral" ? "color.surface.subtle" : `color.status.${tone()}.surface`),
    }, props.style]}>
    {props.icon ?? <If when={inline() ? undefined : symbol()}>{art => <Glyph size={sizeToken("control.icon.sizeMd")} paths={art()}
      color={token(tone() === "neutral" ? "color.content.secondary" : `color.status.${tone()}.emphasis`)} />}</If>}
    <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
      <If when={props.title}>{title => <TextLabel style={textRecipe("type.heading.card")}>{title()}</TextLabel>}</If>
      <If when={props.message}>{text => <TextLabel tone={props.title ? "secondary" : "default"}
        style={[textRecipe("type.body.sm"), inline() ? { color: contentColor(), lineHeight: 19 } : undefined]}>{text()}</TextLabel>}</If>
      {props.children}
    </View>
    {props.actions}
    <If when={props.onClose && props.closeLabel}>
      <IconButton label={props.closeLabel!} name="xmark" size={22} onPress={() => props.onClose?.()} />
    </If>
  </View>;
}

export function Empty(props: { title?: string; description?: string; icon?: JSX.Element; actions?: JSX.Element;
  imageSize?: "sm" | "md" | "lg"; presentation?: "scene"; accessibilityLabel?: string;
  titleStyle?: StyleProp<TextStyle>; descriptionStyle?: StyleProp<TextStyle>; style?: SurfaceStyle }) {
  const scene = () => props.presentation === "scene";
  return <View accessibilityLabel={props.accessibilityLabel} style={[{
    gap: scene() ? 0 : sizeToken("layout.empty.gap"), alignItems: "center", minWidth: 0,
    justifyContent: scene() ? "center" : undefined,
    paddingVertical: scene() ? space(8) : sizeToken("layout.empty.paddingBlock"),
    paddingHorizontal: scene() ? space(6) : sizeToken("layout.empty.paddingInline"),
  }, props.style]}>
    <If when={props.icon}>
      <View style={{ marginBottom: scene() ? space(3) : undefined,
        width: scene() ? undefined : sizeToken(`layout.empty.mediaSize${props.imageSize === "sm" ? "Sm" : props.imageSize === "lg" ? "Lg" : "Md"}`),
        alignItems: "center", justifyContent: "center" }}>{props.icon}</View>
    </If>
    <If when={props.title}>{title => <TextLabel heading={scene() ? undefined : 3} size={scene() ? 16 : undefined}
      weight="600" style={[{ textAlign: "center" }, props.titleStyle]}>{title()}</TextLabel>}</If>
    <If when={props.description}>{text => <TextLabel size={13} tone="secondary"
      style={[{ textAlign: "center", marginTop: scene() ? space(1) : undefined, maxWidth: scene() ? 360 : undefined },
        props.descriptionStyle]}>{text()}</TextLabel>}</If>
    {props.actions}
  </View>;
}

export function LoadingState(props: { label?: string; size?: number; children?: JSX.Element; style?: SurfaceStyle }) {
  return <View accessibilityLiveRegion="polite" accessibilityState={{ busy: true }}
    style={[{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space(2), minWidth: 0 }, props.style]}>
    <Spinner size={props.size ?? 16} label={props.label} />
    <If when={props.label}>{label => <TextLabel size={13} tone="secondary">{label()}</TextLabel>}</If>
    {props.children}
  </View>;
}

export { ThinkingIndicator } from "./thinkingIndicator";

const dialogWidths = {
  sm: "Small", md: "Medium", lg: "Large", xl: "Xlarge", xxl: "Xxlarge", wide: "Wide",
} as const;

type DialogProps = {
  open: boolean; title: string; description?: string; size?: keyof typeof dialogWidths; headerActions?: JSX.Element;
  footer?: JSX.Element; children?: JSX.Element; onOpenChange: (open: boolean) => void; dismissible?: boolean;
  alert?: boolean; scroll?: boolean; style?: SurfaceStyle; testID?: string;
};

export function Dialog(props: DialogProps) {
  const gutter = () => sizeToken("overlay.dialog.viewportGutter");
  const insets = () => safeArea();
  const maxWidth = () => Math.max(0, windowSize().width - gutter() * 2 - insets().left - insets().right);
  const maxHeight = () => Math.max(0, windowSize().height - gutter() * 2 - insets().top - insets().bottom);
  const width = () => Math.min(sizeToken(`overlay.dialog.maxInlineSize${dialogWidths[props.size ?? "md"]}`), maxWidth());
  return <NativeDialog open={props.open} role={props.alert ? "alertdialog" : "dialog"} accessibilityLabel={props.title}
    accessibilityDescription={props.description} testID={props.testID} animation="fade"
    closeOnEscape={props.dismissible !== false} closeOnBackdropPress={props.dismissible !== false}
    onOpenChange={event => props.onOpenChange(event.open)}
    backdropTestID={props.testID ? `${props.testID}-backdrop` : undefined}
    backdropStyle={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, backgroundColor: token("color.overlay.scrim") }}
    style={{
      position: "absolute", left: 0, top: 0, right: 0, bottom: 0,
      paddingTop: gutter() + insets().top,
      paddingBottom: gutter() + insets().bottom,
      paddingLeft: gutter() + insets().left,
      paddingRight: gutter() + insets().right,
      alignItems: "center", justifyContent: "center", pointerEvents: "box-none",
    }}>
    <View style={[overlayFrameStyle("dialog"), { width: Math.max(0, width()),
      maxHeight: maxHeight(), minHeight: 0, flexShrink: 1, overflow: "hidden", pointerEvents: "auto" }, props.style]}>
      <DialogHeader title={props.title} description={props.description} actions={props.headerActions} />
      <If when={props.children != null}><DialogBody scroll={props.scroll} contentStyle={{ paddingHorizontal: gutter() }}>
        {props.children}
      </DialogBody></If>
      <If when={props.footer != null}><DialogFooter>{props.footer}</DialogFooter></If>
    </View>
  </NativeDialog>;
}

export function DialogHeader(props: { title: string; description?: string; actions?: JSX.Element; leading?: JSX.Element;
  separator?: boolean; children?: JSX.Element; style?: SurfaceStyle }) {
  return <View style={[{ flexDirection: "row", alignItems: "flex-start", gap: sizeToken("overlay.dialog.headerGap"), flexShrink: 0,
    paddingHorizontal: sizeToken("overlay.dialog.headerPaddingInline"), paddingTop: sizeToken("overlay.dialog.headerPaddingBlockStart"),
    paddingBottom: sizeToken("overlay.dialog.headerPaddingBlockEnd"), borderBottomWidth: props.separator ? 1 : 0,
    borderColor: token("color.border.subtle") }, props.style]}>
    {props.children ?? <>
      <If when={props.leading != null}><DialogHeaderLeading>{props.leading}</DialogHeaderLeading></If>
      <DialogHeading>
        <DialogTitle>{props.title}</DialogTitle>
        <If when={props.description}>{text => <DialogDescription>{text()}</DialogDescription>}</If>
      </DialogHeading>
      <If when={props.actions != null}><DialogHeaderActions>{props.actions}</DialogHeaderActions></If>
    </>}
  </View>;
}

export function DialogHeading(props: { children?: JSX.Element; style?: SurfaceStyle }) {
  return <View style={[{ flex: 1, minWidth: 0, gap: sizeToken("overlay.dialog.descriptionGap") }, props.style]}>{props.children}</View>;
}

export function DialogTitle(props: { children?: JSX.Element; style?: StyleProp<TextStyle> }) {
  return <TextLabel heading={2} style={[textRecipe("type.heading.dialog"), props.style]}>{props.children}</TextLabel>;
}

export function DialogDescription(props: { children?: JSX.Element; style?: StyleProp<TextStyle> }) {
  return <TextLabel tone="secondary" style={[textRecipe("type.body.sm"), props.style]}>{props.children}</TextLabel>;
}

export function DialogHeaderLeading(props: { children?: JSX.Element; style?: SurfaceStyle }) {
  return <View style={[{ flexShrink: 0, alignItems: "center" }, props.style]}>{props.children}</View>;
}

export function DialogHeaderActions(props: { children?: JSX.Element; style?: SurfaceStyle }) {
  return <View style={[{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: space(1) }, props.style]}>{props.children}</View>;
}

export function DialogClose(props: Omit<Parameters<typeof IconButton>[0], "name">) {
  return <IconButton {...props} name="xmark" shape="circle" />;
}

export function DialogBody(props: { children?: JSX.Element; scroll?: boolean; style?: SurfaceStyle; contentStyle?: SurfaceStyle;
  scrollbar?: ScrollProps["scrollbar"] }) {
  const frame = { flexShrink: 1, minHeight: 0 };
  return <If when={props.scroll !== false} else={<View style={[frame, props.contentStyle, props.style]}>{props.children}</View>}>
    <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel scrollbar={props.scrollbar} style={[frame, props.style]} contentStyle={props.contentStyle}>{props.children}</Scroll>
  </If>;
}

export function DialogFooter(props: { children?: JSX.Element; separator?: boolean; style?: SurfaceStyle; onLayout?: ViewProps["onLayout"] }) {
  return <View onLayout={props.onLayout} style={[{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", flexShrink: 0,
    gap: sizeToken("overlay.dialog.footerGap"), paddingHorizontal: sizeToken("overlay.dialog.footerPaddingInline"),
    paddingTop: sizeToken("overlay.dialog.footerPaddingBlockStart"), paddingBottom: sizeToken("overlay.dialog.footerPaddingBlockEnd"),
    borderTopWidth: props.separator ? 1 : 0, borderColor: token("color.border.subtle") }, props.style]}>
    {props.children}
  </View>;
}

export function Portal(props: OverlayProps & { open?: boolean }) {
  const [local, surface] = split(props, ["open", "children"]);
  return <If when={local.open !== false}><Overlay {...surface}>{local.children}</Overlay></If>;
}

export function OverlayLayer(props: Parameters<typeof Portal>[0]) { return <Portal {...props} />; }

export function OverlayRegion(props: { label?: string; style?: SurfaceStyle; children?: JSX.Element; testID?: string }) {
  return <View role="region" accessibilityLabel={props.label} testID={props.testID}
    style={[{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "box-none" }, props.style]}>
    {props.children}
  </View>;
}

export function SelectionPopover(props: Parameters<typeof Popover>[0]) {
  return <Popover {...props} popupStyle={[overlayFrameStyle("menu"), { padding: space(2), gap: space(2),
    backgroundColor: token("color.surface.raised") }, props.popupStyle]} />;
}

export function ConfirmDialog(props: {
  open: boolean; title: string; message?: string; preview?: JSX.Element; type?: AlertTone;
  confirmText: string; cancelText?: string; secondaryText?: string; closeLabel?: string; pending?: boolean;
  showCancel?: boolean; confirmDanger?: boolean; secondaryActionPlacement?: "leading" | "trailing";
  onConfirm: () => void | boolean | Promise<void | boolean>; onSecondary?: () => void | boolean | Promise<void | boolean>;
  onActionError?: (error: unknown) => void; onOpenChange: (open: boolean) => void;
  testID?: string; cancelTestID?: string; confirmTestID?: string;
}) {
  const active = signal<"confirm" | "secondary" | null>(null);
  const error = signal("");
  let request = 0;
  cleanup(() => { request++; });
  effect(() => {
    if (!props.open) { request++; active.set(null); error.set(""); }
  });
  const busy = () => props.pending || active() !== null;
  const dismiss = () => { if (!busy()) props.onOpenChange(false); };
  const run = async (kind: "confirm" | "secondary") => {
    const action = kind === "confirm" ? props.onConfirm : props.onSecondary;
    if (!action || busy()) return;
    const current = ++request;
    active.set(kind);
    error.set("");
    try {
      const result = await action();
      if (request === current && result !== false) props.onOpenChange(false);
    } catch (reason) {
      if (request === current) {
        error.set(reason instanceof Error ? reason.message : String(reason));
        props.onActionError?.(reason);
      }
    } finally {
      if (request === current) active.set(null);
    }
  };
  const secondary = () => <If when={props.onSecondary && props.secondaryText}>
    <Button label={props.secondaryText!} variant="secondary" size="sm" disabled={busy()} loading={active() === "secondary"}
      onPress={() => void run("secondary")} />
  </If>;
  return <Dialog open={props.open} title={props.title} description={props.message} size="sm" alert testID={props.testID}
    dismissible={!busy()} onOpenChange={open => { if (!open) dismiss(); }}
    headerActions={props.closeLabel ? <IconButton label={props.closeLabel} name="xmark" onPress={dismiss} disabled={busy()} /> : undefined}
    footer={<>
      <If when={props.secondaryActionPlacement === "leading"}>{secondary()}</If>
      <If when={props.showCancel !== false && props.cancelText}>
        <Button label={props.cancelText!} variant="secondary" size="sm" testID={props.cancelTestID} onPress={dismiss} disabled={busy()} />
      </If>
      <If when={props.secondaryActionPlacement !== "leading"}>{secondary()}</If>
      <Button label={props.confirmText} variant="primary" size="sm" tone={props.confirmDanger || severity(props.type) === "danger" ? "danger" : "neutral"}
        testID={props.confirmTestID} disabled={busy()} loading={props.pending || active() === "confirm"} onPress={() => void run("confirm")} />
    </>}>
    {props.preview}
    <If when={error()}>{text => <Alert message={text()} tone="danger" />}</If>
  </Dialog>;
}

export function Sheet(props: { open: boolean; title: string; description?: string; placement?: "left" | "right" | "bottom";
  children?: JSX.Element; footer?: JSX.Element; onOpenChange: (open: boolean) => void; dismissible?: boolean; style?: SurfaceStyle; testID?: string }) {
  return <NativeSheet open={props.open} side={props.placement ?? "right"} accessibilityLabel={props.title} testID={props.testID}
    closeOnEscape={props.dismissible !== false} closeOnBackdropPress={props.dismissible !== false}
    popupStyle={[{ backgroundColor: token("color.surface.raised"), padding: space(4), borderRadius: sizeToken("overlay.dialog.surfaceRadius"),
      minHeight: 0, gap: space(3), borderWidth: 1, borderColor: token("color.border.subtle"),
    }, props.style]} backdropStyle={{ backgroundColor: token("color.overlay.scrim") }}
    onOpenChange={event => props.onOpenChange(event.open)} footer={props.footer}>
    <DialogHeader title={props.title} description={props.description} />
    <ScrollArea style={{ flexShrink: 1 }}>{props.children}</ScrollArea>
  </NativeSheet>;
}

export function Tooltip(props: {
  children: JSX.Element; content: JSX.Element; placement?: "top" | "bottom" | "left" | "right";
  delay?: number; disabled?: boolean; open?: boolean; onOpenChange?: (open: boolean) => void;
  interactive?: boolean; openOnClick?: boolean; style?: SurfaceStyle;
}) {
  const paint = () => ({ maxWidth: sizeToken("overlay.tooltip.maxInlineSize"), paddingVertical: sizeToken("overlay.tooltip.paddingBlock"),
    paddingHorizontal: sizeToken("overlay.tooltip.paddingInline"), borderRadius: sizeToken("overlay.tooltip.surfaceRadius"),
    backgroundColor: token("color.surface.raised"), borderWidth: 1, borderColor: token("color.border.subtle"), boxShadow: token("shadow.menu") });
  return <If when={!props.disabled && (props.interactive || props.openOnClick)} else={
    <View tooltip={props.disabled ? undefined : <NativeTooltip open={props.open} delay={props.delay} placement={props.placement}
      onOpenChange={event => props.onOpenChange?.(event.open)} style={[paint(), props.style]}>{props.content}</NativeTooltip>}>
      {props.children}
    </View>
  }>
    <Popover open={props.open} placement={props.placement} onOpenChange={event => props.onOpenChange?.(event.open)}
      trigger={props.children} popupStyle={[paint(), props.style]}>{props.content}</Popover>
  </If>;
}

export function Toast(props: { title: string; message?: string; tone?: AlertTone; action?: JSX.Element;
  closeLabel?: string; onDismiss: () => void; duration?: number; style?: SurfaceStyle; testID?: string }) {
  const closed = signal(false);
  const dismiss = () => { if (!closed()) { closed.set(true); props.onDismiss(); } };
  const hovered = signal(false);
  effect(() => {
    const ms = props.duration ?? 5000;
    if (ms <= 0 || hovered() || closed()) return;
    const timer = setTimeout(dismiss, ms);
    cleanup(() => clearTimeout(timer));
  });
  return <If when={!closed()}>
    <NativeToast testID={props.testID} accessibilityLabel={props.title} onDismissRequest={dismiss} transitionStatus="present"
      onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}
      style={props.style}>
      <ToastSurface title={props.title} message={props.message} tone={props.tone} actions={props.action}
        closeLabel={props.closeLabel} onDismiss={dismiss} announce={false} />
    </NativeToast>
  </If>;
}
