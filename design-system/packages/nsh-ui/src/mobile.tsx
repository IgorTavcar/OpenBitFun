import type { GlyphArtwork } from "./appearance";
import { cleanup, effect, Picker, safeAreaInsets, Scroll, signal, View, windowSize, type JSX, type PickedFile, type PickFilesOptions,
  type PanResponder, type StyleProp, type ViewStyle } from "nsh";
import { Button as NativeButton, Collapsible, Dialog, RadioGroup, Sheet, Tab, Tabs } from "nsh/base";
import { focusPaint, Glyph, sizeToken, space, TextLabel, textRecipe, token, uiFontWeight } from "./appearance";
import { Button, Link, TabGroup } from "./controls";
import { Avatar, Card } from "./content";
import { Alert, type AlertTone } from "./feedback";
import { Checkbox, Input, NumberInput, Radio, SegmentedControl, Textarea } from "./forms";
import { StatusPill } from "./selection";
import { MOTION_DURATION, MOTION_LINEAR, motionReduced, desktopWheelLineHeight } from "./motion";
import { Spinner } from "./spinner";
import { Switch } from "./switch";

export function TouchButton(props: {
  label: string;
  onPress: () => void;
  appearance?: "plain" | "surface" | "secondary" | "floating" | "primary" | "danger";
  icon?: GlyphArtwork;
  iconOnly?: boolean;
  selected?: boolean;
  disabled?: boolean;
  loading?: boolean;
  size?: "sm" | "md" | "lg";
  block?: boolean;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  children?: JSX.Element;
  testID?: string;
  previewState?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const length = () => props.size === "lg" ? 50 : space(12);
  const plain = () => props.appearance === "plain";
  const primary = () => props.appearance === "primary";
  const danger = () => props.appearance === "danger";
  const border = () => props.selected ? "color.border.strong" : danger() ? "color.status.danger.border"
    : primary() ? "color.action.primary.background" : "color.border.subtle";
  const fill = () => {
    if (props.previewState === "hover" || props.previewState === "active") {
      return token(props.previewState === "hover" ? "color.action.neutral.surfaceHover" : "color.action.neutral.surfacePressed");
    }
    if (primary()) return token("color.action.primary.background");
    if (danger()) return token("color.status.danger.surface");
    if (props.selected) return token("color.action.neutral.surface");
    return plain() ? "transparent" : token("color.surface.panel");
  };
  return <Button label={props.label} disabled={props.disabled} loading={props.loading} onPress={props.onPress} selected={props.selected} testID={props.testID}
    variant={primary() ? "primary" : plain() ? "quiet" : "outline"} tone={danger() ? "danger" : "neutral"}
    leading={props.leading ?? (props.icon && !props.iconOnly ? <Glyph paths={props.icon} size={20} /> : undefined)}
    trailing={props.loading ? undefined : props.trailing}
    style={[{ minHeight: length(), width: props.iconOnly ? length() : props.block ? "100%" : undefined, alignSelf: props.block ? "stretch" : "flex-start", borderRadius: sizeToken("radius.pill"),
      backgroundColor: fill(), borderColor: plain() ? "transparent" : token(border()),
      paddingHorizontal: props.iconOnly ? 0 : space(props.size === "sm" ? 3 : props.size === "lg" ? 5 : 4), gap: space(2),
      boxShadow: props.disabled || plain() ? undefined : token(props.appearance === "floating" ? "shadow.base" : "shadow.xs"),
      outlineWidth: props.previewState === "focus-visible" ? 2 : 0, outlineOffset: 2,
      outlineColor: props.previewState === "focus-visible" ? token("color.focus.ring") : undefined }, props.style]}>
    <If when={!props.loading || !props.iconOnly}>
      <If when={props.iconOnly && props.icon} else={props.children ?? <TextLabel size={sizeToken(`type.label.${props.size ?? "md"}.fontSize`)} weight="500"
        tone={props.disabled ? "muted" : danger() ? "danger" : "default"}
        style={{ color: primary() ? token("color.action.primary.content") : undefined, flexShrink: 1, minWidth: 0 }}>{props.label}</TextLabel>}>
        <Glyph paths={props.icon!} size={22} tone={props.disabled ? "muted" : "default"}
          color={primary() ? token("color.action.primary.content") : undefined} />
      </If>
    </If>
  </Button>;
}

export function MobileSheet(props: {
  open: boolean;
  title: string;
  onClose: () => void;
  children?: JSX.Element;
  footer?: JSX.Element;
  maxWidth?: number;
  description?: string;
  dismissible?: boolean;
  safeAreaBottom?: number;
  testID?: string;
}) {
  const insets = safeAreaInsets();
  return <Sheet open={props.open} side="bottom" accessibilityLabel={props.title}
    closeOnEscape={props.dismissible !== false} closeOnBackdropPress={props.dismissible !== false} closeOnSwipe={props.dismissible !== false}
    onOpenChange={event => { if (!event.open && props.dismissible !== false) props.onClose(); }}
    popupStyle={{ alignItems: "center", backgroundColor: "transparent" }}
    backdropStyle={{ backgroundColor: token("color.overlay.scrim") }}>
    <View testID={props.testID} style={{ width: "100%", maxWidth: props.maxWidth ?? 520, minWidth: 0, maxHeight: Math.min(windowSize().height * 0.88, 760),
      overflow: "hidden", borderWidth: 1, borderColor: token("color.border.subtle"),
      borderTopLeftRadius: Number.parseFloat(token("radius.2xl")), borderTopRightRadius: Number.parseFloat(token("radius.2xl")),
      backgroundColor: token("color.surface.panel"), boxShadow: token("shadow.overlay"), gap: space(2), padding: space(3),
      paddingTop: space(2), paddingBottom: space(3) + (props.safeAreaBottom ?? insets().bottom) }}>
      <View style={{ width: 36, height: 4, alignSelf: "center", backgroundColor: token("color.border.strong"), borderRadius: 9999 }} />
      <TextLabel size={16} lineHeight={24} weight="600" heading={2} style={{ textAlign: "center", paddingTop: 4 }}>{props.title}</TextLabel>
      <If when={props.description}>{description => <TextLabel size={13} tone="secondary" style={{ textAlign: "center" }}>{description()}</TextLabel>}</If>
      <Scroll wheelLineHeight={desktopWheelLineHeight()} scrollbar={true} style={{ minHeight: 0, flexShrink: 1 }} contentStyle={{ gap: 8, alignItems: "stretch" }}>{props.children}</Scroll>
      <If when={props.footer != null}><View style={{ gap: 8 }}>{props.footer}</View></If>
    </View>
  </Sheet>;
}

type MobileStyle = StyleProp<ViewStyle>;
type SheetProps = Parameters<typeof MobileSheet>[0];
type TouchProps = Parameters<typeof TouchButton>[0];
type StatusTone = NonNullable<Parameters<typeof StatusPill>[0]["tone"]>;

export const MobileButton = TouchButton;

export function MobileIconButton(props: Omit<TouchProps, "icon" | "iconOnly"> & { icon: GlyphArtwork }) {
  return <TouchButton {...props} iconOnly />;
}

export function MobileFileButton(props: Omit<TouchProps, "onPress"> & {
  options?: PickFilesOptions; onFiles: (files: readonly PickedFile[]) => void; onError: (error: unknown) => void;
}) {
  const pending = signal(false);
  let mounted = true;
  cleanup(() => { mounted = false; });
  const pick = async () => {
    if (pending() || props.disabled) return;
    pending.set(true);
    try {
      const files = await Picker.pickFiles(props.options);
      if (mounted && files.length) props.onFiles(files);
    } catch (error) {
      if (mounted) props.onError(error);
    } finally {
      if (mounted) pending.set(false);
    }
  };
  return <TouchButton {...props} icon={props.icon ?? "upload"} loading={props.loading || pending()} onPress={() => void pick()} />;
}

export function MobileAvatar(props: Omit<Parameters<typeof Avatar>[0], "size" | "shape"> & {
  size?: number | "xs" | "sm" | "md" | "lg"; shape?: "circle" | "rounded"; status?: "online" | "away" | "busy" | "offline";
  statusLabel?: string;
}) {
  const length = () => typeof props.size === "number" ? props.size : { xs: 24, sm: 32, md: 40, lg: 48 }[props.size ?? "md"];
  const mark = { online: "color.status.success.content", away: "color.status.warning.content", busy: "color.status.danger.content", offline: "color.content.muted" };
  return <View accessibilityLabel={props.statusLabel} style={{ position: "relative", flexShrink: 0, alignSelf: "flex-start" }}>
    <Avatar {...props} size={length()} shape={props.shape === "rounded" ? "square" : "circle"} />
    <If when={props.status}>{status => <View accessibilityElementsHidden style={{ position: "absolute", right: 0, bottom: 0,
      width: 11, height: 11, borderRadius: sizeToken("radius.pill"), borderWidth: 2,
      borderColor: token("color.surface.panel"), backgroundColor: token(mark[status()]) }} />}</If>
  </View>;
}

export function MobileBadge(props: { label: string; tone?: StatusTone; leading?: JSX.Element; dot?: boolean; style?: MobileStyle }) {
  return <StatusPill label={props.label} tone={props.tone} style={[{ paddingHorizontal: space(2), minHeight: space(6) }, props.style]}
    leading={props.leading ?? (props.dot ? <View style={{ width: 6, height: 6, borderRadius: 3,
      backgroundColor: token(props.tone === "accent" ? "color.accent.default" :
        props.tone && props.tone !== "neutral" ? `color.status.${props.tone}.content` : "color.content.secondary") }} /> : undefined)} />;
}

export function MobileBanner(props: { title?: string; message?: string; tone?: AlertTone; icon?: JSX.Element; action?: JSX.Element;
  children?: JSX.Element; style?: MobileStyle }) {
  return <Alert title={props.title} message={props.message} tone={props.tone ?? "neutral"}
    icon={props.icon} actions={props.action} style={[{ padding: space(3), borderRadius: sizeToken("radius.md") }, props.style]}>{props.children}</Alert>;
}

export function MobileCard(props: Omit<Parameters<typeof Card>[0], "appearance" | "padding"> & {
  appearance?: "surface" | "soft" | "plain" | "elevated"; padding?: "none" | "sm" | "md" | "lg" | number;
}) {
  const padding = () => typeof props.padding === "number" ? props.padding : props.padding === "none" ? 0 : space({ sm: 2, md: 3, lg: 4 }[props.padding ?? "md"]);
  return <Card {...props} padding={padding()} appearance={props.appearance === "plain" ? "plain" : props.appearance === "soft" ? "subtle" : "raised"}
    radius={props.radius ?? sizeToken("radius.md")} style={[{ backgroundColor: props.appearance === "plain" ? "transparent"
      : token(props.appearance === "soft" ? "color.surface.subtle" : props.appearance === "elevated" ? "color.surface.raised" : "color.surface.panel"),
      boxShadow: props.appearance === "plain" ? undefined : token(props.appearance === "elevated" ? "shadow.base" : "shadow.xs") }, props.style]} />;
}

export function MobileListRow(props: { label: string; supportingText?: string; leading?: JSX.Element; trailing?: JSX.Element;
  appearance?: "plain" | "surface"; selected?: boolean; disabled?: boolean; tone?: "neutral" | "danger"; onPress: () => void;
  expanded?: boolean; style?: MobileStyle; testID?: string }) {
  const surface = () => props.appearance === "surface";
  return <NativeButton testID={props.testID} accessibilityLabel={props.label} disabled={props.disabled} selected={props.selected} expanded={props.expanded}
    onPress={props.onPress} focusVisibleStyle={focusPaint()} disabledStyle={{ opacity: 0.5 }}
    hoverStyle={{ backgroundColor: token("color.action.neutral.surfaceHover") }} activeStyle={{ backgroundColor: token("color.action.neutral.surfacePressed") }}
    style={[{ width: "100%", minWidth: 0, minHeight: surface() ? 64 : 52, paddingHorizontal: space(3), paddingVertical: space(2), gap: space(3),
      flexDirection: "row", alignItems: "center", justifyContent: "flex-start", borderWidth: 1, borderRadius: sizeToken("radius.md"),
      borderColor: props.selected ? token("color.border.strong") : surface() ? token("color.border.subtle") : "transparent",
      boxShadow: surface() ? token("shadow.xs") : undefined,
      backgroundColor: props.selected ? token("color.surface.tertiary") : surface() ? token("color.surface.panel") : "transparent",
    }, props.style]}>
    {props.leading}
    <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
      <TextLabel size={sizeToken("type.body.md.fontSize")} weight="500" tone={props.tone === "danger" ? "danger" : undefined}>{props.label}</TextLabel>
      <If when={props.supportingText}>{text => <TextLabel size={sizeToken("type.body.xs.fontSize")} tone="muted">{text()}</TextLabel>}</If>
    </View>
    {props.trailing}
  </NativeButton>;
}

export function MobileDisclosure(props: { title: string; open: boolean; disabled?: boolean; leading?: JSX.Element;
  metadata?: JSX.Element; children: JSX.Element; onToggle: () => void; style?: MobileStyle }) {
  return <Collapsible
    open={props.open}
    style={props.style}
    content={props.children}
  >
    <MobileListRow label={props.title} leading={props.leading} disabled={props.disabled} expanded={props.open} onPress={props.onToggle}
      trailing={<View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
        {props.metadata}<View style={{
          transform: [{ rotate: props.open ? "180deg" : "0deg" }],
          transitionProperty: motionReduced() ? "none" : "transform",
          transitionDuration: motionReduced() ? 0 : MOTION_DURATION.fast,
          transitionTimingFunction: MOTION_LINEAR,
        }}><Glyph paths="chevron-down" size={16} tone="muted" /></View>
      </View>} />
  </Collapsible>;
}

export function MobileCheckbox(props: Parameters<typeof Checkbox>[0]) {
  return <Checkbox {...props} size="lg" style={[{ minHeight: space(12), paddingHorizontal: space(3), alignSelf: "stretch" }, props.style]} />;
}

export function MobileRadioGroup<T extends string>(props: { label: string; value: T; options: readonly { value: T; label: string;
  description?: string; disabled?: boolean }[]; onChange: (value: T) => void; disabled?: boolean; style?: MobileStyle }) {
  return <RadioGroup axis="vertical" accessibilityLabel={props.label} style={[{ gap: space(1) }, props.style]}>
    <Each of={props.options} key={option => option.value}>{option => <Radio label={option().label} description={option().description}
      checked={props.value === option().value} disabled={props.disabled || option().disabled} size="lg" onCheckedChange={() => props.onChange(option().value)}
      style={{ width: "100%", minHeight: space(12), paddingHorizontal: space(3),
        backgroundColor: props.value === option().value ? token("color.selection.surface") : "transparent" }} />}</Each>
  </RadioGroup>;
}

export function MobileTextField(props: Parameters<typeof Input>[0] & { description?: string; error?: string; labelVisible?: boolean }) {
  return <View style={{ gap: space(1), minWidth: 0 }}>
    <If when={props.labelVisible !== false}><TextLabel weight="500" size={13}>{props.label}</TextLabel></If>
    <Input {...props} size="lg" invalid={props.invalid || Boolean(props.error)} />
    <If when={props.error ?? props.description}>{text => <TextLabel size={12} tone={props.error ? "danger" : "muted"}>{text()}</TextLabel>}</If>
  </View>;
}

export function MobileTextarea(props: Parameters<typeof Textarea>[0] & { description?: string; error?: string; labelVisible?: boolean }) {
  return <View style={{ gap: space(1), minWidth: 0 }}>
    <If when={props.labelVisible !== false}><TextLabel weight="500" size={13}>{props.label}</TextLabel></If>
    <Textarea {...props} size="lg" invalid={props.invalid || Boolean(props.error)} hint={props.error ?? props.description ?? props.hint} />
  </View>;
}

export function MobileSwitch(props: { label: string; description?: string; checked?: boolean; defaultChecked?: boolean;
  disabled?: boolean; onCheckedChange?: (checked: boolean) => void; testID?: string }) {
  const checked = signal(Boolean(props.defaultChecked));
  const value = () => props.checked ?? checked();
  return <View style={{ gap: space(1), minWidth: 0 }}>
    <Switch value={value()} label={props.label} disabled={props.disabled} accessibilityDescription={props.description} testID={props.testID}
      onChange={next => { if (props.checked === undefined) checked.set(next); props.onCheckedChange?.(next); }}
      metrics={{ trackWidth: 44, trackHeight: 26, thumbSize: 20, thumbInset: 3, thumbTravel: 18 }}
      radius={sizeToken("radius.pill")} gap={space(2)} disabledOpacity={0.5} trackColor={token(value() ? "color.action.primary.background" : "color.border.strong")}
      thumbColor={token(value() ? "color.action.primary.content" : "color.surface.raised")} focusVisibleStyle={focusPaint()}
      labelStyle={{ color: token("color.content.primary"), fontSize: sizeToken("type.label.md.fontSize") }} style={{ minHeight: space(12) }} />
    <If when={props.description}>{description => <TextLabel size={12} tone="muted">{description()}</TextLabel>}</If>
  </View>;
}

interface MobileOption { value: string; label: string; description?: string; leading?: JSX.Element; disabled?: boolean }

export function MobileActionSheet(props: SheetProps & { actions: readonly (Omit<MobileOption, "value"> & {
  id: string; tone?: "neutral" | "danger"; onPress: () => void; closeOnSelect?: boolean;
})[]; cancelLabel?: string }) {
  return <MobileSheet {...props} footer={props.footer ?? <If when={props.cancelLabel}>{label =>
    <MobileButton label={label()} onPress={props.onClose} appearance="plain" block />}</If>}>
    {props.children}
    <Each of={props.actions} key={action => action.id}>{action => <MobileListRow label={action().label} supportingText={action().description}
      leading={action().leading} disabled={action().disabled} tone={action().tone} onPress={() => {
        action().onPress();
        if (action().closeOnSelect !== false) props.onClose();
      }} />}</Each>
  </MobileSheet>;
}

export function MobileChoiceSheet(props: SheetProps & { options: readonly MobileOption[]; value?: string; onValueChange: (value: string) => void;
  cancelLabel?: string; emptyContent?: JSX.Element; closeOnSelect?: boolean }) {
  return <MobileSheet {...props} footer={props.footer ?? <If when={props.cancelLabel}>{label =>
    <MobileButton label={label()} onPress={props.onClose} appearance="plain" block />}</If>}>
    {props.children}
    <If when={props.options.length !== 0} else={props.emptyContent}>
      <Each of={props.options} key={option => option.value}>{option => <MobileListRow label={option().label}
        supportingText={option().description} leading={option().leading} selected={props.value === option().value} disabled={option().disabled}
        trailing={<If when={props.value === option().value}><Glyph paths="check-line" size={20} tone="accent" /></If>}
        onPress={() => {
          props.onValueChange(option().value);
          if (props.closeOnSelect !== false) props.onClose();
        }} />}</Each>
    </If>
  </MobileSheet>;
}

export function MobileConfirmSheet(props: SheetProps & { confirmLabel: string; cancelLabel: string; danger?: boolean; loading?: boolean;
  onConfirm: () => void | Promise<void>; onError?: (error: unknown) => void }) {
  const pending = signal(false);
  const error = signal<string>();
  let operation = 0;
  effect(() => { if (!props.open) { operation += 1; error.set(undefined); pending.set(false); } });
  cleanup(() => { operation += 1; });
  const busy = () => pending() || props.loading;
  const confirm = async () => {
    if (busy()) return;
    const active = ++operation;
    pending.set(true);
    error.set(undefined);
    try {
      await props.onConfirm();
      if (active === operation) props.onClose();
    } catch (failure) {
      if (active !== operation) return;
      props.onError?.(failure);
      error.set(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (active === operation) pending.set(false);
    }
  };
  return <MobileSheet {...props} dismissible={props.dismissible !== false && !busy()} footer={props.footer ?? <View style={{ gap: space(2) }}>
    <MobileButton label={props.confirmLabel} block loading={busy()} appearance={props.danger ? "danger" : "primary"} onPress={() => void confirm()} />
    <MobileButton label={props.cancelLabel} block disabled={busy()} appearance="plain" onPress={props.onClose} />
  </View>}>
    {props.children}<If when={error()}>{message => <Alert message={message()} tone="danger" />}</If>
  </MobileSheet>;
}

export function MobileSelect(props: { label?: string; description?: string; placeholder?: string; sheetTitle: string;
  options: readonly MobileOption[]; cancelLabel?: string; emptyContent?: JSX.Element; value?: string; defaultValue?: string;
  open?: boolean; defaultOpen?: boolean; onValueChange?: (value: string) => void; onOpenChange?: (open: boolean) => void;
  disabled?: boolean; invalid?: boolean; appearance?: "soft" | "surface"; testID?: string }) {
  const selection = signal(props.defaultValue);
  const visible = signal(Boolean(props.defaultOpen));
  const value = () => props.value ?? selection();
  const open = () => !props.disabled && (props.open ?? visible());
  const selected = () => props.options.find(option => option.value === value());
  const reportOpen = (next: boolean) => {
    if (props.disabled && next) return;
    if (props.open === undefined) visible.set(next);
    props.onOpenChange?.(next);
  };
  return <View style={{ gap: space(1) }}>
    <If when={props.label}>{label => <TextLabel size={13} weight="500">{label()}</TextLabel>}</If>
    <MobileListRow label={selected()?.label ?? props.placeholder ?? props.sheetTitle} leading={selected()?.leading} disabled={props.disabled}
      appearance={props.appearance === "surface" ? "surface" : "plain"} expanded={open()} testID={props.testID}
      trailing={<Glyph paths="chevron-down" tone={props.invalid ? "danger" : "secondary"} size={16} />}
      style={{ backgroundColor: props.appearance !== "surface" ? token("color.surface.subtle") : undefined,
        borderColor: props.invalid ? token("color.status.danger.border") : undefined }} onPress={() => reportOpen(true)} />
    <If when={props.description}>{text => <TextLabel size={12} tone={props.invalid ? "danger" : "muted"}>{text()}</TextLabel>}</If>
    <MobileChoiceSheet open={open()} title={props.sheetTitle} options={props.options} onClose={() => reportOpen(false)}
      value={value()} emptyContent={props.emptyContent} cancelLabel={props.cancelLabel} onValueChange={next => {
        if (props.value === undefined) selection.set(next);
        props.onValueChange?.(next);
      }} />
  </View>;
}

export function MobileStepper(props: Parameters<typeof NumberInput>[0]) {
  return <NumberInput {...props} variant="stepper" style={[{ minHeight: space(12) }, props.style]} />;
}

export function MobileSegmentedControl<T extends string>(props: Parameters<typeof SegmentedControl<T>>[0]) {
  return <SegmentedControl<T> {...props} style={[{ minHeight: space(12) - space(1), borderRadius: sizeToken("radius.pill"),
    backgroundColor: token("color.surface.tertiary") }, props.style]} />;
}

export interface MobileNavigationTab {
  id: string;
  testID?: string;
  accessibilityLabel?: string;
  label: string;
  selected: boolean;
  renderIcon: (color: string) => JSX.Element;
  badge?: number;
  onPress: () => void;
}

type MobileNavigationBarProps = {
  tabs: readonly MobileNavigationTab[];
  label: string;
  itemLabel?: (id: string) => string;
  height?: number;
  badgeUnderlay?: string;
  safeAreaBottom?: number;
  style?: MobileStyle;
};

function MobileNavigationBar(props: MobileNavigationBarProps) {
  const insets = safeAreaInsets();
  const bottom = () => props.safeAreaBottom ?? insets().bottom;
  return <Tabs orientation="horizontal" accessibilityLabel={props.label} style={[{
    flexShrink: 0, flexDirection: "row", minHeight: (props.height ?? space(12) + space(2)) + bottom(), paddingBottom: bottom(),
    borderTopWidth: 1, borderColor: token("color.border.subtle"), backgroundColor: token("color.surface.chrome"),
  }, props.style]}>
    <Each of={props.tabs} key={item => item.id}>{item => {
      const color = () => token(item().selected ? "color.accent.default" : "color.content.muted");
      const count = () => item().badge ?? 0;
      const iconSize = () => space(5);
      return <Tab selected={item().selected} testID={item().testID}
        accessibilityLabel={item().accessibilityLabel ?? props.itemLabel?.(item().id) ?? item().label}
        onPress={() => item().onPress()} focusVisibleStyle={focusPaint()} activeStyle={{ transform: [{ scale: 0.96 }] }}
        style={{ flex: 1, minWidth: 0, paddingHorizontal: space(1), alignItems: "center", justifyContent: "center",
          gap: space(1) / 2, cursor: "pointer", userSelect: "none", transitionProperty: "transform",
          transitionDuration: MOTION_DURATION.fast, transitionTimingFunction: "linear" }}>
        <View style={{ width: iconSize(), height: iconSize(), alignItems: "center", justifyContent: "center" }}>
          {item().renderIcon(color())}
          <If when={count() > 0}>
            <View accessibilityLabel={`tab-count-${count()}`} style={{ position: "absolute", left: space(3), top: -space(1),
              borderRadius: sizeToken("radius.pill"), backgroundColor: props.badgeUnderlay, pointerEvents: "none" }}>
              <View style={{ minHeight: 18, minWidth: 18, paddingHorizontal: space(1) + 2, borderRadius: sizeToken("radius.pill"),
                alignItems: "center", justifyContent: "center", backgroundColor: token("color.status.warning.surface") }}>
                <TextLabel tone="warning" style={[textRecipe("type.micro"), { numberOfLines: 1, fontVariant: ["tabular-nums"] }]}>
                  {count() > 99 ? "99+" : String(count())}
                </TextLabel>
              </View>
            </View>
          </If>
        </View>
        <TextLabel style={[textRecipe("type.micro"), { color: color(), fontWeight: uiFontWeight("500"), maxWidth: "100%",
          numberOfLines: 1, textOverflow: "ellipsis", userSelect: "none" }]}>{item().label}</TextLabel>
      </Tab>;
    }}</Each>
  </Tabs>;
}

export function MobileTabBar<T extends string>(props: (Parameters<typeof TabGroup<T>>[0] & { safeAreaBottom?: number }) | MobileNavigationBarProps) {
  if ("tabs" in props) return <MobileNavigationBar {...props} />;
  const insets = safeAreaInsets();
  return <View style={{ width: "100%", paddingHorizontal: space(2), paddingTop: space(1), paddingBottom: space(1) + (props.safeAreaBottom ?? insets().bottom),
    borderTopWidth: 1, borderTopColor: token("color.border.subtle"), backgroundColor: token("color.surface.panel") }}>
    <TabGroup<T> {...props} style={[{ flex: 1, minHeight: space(12), justifyContent: "space-evenly" }, props.style]} />
  </View>;
}

export function MobileLink(props: Parameters<typeof Link>[0] & { appearance?: "text" | "surface" }) {
  return <Link {...props} style={[{ minHeight: 44, justifyContent: "center", paddingHorizontal: props.appearance === "surface" ? space(3) : 0,
    borderRadius: sizeToken("radius.md"), backgroundColor: props.appearance === "surface" ? token("color.surface.panel") : "transparent" }, props.style]} />;
}

export function MobilePageHeader(props: { title: string; subtitle?: string; centered?: boolean; leading?: JSX.Element;
  actions?: JSX.Element; style?: MobileStyle; label?: string; layout?: "page" | "bar"; height?: number; leadingWidth?: number }) {
  if (props.layout === "bar") return <View accessibilityLabel={props.label} style={[{
    minHeight: props.height ?? space(12) + space(2), flexShrink: 0, paddingHorizontal: space(2), flexDirection: "row",
    alignItems: "center", gap: space(1), backgroundColor: token("color.surface.scene"), borderBottomWidth: 1,
    borderColor: token("color.border.subtle"),
  }, props.style]}>
    <View style={{ minWidth: props.leadingWidth ?? space(12), alignItems: "flex-start", flexShrink: 0 }}>{props.leading}</View>
    <TextLabel heading={1} style={[textRecipe("type.body.lg"), { flex: 1, flexShrink: 1, minWidth: 0, fontWeight: uiFontWeight("600"),
      textAlign: props.centered === false ? "left" : "center", numberOfLines: 1, textOverflow: "ellipsis" }]}>{props.title}</TextLabel>
    <View style={{ minWidth: space(12), flexDirection: "row", alignItems: "center", justifyContent: "flex-end", flexShrink: 0 }}>
      {props.actions}
    </View>
  </View>;
  return <View style={[{ display: "grid", width: "100%", minHeight: space(12), minWidth: 0, alignItems: "center", gap: space(2),
    gridTemplateColumns: props.centered ? "minmax(0, 1fr) auto minmax(0, 1fr)" : "auto minmax(0, 1fr) auto", paddingHorizontal: space(3),
  }, props.style]}>
    <View style={{ flexDirection: "row", minWidth: 0 }}>{props.leading}</View>
    <View style={{ minWidth: 0, alignItems: props.centered ? "center" : "stretch" }}>
      <TextLabel heading={1} size={sizeToken("type.heading.section.fontSize")} weight="600"
        style={{ numberOfLines: 1, textOverflow: "ellipsis" }}>{props.title}</TextLabel>
      <If when={props.subtitle}>{text => <TextLabel tone="muted" size={12}>{text()}</TextLabel>}</If>
    </View>
    <View style={{ flexDirection: "row", justifySelf: "end", alignItems: "center", gap: space(1) }}>{props.actions}</View>
  </View>;
}

export function SideDrawer(props: { label: string; panelLabel: string; dismissLabel: string; width: number; onClose: () => void;
  safeTop?: number; safeBottom?: number; style?: MobileStyle; backdropStyle?: MobileStyle; dialogAnimation?: "fade" | "none";
  overlay?: JSX.Element; children?: JSX.Element;
  interactive?: boolean; panHandlers?: ReturnType<typeof PanResponder.create>["panHandlers"] }) {
  const interactive = () => props.interactive !== false;
  return <Dialog open={true} animation={props.dialogAnimation ?? "fade"} autoFocus={false} accessibilityLabel={props.label} onCancel={props.onClose}
    style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, flexDirection: "row",
      pointerEvents: interactive() ? "box-none" : "none" }}>
    <View
      style={[{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, backgroundColor: token("color.overlay.scrim"),
        pointerEvents: "none" }, props.backdropStyle]} />
    <View {...props.panHandlers} role="dialog" accessibilityLabel={props.panelLabel} accessibilityElementsHidden={!interactive()} style={[{
      position: "relative", zIndex: 1,
      width: props.width, height: "100%", minHeight: 0, flexDirection: "column", paddingTop: props.safeTop,
      paddingBottom: props.safeBottom, backgroundColor: token("color.surface.chrome"), boxShadow: token("shadow.overlay"),
      pointerEvents: interactive() ? "auto" : "none",
    }, props.style]}>{props.children}</View>
    <View role="button" accessibilityLabel={props.dismissLabel} onPress={interactive() ? props.onClose : undefined}
      style={{ flex: 1, height: "100%", pointerEvents: interactive() ? "auto" : "none" }} />
    {props.overlay}
  </Dialog>;
}

export function MobileSection(props: { title?: string; description?: string; action?: JSX.Element; children?: JSX.Element; style?: MobileStyle }) {
  return <View role="group" accessibilityLabel={props.title} style={[{ minWidth: 0, gap: space(2) }, props.style]}>
    <If when={props.title || props.action}><View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(2) }}>
      <TextLabel heading={2} weight="600">{props.title}</TextLabel>{props.action}
    </View></If>
    <If when={props.description}>{text => <TextLabel size={13} tone="muted">{text()}</TextLabel>}</If>
    {props.children}
  </View>;
}

export function MobileStatus(props: { title?: string; description?: string; icon?: JSX.Element; action?: JSX.Element;
  tone?: StatusTone; loading?: boolean; style?: MobileStyle }) {
  return <View accessibilityLiveRegion={props.loading ? "polite" : undefined} style={[{ alignItems: "center", justifyContent: "center",
    gap: space(2), padding: space(4), minWidth: 0 }, props.style]}>
    <If when={props.loading} else={props.icon}><Spinner size="lg" /></If>
    <If when={props.title}>{title => <TextLabel weight="600" tone={props.tone === "neutral" ? undefined : props.tone}>{title()}</TextLabel>}</If>
    <If when={props.description}>{text => <TextLabel size={13} tone="muted" style={{ textAlign: "center" }}>{text()}</TextLabel>}</If>
    {props.action}
  </View>;
}

export function MobileTag(props: Parameters<typeof MobileBadge>[0] & { onRemove?: () => void; removeLabel?: string;
  appearance?: "soft" | "accent"; selected?: boolean; disabled?: boolean; size?: "sm" | "md"; onPress?: () => void; trailing?: JSX.Element }) {
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space(1), alignSelf: "flex-start" }}>
    <If when={props.onPress} else={<MobileBadge {...props} />}>
      <Button label={props.label} onPress={props.onPress!} selected={props.selected} disabled={props.disabled}
        variant={props.appearance === "accent" && props.selected ? "primary" : "fill"} size={props.size === "sm" ? "xs" : "sm"}
        leading={props.leading} trailing={props.trailing} style={props.style} />
    </If>
    <If when={props.onRemove}><MobileIconButton label={props.removeLabel ?? props.label} size="sm" appearance="plain"
      icon={["m7 7 10 10m0-10L7 17"]} onPress={() => props.onRemove?.()} /></If>
  </View>;
}

export function MobileToolbar(props: { children?: JSX.Element; leading?: JSX.Element; trailing?: JSX.Element; label?: string; style?: MobileStyle }) {
  return <View role="toolbar" accessibilityLabel={props.label} style={[{ width: "100%", minHeight: space(12),
    flexDirection: "row", alignItems: "center", paddingHorizontal: space(2), gap: space(2) }, props.style]}>
    {props.leading}<View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space(1) }}>{props.children}</View>{props.trailing}
  </View>;
}

export function MobileFloatingActions(props: { children: JSX.Element; placement?: "start" | "center" | "end"; label?: string;
  bottomInset?: number; style?: MobileStyle }) {
  const insets = safeAreaInsets();
  return <View role="group" accessibilityLabel={props.label} style={[{ position: "absolute", bottom: space(3) + (props.bottomInset ?? insets().bottom), left: space(3), right: space(3),
    pointerEvents: "box-none", flexDirection: "row", alignItems: "center", gap: space(2),
    justifyContent: props.placement === "start" ? "flex-start" : props.placement === "center" ? "center" : "flex-end" }, props.style]}>
    {props.children}
  </View>;
}

export function MobileScrim(props: { open: boolean; label: string; onDismiss: () => void; disabled?: boolean; style?: MobileStyle }) {
  return <If when={props.open}><NativeButton accessibilityLabel={props.label} onPress={props.onDismiss} disabled={props.disabled}
    style={[{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: token("color.overlay.scrim") }, props.style]} />
  </If>;
}

export function MobileComposer(props: { editor: JSX.Element; expanded?: boolean; leading?: JSX.Element; startActions?: JSX.Element;
  endActions?: JSX.Element; toolbar?: JSX.Element; attachmentStrip?: JSX.Element; invalid?: boolean; onPress?: () => void; style?: MobileStyle }) {
  return <View style={[{ width: "100%", minWidth: 0, display: "grid", alignItems: props.expanded ? "stretch" : "center",
    minHeight: props.expanded ? 120 : 56, gridTemplateColumns: "auto minmax(0, 1fr) auto", gridTemplateRows: props.expanded ? "1fr auto" : "auto",
    gap: space(1), paddingVertical: space(props.expanded ? 2 : 1), paddingHorizontal: space(2),
    backgroundColor: token("color.surface.panel"), boxShadow: token(props.expanded ? "shadow.lg" : "shadow.base"),
    borderRadius: sizeToken(props.expanded ? "radius.xl" : "radius.pill"), borderWidth: 1,
    borderColor: token(props.invalid ? "color.status.danger.border" : "color.border.subtle") }, props.style]}
    focusWithinStyle={{ borderColor: token("color.field.borderFocus") }}>
    <View style={{ gridColumn: 1, gridRow: props.expanded ? 2 : 1, alignItems: "center", flexDirection: "row", gap: space(1) }}>
      <If when={props.expanded} else={props.leading}>{props.startActions}</If>
    </View>
    <View onPress={props.onPress} style={{ gridColumn: props.expanded ? "1 / 4" : 2, gridRow: 1, minWidth: 0,
      minHeight: props.expanded ? 58 : 38, justifyContent: props.expanded ? "flex-start" : "center" }}>
      {props.attachmentStrip}{props.editor}
    </View>
    <View style={{ gridColumn: 3, gridRow: props.expanded ? 2 : 1, flexDirection: "row", alignItems: "center", gap: space(1) }}>
      {props.toolbar}{props.endActions}
    </View>
  </View>;
}

export function MobileMessage(props: { roleType: "system" | "user" | "assistant"; children: JSX.Element; actions?: JSX.Element; style?: MobileStyle }) {
  const user = () => props.roleType === "user";
  return <View style={[{ alignItems: user() ? "flex-end" : props.roleType === "system" ? "center" : "flex-start",
    gap: space(1), minWidth: 0 }, props.style]}>
    <View style={{ maxWidth: user() ? "85%" : "100%", minWidth: 0, borderRadius: sizeToken("radius.lg"),
      paddingVertical: user() ? space(2) : 0, paddingHorizontal: user() ? space(3) : 0,
      backgroundColor: user() ? token("color.surface.tertiary") : "transparent" }}>{props.children}</View>
    {props.actions}
  </View>;
}
