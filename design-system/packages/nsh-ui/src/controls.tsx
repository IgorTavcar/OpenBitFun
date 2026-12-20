import {
  computed, safeArea, signal, View, windowSize,
  type InputRef, type JSX, type StyleProp, type TextStyle, type ViewProps, type ViewRef, type ViewStyle,
} from "nsh";
import { Button as NativeButton, Dialog, Link as NativeLink, Select as NativeSelect, Tab, Tabs,
  type InputProps } from "nsh/base";

import { focusPaint, Glyph, ink, sizeToken, space, TextLabel, textRecipe, token, useAppearance, type GlyphArtwork } from "./appearance";
import { Spinner } from "./spinner";

import { Icon, type LibraryIconName } from "./icon";
import { controlPaintTransition, iconButtonPaint, textButtonPaint } from "./controlPaint";
import { resolveTooltipElement } from "./tooltipBubble";
import { ControlBackground, FieldInput, FieldSurface } from "./fieldSurface";
import { overlayFrameStyle } from "./surfaces";
import { useFieldLabel, useFieldSurface } from "./formLayout";
import { ModalFormContext } from "./modalForm";
import { MOTION_DURATION, pressTransition, tactileActiveStyle } from "./motion";

export type ButtonVariant = "outline" | "primary" | "quiet" | "soft" | "text" | "fill" | "secondary" | "glass" | "accent" | "ghost" | "field-save";
export type ButtonSize = "xs" | "sm" | "md" | "lg";
export type IconButtonVariant = "annotation" | "fill" | "glass" | "outline" | "primary" | "quiet";
export type IconButtonSize = ButtonSize | "standard";

type PressProps = {
  label: string;
  onPress: () => void;
  accessibilityLabel?: string;
  disabled?: boolean;
  selected?: boolean;
  expanded?: boolean;
  loading?: boolean;
  focusable?: boolean;
  tooltip?: ViewProps["tooltip"];
  testID?: string;
  buttonRef?: (node: ViewRef | null) => void;
  hitSlop?: ViewProps["hitSlop"];
  style?: StyleProp<ViewStyle>;
  hoverStyle?: StyleProp<ViewStyle>;
  activeStyle?: StyleProp<ViewStyle>;
  disabledStyle?: StyleProp<ViewStyle>;
  tone?: "neutral" | "danger";
};

const buttonIconSize = { xs: 12, sm: 14, md: 16, lg: 16 } as const;
const nativeIconButtonGlyph = { xs: 13, sm: 14.5, md: 16, lg: 17.5 } as const;

export const FIELD_SAVE_MIN_WIDTH = 64;

function buttonHeight(size: ButtonSize): number {
  return sizeToken(size === "xs" ? "control.button.xsHeight" : `control.height.${size}`);
}

export function Button(props: PressProps & {
  onPressDown?: () => void;
  onPressUp?: () => void;
  children?: JSX.Element;
  variant?: ButtonVariant;
  busy?: boolean;
  size?: ButtonSize;
  touch?: boolean;
  surfaceHeight?: number;
  pill?: boolean;
  fullWidth?: boolean;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  leadingIcon?: LibraryIconName;
  trailingIcon?: LibraryIconName;
  /** Forces a visual state in a component specimen. */
  previewState?: "hover" | "pressed";
  labelBehavior?: "overflow" | "static";
  contentStyle?: StyleProp<ViewStyle>;
}) {
  const variant = () => props.variant ?? "outline";
  const size = () => props.size ?? "md";
  const quiet = () => variant() === "quiet" || variant() === "ghost";
  const isText = () => variant() === "text";
  const fieldSave = () => variant() === "field-save";
  const disabled = () => Boolean(props.disabled || props.loading);
  const hovered = signal(false);
  const paint = computed(() => textButtonPaint(variant(), props.tone === "danger",
    Boolean(props.disabled || (props.loading && !fieldSave())), Boolean(props.selected)));
  const needsHoverJs = () => isText() || Boolean(paint().hoverContent);
  const highlightsLabel = () => !disabled() && ((needsHoverJs() && hovered()) || props.previewState === "hover");
  const color = () => (highlightsLabel() ? paint().hoverContent : undefined) ?? paint().content;
  const basePaint = () => paint()[disabled() ? "resting" : props.previewState ?? "resting"];
  const padding = () => fieldSave() || quiet() ? space(3)
    : size() === "xs" ? sizeToken("control.button.xsPaddingInline")
    : space(size() === "sm" ? 4 : size() === "lg" ? 6 : 5);
  const baseSize = () => fieldSave() ? sizeToken("type.label.sm.fontSize")
    : sizeToken(size() === "xs" ? "type.meta.fontSize" : `type.label.${size()}.fontSize`);
  const fontSize = () => useAppearance().scaleText?.(baseSize()) ?? baseSize();
  const height = () => buttonHeight(size());
  const face = () => props.surfaceHeight ?? (props.touch ? height() : undefined);
  const corner = () => {
    if (isText()) return 0;
    return sizeToken((props.pill ?? (!quiet() && !fieldSave())) ? "radius.pill" : "radius.md");
  };
  const lineHeight = () => fieldSave() ? Math.round(fontSize() * 1.5) : fontSize() * sizeToken("type.label.md.lineHeight");
  return <NativeButton ref={node => props.buttonRef?.(node)} testID={props.testID} accessibilityLabel={props.accessibilityLabel ?? props.label}
    tooltip={resolveTooltipElement(props.tooltip)} hitSlop={props.hitSlop} selected={props.selected}
    accessibilityState={{ pressed: props.selected, expanded: props.expanded }} disabled={disabled()} focusable={props.focusable}
    busy={props.busy || props.loading} onPress={props.onPress} onPressDown={props.onPressDown} onPressUp={props.onPressUp}
    onMouseEnter={needsHoverJs() ? (() => hovered.set(true)) : undefined}
    onMouseLeave={needsHoverJs() ? (() => hovered.set(false)) : undefined}
    focusVisibleStyle={focusPaint()} disabledStyle={props.disabledStyle}
    style={[{
      boxSizing: "border-box", width: props.fullWidth ? "100%" : "fit-content", maxWidth: "100%",
      minWidth: fieldSave() ? FIELD_SAVE_MIN_WIDTH : 0,
      minHeight: props.touch ? Math.max(44, height()) : height(),
      paddingHorizontal: padding(),
      flexDirection: "row", alignItems: "center", justifyContent: "center", flexShrink: 0,
      alignSelf: props.fullWidth ? "stretch" : undefined, borderWidth: 1, borderColor: basePaint().border,
      borderRadius: corner(),
      borderCurve: "continuous", backdropFilter: paint().blur, backgroundColor: basePaint().background,
      cursor: disabled() ? fieldSave() ? "default" : "not-allowed" : "pointer", userSelect: "none",
      ...pressTransition(),
    }, face() ? { borderWidth: 0, backgroundColor: "transparent", backdropFilter: undefined } : undefined, props.style]}
    hoverStyle={face() ? undefined : [{ backgroundColor: paint().hover.background, borderColor: paint().hover.border }, props.hoverStyle]}
    activeStyle={[tactileActiveStyle(0.98, {
      backgroundColor: paint().pressed.background, borderColor: paint().pressed.border,
    }), face() ? { backgroundColor: "transparent" } : undefined, props.activeStyle]}>
    <If when={face()}>{maxHeight =>
      <ControlBackground maxHeight={maxHeight()} style={{
        borderWidth: 1, borderColor: basePaint().border, borderRadius: corner(),
        backdropFilter: paint().blur, backgroundColor: basePaint().background,
      }} />
    }</If>
    <View style={[{ flexDirection: "row", alignItems: "center", justifyContent: "center", minWidth: 0, flexShrink: 1,
      gap: size() === "xs" || size() === "sm" ? space(1) : space(1) * 1.5, pointerEvents: "none" }, props.contentStyle]}>
      <If when={props.loading} else={
        props.leading ?? (props.leadingIcon ? <Icon name={props.leadingIcon} size={buttonIconSize[size()]} tint={color()} /> : undefined)
      }>
        <View style={{ width: props.leadingIcon ? buttonIconSize[size()] : undefined, alignItems: "center", flexShrink: 0 }}>
          <Spinner size={fieldSave() || size() === "xs" ? 11 : 13} color={color()} />
        </View>
      </If>
      {props.children ?? <TextLabel size={fontSize()} weight={fieldSave() ? 600 : sizeToken("type.label.md.fontWeight")}
        lineHeight={lineHeight()}
        style={{ color: color(), userSelect: "none", minWidth: 0, flexShrink: 1, textAlign: "center",
          letterSpacing: fontSize() * sizeToken("type.label.md.letterSpacing"),
          textDecorationLine: isText() && highlightsLabel() ? "underline" : undefined,
          numberOfLines: props.labelBehavior === "static" ? undefined : 1,
          textOverflow: props.labelBehavior === "static" ? undefined : "ellipsis" }}>{props.label}</TextLabel>}
      {props.trailing ?? (props.trailingIcon ? <Icon name={props.trailingIcon} size={buttonIconSize[size()]} tint={color()} /> : undefined)}
    </View>
  </NativeButton>;
}

export function IconButton(props: PressProps & {
  name?: LibraryIconName;
  paths?: GlyphArtwork;
  icon?: JSX.Element;
  size?: number | IconButtonSize;
  boxSize?: number;
  /** Optional inner square for the selected or filled state of a touch target. */
  surfaceSize?: number;
  iconSize?: number;
  iconColor?: string;
  shape?: "square" | "circle";
  variant?: IconButtonVariant;
}) {
  const level = () => typeof props.size === "string" ? props.size : props.size === undefined ? "sm" : "standard";
  const size = () => {
    if (props.boxSize !== undefined) return props.boxSize;
    if (typeof props.size === "number") return props.size;
    const levelName = level();
    if (levelName === "standard") return sizeToken("control.iconButton.standardSize");
    if (levelName === "xs" && props.variant === "annotation") return sizeToken("control.iconButton.xsSize");
    return buttonHeight(levelName);
  };
  const sizeOfIcon = () => {
    if (props.iconSize !== undefined) return props.iconSize;
    const levelName = level();
    if (levelName === "standard") return sizeToken("control.iconButton.standardIconSize");
    if (levelName === "xs" && props.variant === "annotation") return sizeToken("control.icon.sizeXs");
    return nativeIconButtonGlyph[levelName];
  };
  const disabled = () => Boolean(props.disabled || props.loading);
  const hovered = signal(false);
  const paint = computed(() => iconButtonPaint(props.variant, props.tone === "danger", disabled(), Boolean(props.selected)));
  const needsHoverJs = () => Boolean(paint().hoverContent);
  const radius = () => sizeToken(props.shape === "circle" ? "radius.pill" : level() === "xs" ? "radius.sm" : "radius.md");
  const color = () => (!disabled() ? props.iconColor : undefined) ??
    (needsHoverJs() && hovered() ? paint().hoverContent : undefined) ?? paint().content;
  return <NativeButton ref={node => props.buttonRef?.(node)} testID={props.testID} accessibilityLabel={props.accessibilityLabel ?? props.label}
    tooltip={resolveTooltipElement(props.tooltip)} hitSlop={props.hitSlop} selected={props.selected}
    accessibilityState={{ selected: props.selected, expanded: props.expanded }} disabled={disabled()} focusable={props.focusable}
    busy={props.loading} onPress={props.onPress}
    onMouseEnter={needsHoverJs() ? (() => hovered.set(true)) : undefined}
    onMouseLeave={needsHoverJs() ? (() => hovered.set(false)) : undefined}
    focusVisibleStyle={focusPaint()} disabledStyle={props.disabledStyle}
    style={[{ boxSizing: "border-box", width: size(), height: size(), flexShrink: 0, alignItems: "center", justifyContent: "center",
      borderRadius: radius(),
      borderWidth: 1, borderCurve: "continuous", borderColor: paint().resting.border,
      backgroundColor: paint().resting.background, backdropFilter: paint().blur,
      cursor: disabled() ? "not-allowed" : "pointer", userSelect: "none",
      ...pressTransition(),
    }, props.surfaceSize ? { backgroundColor: "transparent", borderWidth: 0, backdropFilter: undefined } : undefined, props.style]}
    hoverStyle={props.surfaceSize ? undefined : [{ backgroundColor: paint().hover.background, borderColor: paint().hover.border }, props.hoverStyle]}
    activeStyle={[tactileActiveStyle(0.96, {
      backgroundColor: paint().pressed.background, borderColor: paint().pressed.border,
    }), props.surfaceSize ? { backgroundColor: "transparent" } : undefined, props.activeStyle]}>
    <If when={props.surfaceSize}>{side =>
      <View accessibilityElementsHidden style={{
        position: "absolute", width: side(), height: side(), pointerEvents: "none",
        borderWidth: 1, borderRadius: radius(), borderCurve: "continuous", borderColor: paint().resting.border,
        backgroundColor: paint().resting.background, backdropFilter: paint().blur,
      }} />
    }</If>
    <If when={props.loading} else={props.icon ?? <Icon name={props.name} paths={props.paths} size={sizeOfIcon()} tint={color()} />}>
      <Spinner size={sizeOfIcon()} color={color()} />
    </If>
  </NativeButton>;
}

export function Link(props: {
  href: string;
  children: JSX.Element;
  onOpen?: (href: string) => void;
  current?: boolean;
  label?: string;
  linkRef?: (view: ViewRef | null) => void;
  style?: StyleProp<ViewStyle>;
  hoverStyle?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  return (
    <NativeLink href={props.href} openWith={props.onOpen ? "app" : "system"}
      onOpen={() => props.onOpen?.(props.href)} current={props.current}
      ref={node => props.linkRef?.(node)} testID={props.testID} accessibilityLabel={props.label} focusVisibleStyle={focusPaint()}
      style={props.style} hoverStyle={props.hoverStyle}>
      {props.children}
    </NativeLink>
  );
}

export function Field(props: Pick<InputProps, "autoComplete" | "keyboardType" | "maxLength" | "disabled" | "masked" | "multiline" | "readonly"> & {
  value?: string;
  onChange?: (value: string) => void;
  onComposition?: (composing: boolean) => void;
  onSubmit?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  label?: string;
  placeholder?: string;
  prefix?: JSX.Element;
  suffix?: JSX.Element;
  autoFocus?: boolean;
  invalid?: boolean;
  description?: string;
  error?: string;
  required?: boolean;
  orientation?: "vertical" | "horizontal";
  labelAction?: JSX.Element;
  children?: JSX.Element;
  inputRef?: (ref: InputRef | null) => void;
  focusShadow?: string;
  style?: StyleProp<ViewStyle>;
  inputStyle?: StyleProp<TextStyle>;
  testID?: string;
}) {
  const composing = signal(false);
  const form = ModalFormContext();
  const automaticFocus = props.autoFocus === undefined && props.children == null
    && !props.disabled && !props.readonly && Boolean(form?.claimAutoFocus());
  let composedValue: string | undefined;
  return (
    <If when={props.children != null} else={
    <FieldSurface disabled={props.disabled} invalid={props.invalid} focusShadow={props.focusShadow}
      style={[{ minHeight: sizeToken("control.height.sm") }, props.style]}>
      {props.prefix}
      <FieldInput testID={props.testID} accessibilityLabel={props.label ?? useFieldLabel()} accessibilityState={{ invalid: props.invalid }}
        placeholder={props.placeholder} value={props.value}
        disabled={props.disabled} masked={props.masked} readonly={props.readonly} multiline={props.multiline}
        autoFocus={props.autoFocus ?? automaticFocus}
        ref={node => props.inputRef?.(node)}
        onFocus={props.onFocus} onBlur={props.onBlur}
        submitBehavior={props.multiline ? "newline" : "submit"}
        autoComplete={props.autoComplete ?? "off"} keyboardType={props.keyboardType} maxLength={props.maxLength} autoCorrect={false}
        onChange={({ value }) => {
          form?.markEdited();
          if (composing()) composedValue = value;
          else props.onChange?.(value);
        }}
        onCompositionChange={event => {
          composing.set(event.composing);
          props.onComposition?.(event.composing);
          if (!event.composing && composedValue !== undefined) {
            const value = composedValue;
            composedValue = undefined;
            props.onChange?.(value);
          }
        }}
        onSubmit={() => {
          if (composing()) return;
          if (props.onSubmit) props.onSubmit();
          else if (!props.multiline && form?.hasSubmit()) form.submit();
        }}
        style={[{
          flex: 1, minWidth: 0, fontSize: sizeToken("type.label.md.fontSize"),
          fontFamily: useAppearance().fontFamily, color: token(ink[props.disabled ? "muted" : "default"]), backgroundColor: "transparent",
          placeholderColor: token("color.field.placeholder"), padding: 0, borderWidth: 0,
        }, props.inputStyle]} />
      {props.suffix}
    </FieldSurface>
    }>
      <View role="group" accessibilityLabel={props.label} style={[{
        flexDirection: props.orientation === "horizontal" ? "row" : "column", gap: space(2), minWidth: 0,
      }, props.style]}>
        <View style={{ gap: space(1), flex: props.orientation === "horizontal" ? 1 : undefined, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(1) }}>
            <TextLabel size={sizeToken("type.label.md.fontSize")}>{props.label}</TextLabel>
            <If when={props.required}><TextLabel tone="danger">*</TextLabel></If>
            {props.labelAction}
          </View>
          <If when={props.description}>{text => <TextLabel size={12} tone="secondary">{text()}</TextLabel>}</If>
        </View>
        <View style={{ minWidth: 0, flex: props.orientation === "horizontal" ? 1 : undefined, gap: space(1) }}>
          {props.children}
          <If when={props.error}>{text => <TextLabel size={12} tone="danger">{text()}</TextLabel>}</If>
        </View>
      </View>
    </If>
  );
}

export function SelectTrigger(props: Pick<ViewProps, "testID" | "role" | "disabled" | "focusable" | "captureKeys" | "onKeyDown" |
  "hitSlop" | "accessibilityLabel" | "accessibilityDescription" | "accessibilityControls" | "accessibilityActiveDescendant" |
  "accessibilityState" | "onPress" | "style" | "hoverStyle" | "disabledStyle" | "activeStyle" | "focusVisibleStyle"> & {
  triggerRef?: (node: ViewRef | null) => void; open?: boolean; ghost?: boolean; height?: number; children?: JSX.Element;
  raised?: boolean; touch?: boolean; surfaceHeight?: number; label?: string; leadingIcon?: LibraryIconName;
}) {
  const ambient = () => useFieldSurface() === "ambient";
  const active = () => props.onPress != null && !props.disabled;
  const height = () => props.height ?? (props.raised ? props.touch ? 44 : buttonHeight("sm") : sizeToken("control.height.md"));
  const face = () => props.surfaceHeight ?? (props.raised && props.touch ? buttonHeight("sm") : undefined);
  const radius = () => sizeToken(props.raised ? "radius.md" : "control.select.radius");
  const border = () => props.raised ? token("color.border.subtle")
    : props.ghost && !props.open ? "transparent" : token(props.open ? "color.field.borderActive" : "color.field.border");
  const background = () => props.raised ? token("color.surface.raised")
    : props.ghost && props.open ? token("color.surface.subtle")
      : props.ghost || ambient() ? "transparent" : token("color.field.background");
  const hover = () => {
    if (props.raised) return active() && !props.touch ? {
      borderColor: token("color.border.default"), backgroundColor: token("color.action.neutral.surfaceHover"),
    } : undefined;
    return props.disabled ? undefined : { borderColor: token("color.field.borderHover"),
      backgroundColor: ambient() ? "transparent" : token("color.field.backgroundHover") };
  };
  return <View ref={node => props.triggerRef?.(node)} testID={props.testID}
    role={props.role ?? (props.raised && active() ? "button" : undefined)} disabled={props.disabled}
    focusable={props.focusable} captureKeys={props.captureKeys} onKeyDown={props.onKeyDown} hitSlop={props.hitSlop}
    accessibilityLabel={props.accessibilityLabel} accessibilityDescription={props.accessibilityDescription}
    accessibilityControls={props.accessibilityControls} accessibilityActiveDescendant={props.accessibilityActiveDescendant}
    accessibilityState={props.accessibilityState ?? (props.raised ? { expanded: Boolean(props.open) } : undefined)} onPress={props.onPress}
    style={[{ boxSizing: "border-box", flexDirection: "row", alignItems: "center", minWidth: 0, maxWidth: "100%",
      minHeight: height(),
      gap: props.raised ? space(1) * 1.5 : sizeToken("control.select.contentGap"),
      paddingHorizontal: props.raised ? space(props.touch ? 2 : 3) : props.ghost ? space(2) : sizeToken("control.select.paddingInline"),
      borderRadius: radius(), borderCurve: "continuous",
      borderWidth: sizeToken("border.width.default"), borderColor: border(), backgroundColor: background(),
      cursor: props.disabled ? "not-allowed" : props.raised && !active() ? "default" : "pointer", userSelect: "none",
      ...(props.raised ? pressTransition(MOTION_DURATION.fast) : controlPaintTransition()),
    }, props.style, face() ? { borderWidth: 0, backgroundColor: "transparent" } : undefined]}
    hoverStyle={face() ? undefined : props.hoverStyle ?? hover()}
    focusVisibleStyle={props.focusVisibleStyle ?? (props.raised && !active() ? undefined : focusPaint())}
    disabledStyle={props.disabledStyle} activeStyle={props.activeStyle ?? (props.raised && active() ? tactileActiveStyle(0.97) : undefined)}>
    <If when={face()}>{maxHeight =>
      <ControlBackground maxHeight={maxHeight()} testID={props.accessibilityLabel ? props.accessibilityLabel + "-surface" : undefined}
        style={{ borderWidth: sizeToken("border.width.default"), borderColor: border(), borderRadius: radius(), backgroundColor: background() }} />
    }</If>
    <If when={props.leadingIcon}>{icon => <Icon name={icon()} size={14} tone="secondary" />}</If>
    <If when={props.label != null}>
      <TextLabel style={{ ...textRecipe("type.label.md"), flexShrink: 1, minWidth: 0, userSelect: "none",
        numberOfLines: 1, textOverflow: "ellipsis" }}>{props.label}</TextLabel>
      <If when={active()}><Icon name="chevron-down" size={12} tone="muted" /></If>
    </If>
    {props.children}
  </View>;
}

export function Select<T extends string>(props: {
  items: readonly { value: T; title: string; disabled?: boolean }[];
  value: T;
  label: string;
  onChange: (value: T) => void;
  prefix?: JSX.Element;
  selectedLabel?: string;
  placeholder?: string;
  size?: Exclude<ButtonSize, "xs">;
  variant?: "field" | "pill";
  bordered?: boolean | "hover";
  compact?: boolean;
  iconOnly?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const visible = signal(Boolean(props.defaultOpen));
  const opened = () => props.open ?? visible();
  const pill = () => props.variant === "pill";
  const ambient = () => useFieldSurface() === "ambient";
  const compact = () => Boolean(props.compact || props.iconOnly);
  const bordered = () => props.bordered ?? !compact();
  const height = () => props.size ? sizeToken(`control.height.${props.size}`) : compact() ? 28 : sizeToken("control.height.md");
  const label = () => props.selectedLabel ?? props.items.find(item => item.value === props.value)?.title;
  return (
    <NativeSelect items={[...props.items]} value={props.value} accessibilityLabel={props.label} disabled={props.disabled}
      open={props.open} defaultOpen={props.defaultOpen} placeholder={props.placeholder} testID={props.testID}
      onOpenChange={event => { visible.set(event.open); props.onOpenChange?.(event.open); }}
      onChange={event => {
        const item = props.items.find(option => option.value === event.value);
        if (item) props.onChange(item.value);
      }} style={props.style}
      focusVisibleStyle={focusPaint()}
      trigger={<View accessibilityState={{ invalid: props.invalid }} style={{ minWidth: 0, minHeight: height(), flexDirection: "row", alignItems: "center",
        gap: sizeToken("control.select.contentGap"), justifyContent: props.iconOnly ? "center" : "flex-start",
        paddingHorizontal: pill() ? space(2) : compact() ? 0 : sizeToken("control.select.paddingInline"),
        borderWidth: bordered() || props.invalid ? 1 : 0, borderRadius: sizeToken(pill() ? "radius.pill" : "control.select.radius"),
        borderColor: props.invalid ? token("color.status.danger.border") : opened() ? token("color.field.borderActive") : bordered() === "hover" ? "transparent" : token("color.field.border"),
        backgroundColor: pill() ? token("color.action.neutral.surface") : compact() || ambient() ? "transparent" : token("color.field.background"),
      }} hoverStyle={compact() && bordered() !== "hover" ? undefined : { borderColor: token("color.field.borderHover"),
        backgroundColor: ambient() && !pill() ? "transparent" : token("color.field.backgroundHover") }}>
        {props.prefix}
        <If when={!props.iconOnly}>
          <TextLabel size={sizeToken(pill() ? "type.meta.fontSize" : "type.label.md.fontSize")} tone={label() ? undefined : "muted"}
            style={{ flexGrow: 1, minWidth: 0, flexShrink: 1, userSelect: "none", numberOfLines: 1, textOverflow: "ellipsis" }}>{label() ?? props.placeholder}</TextLabel>
          <Glyph paths="chevron-down" size={sizeToken("control.select.indicatorSize")} tone="secondary" />
        </If>
      </View>}
      popupStyle={{ ...overlayFrameStyle("menu"), minWidth: sizeToken("overlay.menu.minInlineSize"),
        maxHeight: sizeToken("overlay.menu.maxBlockSize"), padding: sizeToken("overlay.menu.surfacePadding") }}
      listStyle={{ gap: sizeToken("overlay.menu.rowGap") }}
      itemStyle={{ minHeight: sizeToken("overlay.menu.itemHeight"), paddingHorizontal: sizeToken("overlay.menu.itemPaddingInline"),
        borderRadius: sizeToken("overlay.menu.itemRadius"), color: token("color.content.primary"), fontFamily: useAppearance().fontFamily,
        fontSize: sizeToken("type.label.md.fontSize") }} />
  );
}

export interface TabGroupItem<T extends string> {
  value: T; label: string; accessibilityLabel?: string; badge?: number | string; glyph?: string; icon?: JSX.Element; disabled?: boolean; testID?: string;
  labelSuffix?: JSX.Element; endAction?: JSX.Element;
}

export function TabGroup<T extends string>(props: {
  items: readonly TabGroupItem<T>[];
  value: T;
  onChange: (value: T) => void;
  label?: string;
  variant?: "pill" | "segmented" | "compact" | "surface" | "quiet" | "underline";
  size?: "sm" | "md";
  iconOnly?: boolean;
  wrap?: boolean;
  minimumItemHeight?: number;
  tabRef?: (value: T, ref: ViewRef | null) => void;
  selectionIndicator?: {
    view: JSX.Element;
    ready: () => boolean;
    recordFrame: (value: T, frame: { x: number; y: number; width: number; height: number }) => void;
  };
  renderItem?: (item: () => TabGroupItem<T>, tab: JSX.Element, index: () => number) => JSX.Element;
  style?: StyleProp<ViewStyle>;
}) {
  const pill = () => props.variant === "pill";
  const compact = () => props.variant === "compact";
  const surface = () => props.variant === "surface";
  const quiet = () => props.variant === "quiet";
  const touch = () => quiet() && Boolean(props.minimumItemHeight);
  const underline = () => props.variant === "underline";
  const small = () => props.size === "sm";
  const bare = () => pill() || surface() || quiet() || underline();
  const plain = () => surface() || quiet() || underline();
  const metric = (key: string) => sizeToken(`control.tabGroup.${key}`);
  const itemMetric = (key: string) => metric(`${key}${small() ? "Sm" : ""}`);
  const labelSize = () => {
    const base = underline() || (touch() && small()) ? sizeToken("type.label.sm.fontSize") : plain() ? sizeToken("type.label.md.fontSize")
      : compact() ? 11 : pill() || small() ? 12 : 13;
    return useAppearance().scaleText?.(base) ?? base;
  };
  return (
    <Tabs orientation="horizontal" accessibilityLabel={props.label} style={[{
      position: props.selectionIndicator ? "relative" : undefined,
      flexDirection: "row", alignItems: "center", flexWrap: (props.wrap ?? !plain()) ? "wrap" : "nowrap",
      gap: plain() ? metric("gap") : bare() ? space(2) : 2, alignSelf: plain() ? undefined : "flex-start",
      padding: bare() ? 0 : compact() ? 3 : 4, borderRadius: compact() ? 100 : 12, borderWidth: bare() ? 0 : 1,
      borderColor: token("color.border.default"), backgroundColor: bare() ? "transparent" : token("color.surface.panel"),
    }, props.style]}>
      {props.selectionIndicator?.view}
      <Each of={props.items} key={item => item.value}>
        {(item, index) => {
          const active = () => item().value === props.value;
          const labelTone = () => active() && pill() ? "accent" : "secondary";
          const paint = computed(() => textButtonPaint(quiet() ? "ghost" : "outline", false, Boolean(item().disabled), active()));
          const labelInk = () => item().disabled ? token("color.action.neutral.contentDisabled")
            : plain() ? token(underline() && !active() ? ink.muted : quiet() && !active() ? ink.secondary : ink.default)
            : active() && !pill() ? token("color.action.primary.content") : token(ink[labelTone()]);
          const tab = (
            <Tab selected={active()} disabled={item().disabled} testID={item().testID}
              disabledStyle={plain() ? undefined : { opacity: 0.55 }}
              accessibilityLabel={item().accessibilityLabel ?? item().label} ref={ref => props.tabRef?.(item().value, ref)}
              onPress={() => props.onChange(item().value)}
              onLayout={props.selectionIndicator ? event => props.selectionIndicator?.recordFrame(item().value, {
                x: event.bounds.origin.x, y: event.bounds.origin.y,
                width: event.bounds.size.width, height: event.bounds.size.height,
              }) : undefined}
              focusVisibleStyle={focusPaint()} style={{
                flexDirection: "row", alignItems: "center", justifyContent: "center", minWidth: touch() ? props.minimumItemHeight : 0,
                gap: plain() ? itemMetric("itemGap") : compact() ? 4 : 5,
                minHeight: Math.max(props.minimumItemHeight ?? 0, underline() ? 0 : plain() ? itemMetric("itemHeight")
                  : pill() ? 33 : compact() ? props.iconOnly ? 28 : 26 : 35),
                width: props.iconOnly ? 28 : undefined,
                paddingHorizontal: underline() ? 0 : props.iconOnly ? 4 : touch() ? space(1) : quiet() ? space(2) : surface() ? itemMetric("itemPaddingInline")
                  : pill() ? 12 : compact() ? 9 : 14,
                borderRadius: underline() ? 0 : plain() ? quiet() ? sizeToken("radius.base") : metric("itemRadius") : bare() || compact() ? 100 : 8,
                borderCurve: "continuous", borderWidth: pill() || plain() ? sizeToken("border.width.default") : 0,
                borderColor: underline() ? "transparent" : plain() ? active() ? "transparent" : paint().resting.border
                  : token(active() ? "color.accent.border" : "color.border.default"),
                backgroundColor: active() && !underline() && !props.selectionIndicator?.ready() ? token(quiet() ? "color.action.neutral.surfaceHover"
                  : surface() ? "color.selection.surface" : pill() ? "color.accent.surface" : "color.action.primary.background") : "transparent",
                borderBottomWidth: underline() ? 2 : undefined,
                borderBottomColor: underline() && active() ? token("color.accent.default") : undefined,
                ...controlPaintTransition(),
              }} hoverStyle={item().disabled || touch() ? undefined : { backgroundColor: plain() && !active()
                ? paint().hover.background : token("color.action.neutral.surfaceHover"), borderColor: plain() ? paint().hover.border : undefined }}
              activeStyle={touch() ? tactileActiveStyle(0.97) : plain() ? { backgroundColor: paint().pressed.background, borderColor: paint().pressed.border } : undefined}>
              <If when={item().icon} else={<If when={item().glyph}>{glyph => <TextLabel size={12} style={{ color: labelInk() }}>{glyph()}</TextLabel>}</If>}>
                {item().icon}
              </If>
              <If when={!props.iconOnly}>
                <TextLabel size={labelSize()} weight={plain()
                  ? sizeToken(active() || quiet() ? "type.label.selected.fontWeight" : "type.label.md.fontWeight") : "600"}
                  lineHeight={plain() ? labelSize() * sizeToken("type.label.md.lineHeight") : undefined}
                  style={{ color: labelInk(), userSelect: "none", minWidth: 0, flexShrink: 1, numberOfLines: 1,
                    textOverflow: "ellipsis", letterSpacing: plain() ? labelSize() * sizeToken("type.label.md.letterSpacing") : undefined }}>{item().label}</TextLabel>
              </If>
              <If when={item().badge !== undefined}>
                <TextLabel tone="muted" mono={!underline()} size={11} style={{ color: active() ? underline() ? token(ink.accent) : labelInk() : token(ink.muted),
                  fontVariant: ["tabular-nums"] }}>
                  {item().badge}
                </TextLabel>
              </If>
              {item().labelSuffix}
            </Tab>
          );
          const decorated = <If when={item().endAction != null} else={tab}>
            <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: space(1) }}>{tab}{item().endAction}</View>
          </If>;
          return props.renderItem ? props.renderItem(item, decorated, index) : decorated;
        }}
      </Each>
    </Tabs>
  );
}

export function Modal(props: {
  open: boolean;
  label: string;
  onClose: () => void;
  dismissible?: boolean;
  children: JSX.Element;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const gutter = () => sizeToken("overlay.dialog.viewportGutter");
  const insets = () => safeArea();
  return (
    <If when={props.open}>
      <Dialog role="dialog" accessibilityLabel={props.label} testID={props.testID} animation="none"
        closeOnEscape={props.dismissible !== false} closeOnBackdropPress={props.dismissible !== false} onCancel={props.onClose}
        onOpenChange={event => { if (!event.open) props.onClose(); }}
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
        <View style={[
          overlayFrameStyle("dialog"),
          {
            maxWidth: Math.max(0, windowSize().width - gutter() * 2 - insets().left - insets().right),
            maxHeight: Math.max(0, windowSize().height - gutter() * 2 - insets().top - insets().bottom),
            minHeight: 0, flexShrink: 1, overflow: "hidden", pointerEvents: "auto",
          },
          props.style,
        ]}>
          {props.children}
        </View>
      </Dialog>
    </If>
  );
}
