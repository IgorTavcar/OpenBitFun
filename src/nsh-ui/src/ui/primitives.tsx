import { SplitHandle as LibrarySplitHandle, type SplitHandleProps as LibrarySplitHandleProps } from "../../../../design-system/packages/nsh-ui/src/navigation";
// Reusable OpenBitFun controls and layout primitives. Read signals inside JSX
// prop expressions because NSH component bodies execute once.

import {
  Text,
  View,
  context,
  type JSX,
  type StyleProp,
  type ViewRef,
  type ViewStyle,
} from "nsh";
import type { InputProps } from "nsh/base";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { Button as LibraryButton, IconButton as LibraryIconButton } from "../../../../design-system/packages/nsh-ui/src/controls";
import { Alert, Empty } from "../../../../design-system/packages/nsh-ui/src/feedback";
import { Card as LibraryCard, CardHeader as LibraryCardHeader, SkeletonBlock as LibrarySkeletonBlock } from "../../../../design-system/packages/nsh-ui/src/content";
import { FieldRow, FormSection, FormSectionHeader, FieldControlRail, fieldInlineRowStyle, fieldRowInset,
  type FieldRowProps, type FormSectionProps } from "../../../../design-system/packages/nsh-ui/src/formLayout";
import { FieldInput as LibraryFieldInput } from "../../../../design-system/packages/nsh-ui/src/fieldSurface";
import { SegmentedControl } from "../../../../design-system/packages/nsh-ui/src/segmented";
import { KeyHint as LibraryKeyHint, StatusDot as LibraryStatusDot, StatusPill as LibraryStatusPill, type StatusDotVariant } from "../../../../design-system/packages/nsh-ui/src/selection";
import { Switch as SharedSwitch } from "../../../../design-system/packages/nsh-ui/src/switch";
import { TooltipBubble as LibraryTooltipBubble, dismissAllTooltips, type TooltipBubbleProps } from "../../../../design-system/packages/nsh-ui/src/tooltipBubble";
import { IconCircleButton as LibraryIconCircleButton, type IconCircleButtonProps as LibraryIconCircleButtonProps,
  type IconCircleVariant } from "../../../../design-system/packages/nsh-ui/src/iconCircleButton";
import { InlineConfirmBar as LibraryInlineConfirmBar, InlineDeleteConfirm as LibraryInlineDeleteConfirm,
  type InlineConfirmBarProps as LibraryInlineConfirmBarProps, type InlineDeleteConfirmProps as LibraryInlineDeleteConfirmProps,
} from "../../../../design-system/packages/nsh-ui/src/inlineConfirmation";
import { UnderlineTabs as LibraryUnderlineTabs, type UnderlineTabsProps as LibraryUnderlineTabsProps } from "../../../../design-system/packages/nsh-ui/src/underlineTabs";
import { designTokens } from "../generated/designTokens";
import { tr } from "../i18n";
import {
  SurfaceContext,
  compactLayout,
  componentAppearance,
  componentChromeAppearance,
  componentFilterAppearance,
  controlHeight,
  designControlColors,
  elevationShadow,
  fontMono,
  inputFontSans,
  layout,
  isLightAppearance,
  palette,
  radii,
  space,
  surfaceFocusColor,
  surfaceWorkingColor,
  textLineHeight,
  textSize,
  textStyle,
  textTracking,
  type ControlSize,
  type SurfacePlane,
  touchSlop,
  uiFontWeight,
} from "../theme";
import {
  TextField as SharedTextField, SearchInput as SharedSearchInput,
  type InputSize as SharedInputSize, type TextFieldProps as SharedTextFieldProps, type SearchInputProps as SharedSearchInputProps,
} from "../../../../design-system/packages/nsh-ui/src/nativeFields";
import { BotCharacter, Icon, type IconName } from "./icons";
import {
  MOTION_DURATION,
  MOTION_LINEAR,
  Spinner,
  isHeadlessMotionSync,
  motionReduced,
  paintTransition,
  pressTransition,
} from "./motion";

export { dismissAllTooltips, type TooltipBubbleProps };

export function TooltipBubble(props: TooltipBubbleProps) {
  return <LibraryTooltipBubble {...props} appearance={palette()} compact={compactLayout()} theme={componentAppearance()}
    monospace={fontMono()} textSize={textSize} textLineHeight={textLineHeight} />;
}

/**
 * Auto-wraps plain string tooltips in a styled `<TooltipBubble>`; passes JSX through.
 * When `redundantLabel` is supplied (e.g. `Button`'s visible label), a plain string
 * tooltip that merely repeats that label is suppressed to avoid noisy echo tooltips.
 */
export function resolveTooltip(
  tip?: string | JSX.Element,
  redundantLabel?: string,
): JSX.Element | undefined {
  if (!tip || compactLayout()) return undefined;
  if (typeof tip === "string") {
    const trimmed = tip.trim();
    if (!trimmed) return undefined;
    if (redundantLabel && trimmed === redundantLabel.trim()) return undefined;
    return <TooltipBubble text={trimmed} />;
  }
  return tip;
}

export function focusRingStyle(surface?: SurfacePlane): ViewStyle {
  return {
    outlineWidth: designTokens.metrics.focus.width,
    outlineColor: surfaceFocusColor(surface ?? SurfaceContext()),
    outlineOffset: designTokens.metrics.focus.offset,
  };
}

// --- Buttons (unmistakable CTA hierarchy, unified controlHeight, tactile 140ms GPU transitions) ---

export type ButtonVariant =
  | "primary"
  | "accent"
  | "secondary"
  | "outline"
  | "ghost"
  | "fill"
  | "glass"
  | "quiet"
  | "text"
  | "danger";
export type ButtonSize = ControlSize;
export type ControlSurface = "canvas" | "chrome";

function controlAppearance(surface?: ControlSurface) {
  if (surface === "chrome") return componentChromeAppearance();
  if (surface === "canvas") return componentAppearance();
  return UiTheme() ?? (SurfaceContext() === "chrome" ? componentChromeAppearance() : componentAppearance());
}

export function FieldInput(props: InputProps) {
  return <UiTheme.Provider value={controlAppearance()}>
    <LibraryFieldInput {...props} />
  </UiTheme.Provider>;
}

export interface ButtonProps {
  testID?: string;
  label: string;
  variant?: ButtonVariant;
  tone?: "neutral" | "danger";
  size?: ButtonSize;
  surface?: ControlSurface;
  pill?: boolean;
  /** Stretch horizontally to fill its parent container (default `false`: hugs content). */
  fullWidth?: boolean;
  leadingIcon?: IconName;
  trailingIcon?: IconName;
  loading?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  focusable?: boolean;
  tooltip?: string | JSX.Element;
  accessibilityLabel?: string;
  buttonRef?: (node: ViewRef | null) => void;
  style?: StyleProp<ViewStyle>;
  onPress: () => void;
}

// A toolbar may have already reserved a complete touch row. Extending that
// row again would make a neighbour respond to presses inside its bounds.
function buttonTargetHeight(style: StyleProp<ViewStyle>, fallback: number): number {
  if (!compactLayout() || !style || Array.isArray(style)) return fallback;
  const height = "height" in style && typeof style.height === "number" ? style.height : fallback;
  return "minHeight" in style && typeof style.minHeight === "number" ? Math.max(style.minHeight, height) : height;
}

export function Button(props: ButtonProps) {
  const size = () => props.size ?? "sm";
  const variant = () => props.variant === "danger" ? "fill" : props.variant ?? "secondary";
  return <UiTheme.Provider value={controlAppearance(props.surface)}>
    <LibraryButton label={props.label} testID={props.testID} variant={variant()}
      surfaceHeight={compactLayout() && size() !== "lg" ? size() === "md" ? layout.phoneFieldHeight : layout.phoneActionHeight : undefined}
      tone={props.variant === "danger" ? "danger" : props.tone} size={size()}
      pill={props.pill} fullWidth={props.fullWidth} loading={props.loading} disabled={props.disabled} focusable={props.focusable} expanded={props.expanded}
      leadingIcon={props.leadingIcon}
      trailingIcon={props.trailingIcon}
      tooltip={resolveTooltip(props.tooltip, props.label)} accessibilityLabel={props.accessibilityLabel}
      buttonRef={props.buttonRef}
      hitSlop={touchSlop(buttonTargetHeight(props.style, controlHeight[size()]), size() === "xs" ? 3 : undefined)}
      style={props.style} onPress={() => { dismissAllTooltips(); props.onPress(); }} />
  </UiTheme.Provider>;
}

export type IconButtonSize = ControlSize | "standard";
export type IconButtonTone = "default" | "neutral" | "danger";
export type IconButtonVariant = "annotation" | "fill" | "glass" | "outline" | "primary" | "quiet";

export interface IconButtonProps {
  icon: IconName;
  size?: IconButtonSize;
  surface?: ControlSurface;
  variant?: IconButtonVariant;
  shape?: "circle" | "square";
  tone?: IconButtonTone;
  /** A containing component can supply its own interaction size. */
  boxSize?: number;
  iconSize?: number;
  iconColor?: string;
  active?: boolean;
  loading?: boolean;
  disabled?: boolean;
  focusable?: boolean;
  tooltip?: string | JSX.Element;
  accessibilityLabel?: string;
  testID?: string;
  expanded?: boolean;
  buttonRef?: (node: ViewRef) => void;
  style?: StyleProp<ViewStyle>;
  onPress: () => void;
}

export function IconButton(props: IconButtonProps) {
  const size = () => props.size ?? "sm";
  const box = () => buttonTargetHeight(props.style, props.boxSize ?? designTokens.metrics.iconButton.size[size()]);
  return <UiTheme.Provider value={controlAppearance(props.surface)}>
    <LibraryIconButton label={props.accessibilityLabel ?? ""} name={props.icon}
      surfaceSize={compactLayout() && box() > layout.phoneActionHeight ? layout.phoneActionHeight : undefined}
      size={size()} boxSize={props.boxSize} iconSize={props.iconSize} iconColor={props.iconColor} shape={props.shape}
      variant={props.variant} tone={props.tone === "danger" ? "danger" : undefined} selected={props.active}
      loading={props.loading} disabled={props.disabled} focusable={props.focusable} expanded={props.expanded} testID={props.testID}
      buttonRef={node => { if (node) props.buttonRef?.(node); }}
      tooltip={resolveTooltip(props.tooltip)} hitSlop={touchSlop(box(), size() === "xs" ? 3 : undefined)}
      style={props.style} onPress={() => { dismissAllTooltips(); props.onPress(); }} />
  </UiTheme.Provider>;
}

// --- Config forms ---

/** A config page can measure its own viewport, independently of the shell. */
export const ConfigFormCompactContext = context<() => boolean>(compactLayout);
/** Join related read-only paragraphs into one selection inside settings. */
export const SettingsTextSelectionContext = context(false);
export const configInlineRowStyle = fieldInlineRowStyle;

export function configRowInset(compact: boolean): number {
  return fieldRowInset(compact, componentAppearance());
}

export interface ConfigSectionProps extends Omit<FormSectionProps, "description" | "compact" | "selectable"> {
  title: string;
  subtitle?: string;
}

export function ConfigSectionHeader(props: { title: string; description?: string; extra?: JSX.Element; inline?: boolean }) {
  return <UiTheme.Provider value={controlAppearance()}>
    <FormSectionHeader {...props} compact={ConfigFormCompactContext()()} selectable={SettingsTextSelectionContext()} />
  </UiTheme.Provider>;
}

export function ConfigSection(props: ConfigSectionProps) {
  return <UiTheme.Provider value={controlAppearance()}>
    <FormSection {...props} description={props.subtitle} compact={ConfigFormCompactContext()()} selectable={SettingsTextSelectionContext()}
      bodyStyle={[props.inline ? undefined : { backgroundColor: palette().surfaceSubtle }, props.bodyStyle]} />
  </UiTheme.Provider>;
}

export type ConfigRowControlAlign = NonNullable<FieldRowProps["controlAlign"]>;
export type ConfigRowProps = Omit<FieldRowProps, "compact" | "selectable">;

export function ConfigRow(props: ConfigRowProps) {
  return <UiTheme.Provider value={controlAppearance()}>
    <FieldRow {...props} compact={ConfigFormCompactContext()()} selectable={SettingsTextSelectionContext()} />
  </UiTheme.Provider>;
}

export interface InlineFieldSaveGroupProps {
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  placeholder?: string;
  /** Compact Save button label (defaults to `tr("common.save")`). */
  saveLabel?: string;
  /**
   * Explicit dirty state overriding the default `value.trim().length > 0`.
   * When dirty, the Save button illuminates with `saveVariant` (`"primary"` by default);
   * when pristine, it stays calm and subtly disabled.
   */
  dirty?: boolean;
  /** Allow pressing Save even when pristine/empty (default `false`). */
  allowEmptySave?: boolean;
  /** Unified height aligned to `controlHeight.sm` (28px, default) or `controlHeight.md` (32px). */
  size?: "sm" | "md";
  /** Highlight variant when dirty (default `"primary"`). */
  saveVariant?: "primary" | "accent";
  /**
   * Fixed outer width in px when standalone (default `280`). When placed inside
   * a `<ConfigRow controlWidth={...} controlAlign="stretch">` and omitted, fills
   * the row's rail width edge-to-edge.
   */
  width?: number;
  /** Uniform compact Save button minimum width in px (default `64`) so stacked rows align cleanly. */
  buttonWidth?: number;
  monospace?: boolean;
  masked?: boolean;
  error?: string;
  readonly?: boolean;
  disabled?: boolean;
  loading?: boolean;
  surface?: ControlSurface;
  inputAccessibilityLabel?: string;
  saveAccessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * Laser-aligned `[InputBox (flex: 1)] [compact fixed-width Save button]` control
 * group for settings rows and inline forms. Locks stacked rows onto one crisp
 * right-hand vertical rail, highlights unmistakably when dirty, and saves on Enter.
 */
export function InlineFieldSaveGroup(props: InlineFieldSaveGroupProps) {
  const isDirty = () =>
    props.dirty !== undefined ? props.dirty : props.value.trim().length > 0;
  const canSave = () =>
    !props.disabled &&
    !props.readonly &&
    !props.loading &&
    (Boolean(props.allowEmptySave) || isDirty());

  return (
    <View
      style={[
        {
          flexDirection: "row",
          alignItems: props.error ? "flex-start" : "center",
          gap: 8,
          minWidth: 0,
          flex: FieldControlRail() && props.width === undefined ? 1 : undefined,
          flexShrink: FieldControlRail() && props.width === undefined ? 1 : 0,
          width:
            props.width !== undefined
              ? props.width
              : FieldControlRail()
                ? "100%"
                : 280,
          maxWidth: "100%",
        },
        props.style,
      ]}
    >
      <TextField
        size={props.size ?? "sm"}
        value={props.value}
        placeholder={props.placeholder}
        monospace={props.monospace}
        masked={props.masked}
        error={props.error}
        readonly={props.readonly}
        disabled={props.disabled}
        surface={props.surface}
        accessibilityLabel={props.inputAccessibilityLabel}
        style={{ flex: 1, minWidth: 0 }}
        onChange={props.onChange}
        onSubmit={() => {
          if (canSave()) props.onSave();
        }}
      />
      <Button
        label={props.saveLabel ?? tr("common.save")}
        variant={isDirty() && !props.disabled && !props.readonly ? (props.saveVariant ?? "primary") : "secondary"}
        size={props.size ?? "sm"}
        surface={props.surface}
        loading={props.loading}
        disabled={!canSave()}
        accessibilityLabel={props.saveAccessibilityLabel}
        style={{ minWidth: props.buttonWidth ?? 64 }}
        onPress={() => {
          if (canSave()) props.onSave();
        }}
      />
    </View>
  );
}

export interface KbdHintProps {
  keys: string;
  surface?: ControlSurface;
}

export function KbdHint(props: KbdHintProps) {
  const chrome = () => props.surface === "chrome";
  return <UiTheme.Provider value={controlAppearance(props.surface)}>
    <LibraryKeyHint label={props.keys} outlined
      style={{ borderColor: chrome() ? palette().chromeBorder : palette().border,
        backgroundColor: chrome() ? palette().chromeBg : palette().surfaceTertiary }}
      labelStyle={{ color: chrome() ? palette().chromeTextMuted : palette().textMuted }} />
  </UiTheme.Provider>;
}

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";
export type BadgeSize = "xs" | "sm";

export interface BadgeProps {
  label: string;
  tone?: BadgeTone;
  size?: BadgeSize;
  surface?: ControlSurface;
  pill?: boolean;
  /** Force a hairline border even on neutral metadata tags (default: borderless for neutral). */
  bordered?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

export function Badge(props: BadgeProps) {
  const surface = () => props.surface ?? SurfaceContext();
  return <UiTheme.Provider value={controlAppearance(props.surface)}>
    <LibraryStatusPill label={props.label} tone={props.tone} compact={props.size === "xs"} appearance="badge" surface={surface()}
      shape={props.pill ? "pill" : "rounded"} bordered={props.bordered} accessibilityLabel={props.accessibilityLabel}
      labelStyle={{ fontVariant: ["tabular-nums"] }} style={props.style} />
  </UiTheme.Provider>;
}

interface SplitHandleProps extends Omit<LibrarySplitHandleProps, "seamColor" | "hoverColor" | "activeColor"> {
  surface?: ControlSurface;
}

export { splitDragging } from "../../../../design-system/packages/nsh-ui/src/navigation";

export function SplitHandle(props: SplitHandleProps) {
  const chrome = () => props.surface === "chrome";
  return <UiTheme.Provider value={controlAppearance(props.surface)}>
    <LibrarySplitHandle {...props} seamColor={chrome() ? palette().chromeBorder : palette().borderSubtle}
      hoverColor={chrome() ? palette().chromeBorder : palette().borderStrong}
      activeColor={chrome() ? palette().chromeAccent : palette().accent} />
  </UiTheme.Provider>;
}

// --- Compatibility exports refined for OpenBitFun Tauri aesthetics ---

export type ActionButtonVariant = "primary" | "accent" | "secondary" | "ghost" | "danger";
export type ActionButtonSize = ControlSize;

export interface ActionButtonProps {
  label: string;
  variant?: ActionButtonVariant;
  size?: ActionButtonSize;
  surface?: ControlSurface;
  fullWidth?: boolean;
  leadingIcon?: IconName;
  trailingIcon?: IconName;
  loading?: boolean;
  disabled?: boolean;
  tooltip?: string | JSX.Element;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  onPress: () => void;
}

export function ActionButton(props: ActionButtonProps) {
  return (
    <Button
      label={props.label}
      variant={props.variant ?? "secondary"}
      size={props.size}
      surface={props.surface}
      fullWidth={props.fullWidth}
      leadingIcon={props.leadingIcon}
      trailingIcon={props.trailingIcon}
      loading={props.loading}
      disabled={props.disabled}
      tooltip={props.tooltip}
      accessibilityLabel={props.accessibilityLabel}
      style={props.style}
      onPress={props.onPress}
    />
  );
}

export interface SegmentedTabOption<T extends string> {
  value: T;
  testID?: string;
  label: string;
  badge?: string | number;
  icon?: IconName;
  accessibilityLabel?: string;
  /** The selected option's text says what it means (Allow / Ask / Deny); plain text otherwise. */
  tone?: "accent" | "warning" | "danger";
}

export interface SegmentedTabsProps<T extends string> {
  options: ReadonlyArray<SegmentedTabOption<T>>;
  value: T;
  /** 24 (`xs`, inline toolbars), 28 (`sm`) or 32 (`md`, default) high. */
  size?: "xs" | "sm" | "md";
  /** Options share the row's width equally (a mode switch filling its column). */
  fill?: boolean;
  /** When inside a horizontal `<Scroll>`, keep each tab at its intrinsic width instead of truncating. */
  scrollable?: boolean;
  wrap?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  interaction?: "tabs" | "buttons";
  style?: StyleProp<ViewStyle>;
  onChange: (value: T) => void;
}

export function SegmentedTabs<T extends string>(props: SegmentedTabsProps<T>) {
  return <UiTheme.Provider value={controlAppearance()}>
    <SegmentedControl<T> label={props.accessibilityLabel} size={props.size ?? "md"} value={props.value} variant="segmented"
      options={props.options.map(option => ({ ...option,
        ariaLabel: option.accessibilityLabel }))} onValueChange={props.onChange}
      disabled={props.disabled} interaction={props.interaction} fill={props.fill} scrollable={props.scrollable} wrap={props.wrap}
      minHeight={props.wrap && compactLayout() ? layout.touchTarget : undefined}
      hitArea={height => touchSlop(height)} style={props.style} />
  </UiTheme.Provider>;
}

export type UnderlineTabsProps<T extends string> = Omit<LibraryUnderlineTabsProps<T>,
  "hitSlop" | "compact" | "instantMotion" | "focusVisibleStyle" | "colors" | "lineHeight">;

export function UnderlineTabs<T extends string>(props: UnderlineTabsProps<T>) {
  return <UiTheme.Provider value={controlAppearance()}>
    <LibraryUnderlineTabs<T> {...props} colors={palette()}
      hitSlop={compactLayout() && props.scrollable && props.size === "sm" ? undefined : touchSlop(controlHeight.sm)}
      compact={compactLayout()} instantMotion={isHeadlessMotionSync()}
      focusVisibleStyle={focusRingStyle()} lineHeight={textLineHeight} />
  </UiTheme.Provider>;
}

export interface ToggleSwitchProps {
  value?: boolean;
  checked?: boolean;
  label?: string;
  accessibilityLabel?: string;
  accessibilityDescription?: string;
  testID?: string;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}

export function ToggleSwitch(props: ToggleSwitchProps) {
  const metrics = designTokens.metrics.switch;
  const isChecked = () => Boolean(props.value ?? props.checked);
  const disabledOpacity = () => designControlColors()?.disabledOpacity ?? 0.48;
  const trackColor = () => {
    const colors = designControlColors();
    return isChecked() ? colors?.switchTrackChecked ?? palette().switchOn
      : colors?.switchTrack ?? palette().toggleTrackOff;
  };
  const thumbColor = () => designControlColors()?.switchThumb
    ?? (isChecked() ? isLightAppearance() ? palette().panelRaised : palette().text : palette().toggleThumbOff);
  return (
    <SharedSwitch
      value={isChecked()}
      label={props.label}
      testID={props.testID}
      disabled={props.disabled}
      hitSlop={touchSlop(metrics.trackHeight, props.label ? undefined : 4)}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityDescription={props.accessibilityDescription}
      onChange={props.onChange}
      metrics={metrics}
      radius={radii.pill}
      gap={space.sm}
      trackColor={trackColor()}
      thumbColor={thumbColor()}
      style={pressTransition(MOTION_DURATION.fast)}
      trackStyle={paintTransition(MOTION_DURATION.fast)}
      thumbStyle={{
        transitionProperty: motionReduced() ? "none" : "transform",
        transitionDuration: motionReduced() ? 0 : MOTION_DURATION.base,
        transitionTimingFunction: MOTION_LINEAR,
      }}
      labelStyle={textStyle("label")}
      focusVisibleStyle={focusRingStyle()}
      disabledOpacity={disabledOpacity()}
    />
  );
}

export interface SectionCardProps {
  title?: string;
  subtitle?: string;
  right?: JSX.Element;
  trailing?: JSX.Element;
  children?: JSX.Element;
  style?: StyleProp<ViewStyle>;
}

export function SectionCard(props: SectionCardProps) {
  return <UiTheme.Provider value={controlAppearance("canvas")}>
    <LibraryCard border="default" radius={radii.lg} padding={16} gap={14}
      style={[{ boxShadow: elevationShadow(0) }, props.style]}>
      <If when={Boolean(props.title || props.subtitle || props.right || props.trailing)}>
        <LibraryCardHeader contentAlign="center" contentGap={3} style={{ gap: 10 }}
          action={(props.right || props.trailing) ? <View style={{ flexShrink: 0 }}>{props.right ?? props.trailing}</View> : undefined}>
          <If when={props.title ?? ""}>{title => <Text style={{ color: palette().text,
            fontSize: textSize(14), fontWeight: uiFontWeight("600"), letterSpacing: textTracking(14),
            fontVariant: ["tabular-nums"], lineHeight: textLineHeight(14, 1.3) }}>{title()}</Text>}</If>
          <If when={props.subtitle ?? ""}>{subtitle => <Text style={{ color: palette().textMuted,
            fontSize: textSize(12), lineHeight: textLineHeight(12, 1.44) }}>{subtitle()}</Text>}</If>
        </LibraryCardHeader>
      </If>
      {props.children}
    </LibraryCard>
  </UiTheme.Provider>;
}

export type StatusDotKind = "accent" | "warning" | "danger" | "success" | "muted";

/** `solid` fills the dot; `ring` is a 1.5 outline (idle, stopped); `half` is the ring with its left half filled (needs you). */
export type { StatusDotVariant };

export interface StatusDotProps {
  kind?: StatusDotKind;
  size?: number;
  /** The working pulse: the dot itself breathes (`pulse`, 1600 ms). */
  pulse?: boolean;
  variant?: StatusDotVariant;
  surface?: ControlSurface;
  accessibilityLabel?: string;
  testID?: string;
}

function dotColor(kind: StatusDotKind, surface: ControlSurface = "canvas"): string {
  if (kind === "success") return palette().success;
  if (kind === "warning") return palette().warning;
  if (kind === "danger") return palette().danger;
  if (kind === "muted") {
    return surface === "chrome" ? palette().chromeTextMuted : palette().textMuted;
  }
  return surfaceWorkingColor(surface);
}

export function StatusDot(props: StatusDotProps) {
  return <UiTheme.Provider value={controlAppearance(props.surface)}>
    <LibraryStatusDot testID={props.testID} accessibilityLabel={props.accessibilityLabel} size={props.size}
      variant={props.variant} pulse={props.pulse}
      color={dotColor(props.kind ?? "accent", props.surface ?? SurfaceContext())} />
  </UiTheme.Provider>;
}

export type StatusPillKind = "neutral" | "accent" | "success" | "warning" | "danger";

export interface StatusPillProps {
  label: string;
  kind?: StatusPillKind;
  size?: BadgeSize;
  pulse?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function StatusPill(props: StatusPillProps) {
  return <UiTheme.Provider value={controlAppearance()}>
    <LibraryStatusPill label={props.label} tone={props.kind} compact={props.size === "xs"} style={props.style}
      labelStyle={{ fontVariant: ["tabular-nums"] }} leading={<StatusDot size={props.size === "xs" ? 5 : 5.5}
        kind={props.kind === "neutral" ? "muted" : (props.kind ?? "muted")} pulse={props.pulse} />} />
  </UiTheme.Provider>;
}

export type AvatarStatus = "online" | "busy" | "running" | "idle" | "offline" | "error";

export interface AgentAvatarProps {
  label: string;
  emoji?: string;
  size?: number;
  status?: AvatarStatus | (string & {});
  ringColor?: string;
}

export function AgentAvatar(props: AgentAvatarProps) {
  return (
    <BotCharacter
      seed={props.label}
      size={props.size ?? 34}
      status={props.status}
      ringColor={props.ringColor}
    />
  );
}

export type { IconCircleVariant };

export type IconCircleButtonProps = Omit<LibraryIconCircleButtonProps, "icon" | "palette" | "hitSlop" | "focusVisibleStyle"> & { icon: IconName };

export function IconCircleButton(props: IconCircleButtonProps) {
  return <UiTheme.Provider value={controlAppearance()}>
    <LibraryIconCircleButton {...props} palette={palette()} tooltip={resolveTooltip(props.tooltip)}
      hitSlop={touchSlop(props.size ?? 30, (props.size ?? 30) < 26 ? 4 : undefined)} focusVisibleStyle={focusRingStyle()} />
  </UiTheme.Provider>;
}

export interface EmptyStateCardProps {
  title: string;
  subtitle?: string;
  icon?: IconName;
  actionLabel?: string;
  onAction?: () => void;
  /** A ready-made action in place of `actionLabel` (`StudioEmpty`'s). */
  action?: JSX.Element;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

export function EmptyStateCard(props: EmptyStateCardProps) {
  return <UiTheme.Provider value={controlAppearance("canvas")}>
    <Empty presentation="scene" accessibilityLabel={props.accessibilityLabel} title={props.title}
      description={props.subtitle} style={props.style}
      titleStyle={{ ...textStyle("body"), fontWeight: uiFontWeight("500"), color: palette().text }}
      descriptionStyle={textStyle("caption", { color: palette().textSecondary })}
      icon={props.icon ? <Icon name={props.icon} size={space.xxl} color={palette().textMuted} /> : undefined}
      actions={<>
        <If when={props.actionLabel && props.onAction ? props.actionLabel : ""}>
          {label => <View style={{ marginTop: space.lg }}><Button label={label()} variant="secondary" size="sm"
            onPress={() => props.onAction?.()} /></View>}
        </If>
        <If when={Boolean(props.action)}><View style={{ marginTop: space.lg }}>{props.action}</View></If>
      </>} />
  </UiTheme.Provider>;
}

type ConfirmationLabels = { confirmLabel?: string; cancelLabel?: string };

export type InlineConfirmBarProps = Omit<LibraryInlineConfirmBarProps,
  "confirmLabel" | "cancelLabel" | "appearance" | "compact"> & ConfirmationLabels;

export function InlineConfirmBar(props: InlineConfirmBarProps) {
  return <UiTheme.Provider value={controlAppearance()}>
    <LibraryInlineConfirmBar {...props} appearance={palette()} compact={compactLayout()}
      confirmLabel={props.confirmLabel ?? tr("common.confirm")} cancelLabel={props.cancelLabel ?? tr("common.cancel")} />
  </UiTheme.Provider>;
}

export type InlineDeleteConfirmProps = Omit<LibraryInlineDeleteConfirmProps,
  "confirmLabel" | "cancelLabel" | "appearance" | "compact" | "icon" | "tooltip"> & ConfirmationLabels & {
    icon?: IconName;
    tooltip?: string;
  };

export function InlineDeleteConfirm(props: InlineDeleteConfirmProps) {
  return <UiTheme.Provider value={controlAppearance()}>
    <LibraryInlineDeleteConfirm {...props} appearance={palette()} compact={compactLayout()}
      tooltip={resolveTooltip(props.tooltip)} confirmLabel={props.confirmLabel ?? tr("common.confirm")}
      cancelLabel={props.cancelLabel ?? tr("common.cancel")} />
  </UiTheme.Provider>;
}

// --- Canonical Input & Search Primitives (`TextField`, `InputBox`, `SearchField`) ---

export type InputSize = SharedInputSize;
export type TextFieldProps = Omit<SharedTextFieldProps, "compact" | "inputFont" | "clearLabel"> & {
  surface?: ControlSurface | "filter";
  clearLabel?: string;
};

export function TextField(props: TextFieldProps) {
  return <UiTheme.Provider value={props.surface === "filter" ? componentFilterAppearance() : controlAppearance(props.surface)}>
    <SharedTextField {...props} compact={compactLayout()} inputFont={inputFontSans()}
      surfaceHeight={props.surface === "filter" && compactLayout() ? layout.phoneFieldHeight : undefined}
      clearLabel={props.clearLabel ?? tr("common.clear")} />
  </UiTheme.Provider>;
}

export type InputBoxProps = TextFieldProps;
export { TextField as InputBox };

export type SearchFieldProps = Omit<SharedSearchInputProps, "compact" | "inputFont" | "searchLabel" | "searchPlaceholder" | "clearLabel"> & {
  surface?: ControlSurface | "filter";
  clearLabel?: string;
};

export function SearchField(props: SearchFieldProps) {
  return <UiTheme.Provider value={props.surface === "filter" ? componentFilterAppearance() : controlAppearance(props.surface)}>
    <SharedSearchInput {...props} compact={compactLayout()} inputFont={inputFontSans()}
      surfaceHeight={props.surface === "filter" && compactLayout() ? layout.phoneFieldHeight : undefined}
      searchLabel={tr("common.search")} searchPlaceholder={tr("common.search") + "…"}
      clearLabel={props.clearLabel ?? tr("common.clearSearch")} />
  </UiTheme.Provider>;
}

export { SearchField as SearchInput };

export type InlineBannerTone = "info" | "success" | "warning" | "danger" | "neutral";

export interface InlineBannerProps {
  tone?: InlineBannerTone;
  title?: string;
  message: string;
  icon?: IconName;
  /** Optional custom trailing CTA slot aligned cleanly to the right (e.g. Sign In button). */
  action?: JSX.Element;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

/** Context that belongs to a document or form. */
export function InlineBanner(props: InlineBannerProps) {
  return <UiTheme.Provider value={controlAppearance()}>
    <Alert assertive title={props.title} message={props.message} tone={props.tone}
      accessibilityLabel={props.accessibilityLabel} glyph={props.icon} style={props.style}
      closeLabel={props.onDismiss ? tr("common.dismissNotice") : undefined} onClose={props.onDismiss}
      actions={<If when={Boolean(props.action || props.actionLabel && props.onAction)}>
        <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.sm }}>
          {props.action}
          <If when={props.actionLabel && props.onAction ? props.actionLabel : ""}>{label => (
            <Button label={label()} variant="secondary" size="xs" onPress={() => props.onAction?.()} />
          )}</If>
        </View>
      </If>} />
  </UiTheme.Provider>;
}

export interface SkeletonBlockProps {
  width?: ViewStyle["width"];
  height?: number;
  borderRadius?: number;
  style?: StyleProp<ViewStyle>;
}

/** Static calm loading placeholder (visual spec §2.6: no infinite shimmer/pulse). */
export function SkeletonBlock(props: SkeletonBlockProps) {
  return <LibrarySkeletonBlock {...props} height={props.height ?? 14} color={palette().skeletonBg}
    borderRadius={props.borderRadius ?? radii.xs} />;
}

export type DeviceKind =
  | "laptop"
  | "desktop"
  | "server"
  | "container"
  | "mobile"
  | "cloud"
  | "remote";

export interface DeviceGlyphProps {
  kind?: DeviceKind | (string & {});
  /** 16 (rows, badges) or 20 (phone bars, the device page header); other values snap to the nearer one. */
  size?: number;
  /** Overrides `textSecondary`. */
  color?: string;
  /** @deprecated Ignored: a device glyph draws no status (visual spec §3). Use a `StateMark` beside it. */
  status?: string;
  /** @deprecated Ignored: a device is never a selected tile. */
  active?: boolean;
  /** @deprecated Ignored: there is no status ring. */
  ringColor?: string;
}

/**
 * The lucide glyph of a device's form factor (visual spec §2.5): `laptop`
 * (laptops, macOS clients, the default), `monitor` (desktops), `server` (CLI,
 * headless), `container`, `smartphone` (phones), `globe` (browsers). It reads
 * whatever kind the caller has (a form factor, a `hostKind`, an OS name) and
 * only picks a glyph; it never decides a state.
 */
export function deviceGlyphIcon(kind?: string): IconName {
  const k = (kind ?? "").trim().toLowerCase();
  if (k === "cli" || k.includes("server") || k.includes("ssh") || k.includes("linux") || k.includes("build") || k.includes("headless")) {
    return "server";
  }
  if (k.includes("docker") || k.includes("container")) return "container";
  if (k.includes("mobile") || k.includes("phone") || k.includes("ios") || k.includes("android") || k.includes("harmony")) {
    return "smartphone";
  }
  if (k.includes("browser") || k === "web") return "globe";
  if (k.includes("cloud") || k.includes("relay")) return "cloud";
  if (k.includes("desktop") || k.includes("workstation") || k.includes("monitor") || k.includes("tower")) {
    return "monitor";
  }
  return "laptop";
}

/**
 * A device's form factor as a plain lucide glyph, 16 or 20, `textSecondary`:
 * no tile, no border, no status overlay. Devices are labels, not places.
 */
export function DeviceGlyph(props: DeviceGlyphProps) {
  const size = () => ((props.size ?? 16) >= 18 ? 20 : 16);
  return (
    <View
      style={{
        width: size(),
        height: size(),
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Icon name={deviceGlyphIcon(props.kind)} size={size()} color={props.color ?? palette().textSecondary} />
    </View>
  );
}
