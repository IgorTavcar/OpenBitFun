import { Scroll, signal, View, type JSX, type StyleProp, type ViewRef, type ViewStyle } from "nsh";
import { Button as NativeButton, Checkbox as NativeCheckbox, Combobox as NativeCombobox,
  NumberInput as NativeNumberInput, Radio as NativeRadio, type SelectItem } from "nsh/base";
import { focusPaint, Glyph, sizeToken, space, TextLabel, token, useAppearance } from "./appearance";
import { Button, Field } from "./controls";
import { KeyHint, OptionRow } from "./selection";
import { Spinner } from "./spinner";
import { overlayFrameStyle } from "./surfaces";
import { desktopWheelLineHeight } from "./motion";

export type ControlSize = "sm" | "md" | "lg";
type FieldProps = Parameters<typeof Field>[0];
type InputProps = Omit<FieldProps, "children" | "value" | "onChange" | "orientation"> & {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  size?: ControlSize;
  shape?: "field" | "pill";
};

export function Input(props: InputProps) {
  const value = signal(props.defaultValue ?? "");
  return <Field {...props} value={props.value ?? value()} onChange={next => {
    if (props.value === undefined) value.set(next);
    props.onValueChange?.(next);
  }} style={[{
    minHeight: sizeToken(`control.height.${props.size ?? "md"}`),
    borderRadius: sizeToken(props.shape === "pill" ? "radius.pill" : "radius.base"),
  }, props.style]} />;
}

export function Textarea(props: InputProps & { hint?: string; autoResize?: boolean; showCount?: boolean; rows?: number }) {
  const internal = signal(props.defaultValue ?? "");
  const value = () => props.value ?? internal();
  const lines = () => Math.max(props.rows ?? 3, props.autoResize ? Math.min(12, value().split("\n").length) : 0);
  return <View style={{ gap: space(1), minWidth: 0 }}>
    <Input {...props} value={value()} multiline onValueChange={next => {
      if (props.value === undefined) internal.set(next);
      props.onValueChange?.(next);
    }} style={[{ alignItems: "flex-start", paddingVertical: space(2) }, props.style]}
      inputStyle={[{ minHeight: lines() * 20 }, props.inputStyle]} />
    <If when={props.hint || props.showCount}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space(2) }}>
        <TextLabel size={12} tone={props.invalid ? "danger" : "muted"}>{props.hint}</TextLabel>
        <If when={props.showCount}><TextLabel size={12} tone="muted">
          {Array.from(value()).length}{props.maxLength == null ? "" : ` / ${props.maxLength}`}
        </TextLabel></If>
      </View>
    </If>
  </View>;
}


type CheckProps = {
  label: string; description?: string; checked?: boolean; defaultChecked?: boolean; disabled?: boolean;
  readOnly?: boolean; invalid?: boolean; size?: ControlSize; appearance?: "plain" | "surface";
  onCheckedChange?: (value: boolean) => void; style?: StyleProp<ViewStyle>; testID?: string; children?: JSX.Element;
};

function CheckLabel(props: { label: string; description?: string }) {
  return <View style={{ minWidth: 0, flexShrink: 1, gap: space(1) / 2 }}>
    <TextLabel size={sizeToken("type.label.md.fontSize")}>{props.label}</TextLabel>
    <If when={props.description}>{text => <TextLabel size={12} tone="secondary">{text()}</TextLabel>}</If>
  </View>;
}

export function ChoiceMark(props: {
  kind: "checkbox" | "radio"; checked: boolean; indeterminate?: boolean; disabled?: boolean; invalid?: boolean;
  size?: ControlSize; style?: StyleProp<ViewStyle>;
}) {
  const radio = () => props.kind === "radio";
  const marked = () => props.checked || (!radio() && props.indeterminate);
  const box = () => (radio() ? 16 : 14) + (props.size === "sm" ? -2 : props.size === "lg" ? 2 : 0);
  const fill = () => token(radio() ? "color.accent.default" : "color.control.highlight.background");
  const mark = () => token(props.disabled ? "color.content.disabled" : radio()
    ? "color.content.inverse" : "color.control.switch.thumb");
  return <View accessibilityElementsHidden style={[{
    width: box(), height: box(), flexShrink: 0, pointerEvents: "none", alignItems: "center", justifyContent: "center",
    borderRadius: sizeToken(radio() ? "radius.pill" : "radius.sm"), borderWidth: sizeToken("border.width.default"),
    borderColor: props.invalid ? token("color.status.danger.border") : marked() ? fill() : token("color.field.border"),
    backgroundColor: marked() && (!props.disabled || radio()) ? fill() : token("color.field.background"),
  }, props.style]}>
    <If when={marked()}>
      <If when={radio()} else={<Glyph paths={props.indeterminate ? "minus" : "check-line"}
        color={mark()} size={box()} width={2} />}>
        <View style={{ width: box() / 2, height: box() / 2, borderRadius: sizeToken("radius.pill"), backgroundColor: mark() }} />
      </If>
    </If>
  </View>;
}

export function Checkbox(props: CheckProps & { indeterminate?: boolean; indicatorOnly?: boolean }) {
  const internal = signal(Boolean(props.defaultChecked));
  const checked = () => props.checked ?? internal();
  return <NativeCheckbox testID={props.testID} accessibilityLabel={props.label} checked={checked()}
    indeterminate={props.indeterminate} disabled={props.disabled} invalid={props.invalid} focusVisibleStyle={focusPaint()}
    indicator={<ChoiceMark kind="checkbox" checked={checked()} indeterminate={props.indeterminate}
      invalid={props.invalid} disabled={props.disabled} size={props.size} />}
    style={[{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: space(2), alignSelf: "flex-start",
      borderRadius: sizeToken("radius.sm"), padding: props.appearance === "surface" ? space(2) : 0,
      backgroundColor: props.appearance === "surface" ? token("color.surface.subtle") : "transparent",
    }, props.style]} disabledStyle={{ opacity: 0.5 }}
    onChange={event => {
      if (props.readOnly) return;
      if (props.checked === undefined) internal.set(event.checked);
      props.onCheckedChange?.(event.checked);
    }}>
    {props.children ?? (props.indicatorOnly ? undefined : <CheckLabel label={props.label} description={props.description} />)}
  </NativeCheckbox>;
}

export function Radio(props: CheckProps & { hideIndicator?: boolean }) {
  const internal = signal(Boolean(props.defaultChecked));
  const checked = () => props.checked ?? internal();
  return <NativeRadio testID={props.testID} accessibilityLabel={props.label}
    accessibilityState={{ invalid: props.invalid, checked: checked() }} checked={checked()} disabled={props.disabled}
    focusVisibleStyle={focusPaint()} disabledStyle={{ opacity: 0.5 }}
    style={[{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: space(2), alignSelf: "flex-start",
      borderRadius: sizeToken("radius.sm"), padding: props.appearance === "surface" ? space(2) : 0,
      backgroundColor: props.appearance === "surface" ? token("color.surface.subtle") : "transparent",
    }, props.style]}
    onChange={() => {
      if (props.readOnly) return;
      if (props.checked === undefined) internal.set(true);
      props.onCheckedChange?.(true);
    }}>
    <If when={!props.hideIndicator}>
      <ChoiceMark kind="radio" checked={checked()} invalid={props.invalid} disabled={props.disabled} size={props.size} />
    </If>
    {props.children ?? <CheckLabel label={props.label} description={props.description} />}
  </NativeRadio>;
}

export interface Choice {
  value: string;
  label: string;
  disabled?: boolean;
  group?: string;
  leading?: JSX.Element;
}

type ChoicePopupProps = {
  label: string; options: readonly Choice[]; placeholder?: string; open?: boolean; defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void; disabled?: boolean; invalid?: boolean; loading?: boolean;
  clearable?: boolean; clearLabel?: string; createLabel?: (query: string) => string;
  onCreateValue?: (query: string) => string | void; emptyContent?: JSX.Element;
  size?: ControlSize; variant?: "field" | "pill"; bordered?: boolean | "hover";
  valuePrefix?: JSX.Element; showIndicator?: boolean; popupWidth?: "trigger" | "content" | number;
  style?: StyleProp<ViewStyle>; testID?: string;
};

function ChoicePopup(props: ChoicePopupProps & {
  value: readonly string[]; multiple?: boolean; maxVisibleTags?: number;
  selectionSummary?: (count: number) => string; selectAllLabel?: string; onValuesChange: (values: string[]) => void;
}) {
  const query = signal("");
  const items = () => props.options.map((option): SelectItem => ({
    value: option.value, title: option.label, disabled: option.disabled, group: option.group,
  }));
  const create = () => {
    const value = props.onCreateValue?.(query().trim());
    if (typeof value !== "string") return;
    props.onValuesChange(props.multiple ? [...new Set([...props.value, value])] : [value]);
    query.set("");
  };
  const selected = () => props.value.map(value => props.options.find(option => option.value === value)?.label ?? value);
  const shown = () => selected().slice(0, props.maxVisibleTags ?? 3);
  const overflow = () => selected().length - shown().length;
  const line = () => sizeToken(`control.height.${props.size ?? "md"}`);
  const border = () => token(props.invalid ? "color.status.danger.border" : "color.field.border");
  return <NativeCombobox accessibilityLabel={props.label} testID={props.testID} inputTestID={props.testID && `${props.testID}-query`}
    items={items()} value={[...props.value]} multiple={props.multiple} placeholder={props.placeholder}
    open={props.open} defaultOpen={props.defaultOpen} onOpenChange={event => props.onOpenChange?.(event.open)}
    query={query()} onQueryChange={event => query.set(event.query)} onChange={event => props.onValuesChange(event.value)}
    accessibilityState={{ invalid: props.invalid, busy: props.loading }} disabled={props.disabled}
    cleanable={Boolean(props.clearable && props.clearLabel)} clearButtonAccessibilityLabel={props.clearLabel}
    clearButton={<Glyph paths="xmark" size={14} tone="muted" />}
    triggerButton={props.showIndicator === false ? undefined : <Glyph paths="chevron-down" size={14} tone="secondary" />}
    prefix={<>
      {props.valuePrefix}
      <If when={props.multiple}>
        <Each of={shown()} key="index">{label => <TextLabel size={12} style={{ paddingHorizontal: space(1),
          paddingVertical: 2, borderRadius: sizeToken("radius.sm"), backgroundColor: token("color.selection.surface") }}>
          {label()}
        </TextLabel>}</Each>
        <If when={overflow() > 0}><TextLabel size={12} tone="secondary">{props.selectionSummary?.(overflow()) ?? `+${overflow()}`}</TextLabel></If>
      </If>
    </>}
    style={[{ minHeight: line(), minWidth: 0, paddingHorizontal: space(2), borderWidth: 1,
      borderRadius: sizeToken(props.variant === "pill" ? "radius.pill" : "radius.base"),
      borderColor: props.bordered === false || props.bordered === "hover" ? "transparent" : border(),
      backgroundColor: token("color.field.background"),
    }, props.style]} hoverStyle={props.bordered === "hover" ? { borderColor: border() } : undefined}
    focusWithinStyle={{ borderColor: token("color.field.borderFocus") }}
    inputStyle={{ minHeight: line() - 2, color: token("color.content.primary"),
      placeholderColor: token("color.field.placeholder"), fontSize: sizeToken("type.label.md.fontSize"), fontFamily: useAppearance().fontFamily }}
    popupStyle={{ ...overlayFrameStyle("menu"), width: typeof props.popupWidth === "number" ? props.popupWidth : undefined,
      minWidth: props.popupWidth === "content" ? sizeToken("overlay.menu.minInlineSize") : undefined,
      padding: sizeToken("overlay.menu.surfacePadding") }}
    listStyle={{ gap: sizeToken("overlay.menu.rowGap"), maxHeight: sizeToken("overlay.menu.maxBlockSize") }}
    itemStyle={{ minHeight: sizeToken("overlay.menu.itemHeight"), paddingHorizontal: sizeToken("overlay.menu.itemPaddingInline"),
      borderRadius: sizeToken("overlay.menu.itemRadius"), color: token("color.content.primary"), fontSize: sizeToken("type.label.md.fontSize") }}
    empty={<If when={props.loading} else={props.emptyContent}><Spinner size={16} /></If>}
    footer={<View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(1) }}>
      <If when={props.multiple && props.selectAllLabel && props.options.some(option => !option.disabled)}>
        <Button label={props.selectAllLabel!} size="xs" variant="text"
          onPress={() => props.onValuesChange(props.options.filter(option => !option.disabled).map(option => option.value))} />
      </If>
      <If when={props.onCreateValue && props.createLabel && query().trim() && !props.options.some(option => option.label === query().trim())}>
        <Button label={props.createLabel!(query().trim())} size="xs" variant="text" onPress={create} />
      </If>
    </View>} />;
}

export function Combobox(props: ChoicePopupProps & { value?: string | null; defaultValue?: string | null;
  onValueChange?: (value: string | null) => void }) {
  const value = signal(props.defaultValue ?? null);
  const selected = () => props.value === undefined ? value() : props.value;
  return <ChoicePopup {...props} value={selected() === null ? [] : [selected()!]} onValuesChange={values => {
    const next = values[0] ?? null;
    if (props.value === undefined) value.set(next);
    props.onValueChange?.(next);
  }} />;
}

export function MultiSelect(props: ChoicePopupProps & {
  value?: readonly string[]; defaultValue?: readonly string[]; maxVisibleTags?: number;
  selectionSummary?: (count: number) => string; selectAllLabel?: string; onValueChange?: (value: string[]) => void;
}) {
  const value = signal(props.defaultValue ?? []);
  return <ChoicePopup {...props} multiple value={props.value ?? value()} onValuesChange={values => {
    if (props.value === undefined) value.set(values);
    props.onValueChange?.(values);
  }} />;
}

export function Listbox(props: {
  label: string; options: readonly Choice[]; value: readonly string[]; onValueChange: (values: string[]) => void;
  multiple?: boolean; disabled?: boolean; scrollbarVisibility?: "auto" | "hover" | "always" | "hidden";
  empty?: JSX.Element; style?: StyleProp<ViewStyle>; testID?: string;
}) {
  const refs = new Map<string, ViewRef>();
  const enabled = () => props.options.filter(option => !option.disabled);
  const focused = signal("");
  const activeRef = signal<ViewRef | null>(null);
  const keyboardFocus = signal(false);
  const padding = () => sizeToken("overlay.menu.surfacePadding");
  const itemHeight = () => sizeToken("overlay.menu.itemHeight");
  const rowGap = () => sizeToken("overlay.menu.rowGap");
  const height = () => Math.min(sizeToken("overlay.menu.maxBlockSize"),
    2 * padding() + Math.max(1, props.options.length) * itemHeight() + Math.max(0, props.options.length - 1) * rowGap());
  let list: ViewRef | null | undefined;
  const focusEntry = () => enabled().find(option => option.value === focused())?.value
    ?? enabled().find(option => props.value.includes(option.value))?.value ?? enabled()[0]?.value;
  const moveTo = (option: Choice) => {
    focused.set(option.value);
    const view = refs.get(option.value);
    activeRef.set(view ?? null);
    view?.reveal({ vertical: "nearest", animated: false });
  };
  const activate = (option: Choice) => {
    if (props.disabled || option.disabled) return;
    if (!props.multiple) props.onValueChange([option.value]);
    else props.onValueChange(props.value.includes(option.value)
      ? props.value.filter(value => value !== option.value) : [...props.value, option.value]);
  };
  return <View role="listbox" accessibilityLabel={props.label} testID={props.testID} ref={view => { list = view; }}
    accessibilityActiveDescendant={activeRef()} disabled={props.disabled} focusable={!props.disabled && enabled().length > 0}
    onPress={() => list?.focus()}
    onFocus={() => { activeRef.set(refs.get(focusEntry() ?? "") ?? null); keyboardFocus.set(true); }}
    onBlur={() => keyboardFocus.set(false)} focusVisibleStyle={focusPaint(-2)}
    style={[{ minHeight: 0, minWidth: 0, height: height() }, props.style]} captureKeys={["ArrowDown", "ArrowUp", "Home", "End", "Enter", "Space"]}
    onKeyDown={event => {
      const rows = enabled();
      if (props.disabled || rows.length === 0) return;
      const current = rows.findIndex(row => row.value === focusEntry());
      if (event.key === "Enter" || event.key === " " || event.key === "Space") {
        if (current >= 0) activate(rows[current]);
        return;
      }
      const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
        : event.key === "ArrowDown" ? (current + 1) % rows.length
          : event.key === "ArrowUp" ? (current + rows.length - 1) % rows.length : current;
      if (next !== current && next >= 0) moveTo(rows[next]);
    }}>
    <Scroll wheelLineHeight={desktopWheelLineHeight()} scrollbar={props.scrollbarVisibility !== "hidden"} style={{ flex: 1, minHeight: 0, minWidth: 0 }}
      contentStyle={{ gap: rowGap(), padding: padding() }}>
    <If when={props.options.length > 0} else={props.empty}>
      <Each of={props.options} key={option => option.value}>{option => <NativeButton role="option"
        ref={view => {
          const value = option().value;
          if (view) refs.set(value, view); else refs.delete(value);
          if (value === focusEntry()) activeRef.set(view ?? null);
        }}
        accessibilityLabel={option().label} selected={props.value.includes(option().value)}
        disabled={props.disabled || option().disabled} focusable={false}
        onPress={() => { moveTo(option()); list?.focus(); activate(option()); }}
        selectedStyle={{ backgroundColor: token("color.selection.surface") }}
        hoverStyle={{ backgroundColor: token("color.action.quiet.hover") }} disabledStyle={{ opacity: 0.5 }}
        style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-start", minWidth: 0,
          minHeight: itemHeight(), gap: sizeToken("overlay.menu.itemGap"),
          borderRadius: sizeToken("overlay.menu.itemRadius"), paddingHorizontal: sizeToken("overlay.menu.itemPaddingInline"),
          backgroundColor: keyboardFocus() && focusEntry() === option().value ? token("color.action.quiet.hover") : undefined }}>
        {option().leading}<TextLabel size={13} style={{ flexShrink: 1, numberOfLines: 1, textOverflow: "ellipsis" }}>{option().label}</TextLabel>
      </NativeButton>}</Each>
    </If>
    </Scroll>
  </View>;
}

export function NumberInput(props: {
  label: string; value?: number | null; defaultValue?: number | null; min?: number; max?: number; step?: number;
  disabled?: boolean; invalid?: boolean; unit?: string; variant?: "stepper" | "field";
  decrementLabel?: string; incrementLabel?: string; onValueChange?: (value: number | null) => void;
  style?: StyleProp<ViewStyle>; testID?: string;
}) {
  const gripper = { width: 28, alignItems: "center", justifyContent: "center", flexShrink: 0 } as const;
  return <NativeNumberInput accessibilityLabel={props.label} testID={props.testID} value={props.value} defaultValue={props.defaultValue}
    min={props.min} max={props.max} step={props.step} disabled={props.disabled} controlsRight={props.variant !== "stepper"}
    accessibilityState={{ invalid: props.invalid }} onChange={event => props.onValueChange?.(event.value)}
    style={[{ flexDirection: "row", minWidth: 0, minHeight: sizeToken("control.height.sm"), alignItems: "center",
      borderWidth: 1, borderRadius: sizeToken("radius.base"),
      borderColor: token(props.invalid ? "color.status.danger.border" : "color.field.border"), backgroundColor: token("color.field.background"),
      paddingHorizontal: space(2), gap: space(1),
    }, props.style]}
    focusWithinStyle={{ borderColor: token("color.field.borderFocus") }}
    inputStyle={{ flex: 1, minWidth: 0, color: token("color.content.primary"), fontFamily: useAppearance().fontFamily, fontSize: 13 }}
    decrementButtonStyle={gripper} incrementButtonStyle={gripper}
    decrementButton={<View accessibilityLabel={props.decrementLabel}><Glyph paths="minus" size={14} tone="secondary" /></View>}
    incrementButton={<View accessibilityLabel={props.incrementLabel}><Glyph paths="plus" size={14} tone="secondary" /></View>}
    suffix={props.unit ? <TextLabel size={11} tone="secondary">{props.unit}</TextLabel> : undefined} />;
}

export function SearchField(props: InputProps & { clearLabel?: string; shortcut?: string; footer?: JSX.Element;
  onSearch?: (value: string) => void; onClear?: () => void }) {
  const internal = signal(props.defaultValue ?? "");
  const value = () => props.value ?? internal();
  const set = (next: string) => {
    if (props.value === undefined) internal.set(next);
    props.onValueChange?.(next);
  };
  return <View style={{ gap: space(1), minWidth: 0 }}>
    <Input {...props} value={value()} onValueChange={set} onSubmit={() => props.onSearch?.(value())}
      prefix={props.prefix ?? <Glyph paths="search" size={16} tone="muted" />}
      suffix={<View style={{ flexDirection: "row", alignItems: "center", gap: space(1) }}>
        {props.suffix}
        <If when={value() && props.clearLabel && !props.disabled && !props.readonly} else={
          <If when={props.shortcut}>{label => <KeyHint label={label()} />}</If>
        }><Button label={props.clearLabel!} size="xs" variant="quiet"
          style={{ width: 24, paddingHorizontal: 0 }} onPress={() => { set(""); props.onClear?.(); }}>
          <Glyph paths="xmark" size={14} tone="muted" />
        </Button></If>
      </View>} />
    {props.footer}
  </View>;
}

export { SegmentedControl } from "./segmented";

export function FieldGroup(props: { title?: string; description?: string; leading?: JSX.Element; actions?: JSX.Element;
  children: JSX.Element; appearance?: "subtle" | "plain"; fieldSurface?: "raised" | "subtle"; style?: StyleProp<ViewStyle> }) {
  return <View role="group" accessibilityLabel={props.title} style={[{ minWidth: 0, gap: sizeToken("layout.formSection.gap") }, props.style]}>
    <If when={props.title || props.description || props.leading || props.actions}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: sizeToken("layout.formSection.headerGap") }}>
        {props.leading}
        <View style={{ flex: 1, minWidth: 0, gap: sizeToken("layout.formSection.titleDescriptionGap") }}>
          <If when={props.title}>{title => <TextLabel weight="600" heading={2}>{title()}</TextLabel>}</If>
          <If when={props.description}>{text => <TextLabel size={12} tone="secondary">{text()}</TextLabel>}</If>
        </View>
        {props.actions}
      </View>
    </If>
    <View style={{ borderRadius: sizeToken("layout.card.radiusMd"), gap: space(3), padding: props.appearance === "plain" ? 0 : space(4),
      backgroundColor: props.appearance === "plain" ? "transparent" : token(props.fieldSurface === "raised" ? "color.surface.raised" : "color.surface.subtle") }}>
      {props.children}
    </View>
  </View>;
}
