import { Text, View, cleanup, type InputRef, type JSX, type StyleProp, type ViewRef, type ViewStyle } from "nsh";
import { lineBoxHeight, sizeToken, space, textRecipe, token, useAppearance, uiFontWeight } from "./appearance";
import { Button, IconButton } from "./controls";
import { FieldInput, FieldSurface } from "./fieldSurface";
import { Icon, type LibraryIconName } from "./icon";
import { ModalFormContext } from "./modalForm";
import { KeyHint } from "./selection";

const textSize = (value: number) => useAppearance().scaleText?.(value) ?? value;
const textLineHeight = (size: number, leading: number) => Math.round(textSize(size) * leading);

// Keep the native editor around the text line. Mobile browsers otherwise
// redirect taps on adjacent toolbar buttons to a full-height text input.
// Tapping the rest of the field still focuses the editor via FieldSurface.
function editorHeight(lineHeight: number): number {
  return Math.max(sizeToken("control.button.xsHeight"), lineBoxHeight(lineHeight));
}

export type InputSize = "sm" | "md" | "lg";

export interface TextFieldProps {
  surfaceHeight?: number;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (text: string) => void;
  onKeyPress?: (e: { key: string }) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onCompositionChange?: (composing: boolean) => void;
  label?: string;
  hint?: string;
  error?: string;
  placeholder?: string;
  size?: InputSize;
  /** Exact baseline for an editable typography preview. */
  fontSize?: number;
  /** `"soft"` uses a calm borderless filled surface (ideal inside modals). */
  variant?: "default" | "soft";
  leadingIcon?: LibraryIconName;
  trailing?: JSX.Element;
  clearable?: boolean;
  clearLabel: string;
  multiline?: boolean;
  minHeight?: number;
  monospace?: boolean;
  masked?: boolean;
  readonly?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  /** What the field holds, for the phone keyboard and autofill. */
  content?: "email" | "one-time-code" | "number";
  compact?: boolean;
  inputFont?: string;
  accessibilityLabel?: string;
  accessibilityDescription?: string;
  testID?: string;
  inputRef?: InputRef | ((node: InputRef) => void);
  style?: StyleProp<ViewStyle>;
}

/**
 * Canonical rounded text field aligned to `controlHeight`, with calm recessed
 * depth, hairline border, soft accent focus glow, explicit reactive text &
 * placeholder colors, optional leading icon, trailing slot, and clear action.
 */
export function TextField(props: TextFieldProps) {
  // Inside a dialog: report edits, take the first focus, and let Return run the dialog's action.
  const modalForm = ModalFormContext();
  let editor: InputRef | null = null;
  const inset = () => !props.multiline && props.surfaceHeight !== undefined;
  let composing = false;
  const setComposing = (active: boolean) => {
    if (composing === active) return;
    composing = active;
    props.onCompositionChange?.(active);
  };
  cleanup(() => setComposing(false));
  const editable = !props.readonly && !props.disabled;
  const autoFocus = props.autoFocus
    ? (modalForm?.claimAutoFocus(), true)
    : editable && modalForm
      ? modalForm.claimAutoFocus()
      : false;
  const fieldHeight = () => {
    const base = sizeToken("control.height." + (props.size ?? "md"));
    return Math.max(base, props.compact ? 36 : 0, editorHeight(inputLineHeight()) + 2 * sizeToken("border.width.default"));
  };
  const inputFontSize = () => {
    if (props.fontSize !== undefined) return props.fontSize;
    const base = textSize(props.monospace ? sizeToken("type.code.sm.fontSize") : sizeToken("type.label.md.fontSize"));
    return props.compact ? Math.max(16, base) : base;
  };
  const inputLineHeight = () => inputFontSize() * sizeToken(props.monospace ? "type.code.sm.lineHeight" : "type.label.md.lineHeight");
  const placeholderColor = () => token("color.field.placeholder");
  return (
    <View style={[{ gap: space(2), minWidth: 0 }, props.style]}>
      <If when={props.label ?? ""}>
        {labelText => (
          <Text style={{ ...textRecipe("type.label.md"), color: token("color.content.primary") }}>
            {labelText()}
          </Text>
        )}
      </If>
      <FieldSurface appearance={props.variant === "soft" ? "soft" : "field"} disabled={props.disabled} invalid={Boolean(props.error)}
        surfaceHeight={props.multiline ? undefined : props.surfaceHeight}
        onPressPadding={inset() ? () => editor?.focus() : undefined}
        style={{
          height: props.multiline ? undefined : fieldHeight(),
          minHeight: props.multiline ? props.minHeight ?? 84 : fieldHeight(),
          alignItems: props.multiline ? "flex-start" : "center",
          paddingVertical: props.multiline ? space(2) : 0,
        }}
      >
        <If when={props.leadingIcon ?? ""}>
          {iconName => (
            <View style={{ flexShrink: 0, marginTop: props.multiline ? 2 : 0 }}>
              <Icon
                name={iconName() as LibraryIconName}
                size={(props.size ?? "md") === "sm" ? 14 : (props.size ?? "md") === "lg" ? 20 : 16}
                tint={props.disabled ? token("color.content.disabled") : placeholderColor()}
              />
            </View>
          )}
        </If>
        <FieldInput
          ref={node => {
            editor = node;
            if (typeof props.inputRef === "function") props.inputRef(node);
          }}
          testID={props.testID}
          value={props.value}
          placeholder={props.placeholder}
          multiline={props.multiline}
          masked={props.masked}
          readonly={Boolean(props.readonly || props.disabled)}
          disabled={Boolean(props.disabled)}
          autoFocus={autoFocus}
          keyboardType={props.content === "email" ? "email-address" : props.content ? "number-pad" : undefined}
          autoCapitalize={props.content ? "none" : undefined}
          autoCorrect={props.content ? false : undefined}
          autoComplete={props.content === "number" ? undefined : props.content}
          accessibilityLabel={props.accessibilityLabel ?? props.label ?? props.placeholder}
          accessibilityDescription={props.accessibilityDescription}
          onFocus={props.onFocus}
          onBlur={() => {
            setComposing(false);
            props.onBlur?.();
          }}
          onCompositionChange={event => setComposing(event.composing)}
          onChange={e => {
            if (props.disabled) return;
            modalForm?.markEdited();
            props.onChange(e.value);
          }}
          onSubmit={e => {
            if (composing) return;
            if (props.onSubmit) props.onSubmit(e.text);
            else if (!props.multiline && modalForm?.hasSubmit()) modalForm.submit();
          }}
          onKeyPress={props.onKeyPress}
          style={{
            flex: 1,
            minWidth: 0,
            height: props.multiline ? undefined : inset() ? editorHeight(inputLineHeight()) : "100%",
            minHeight: props.multiline
              ? Math.max(48, (props.minHeight ?? 84) - 16)
              : inset() ? undefined : Math.max(24, fieldHeight() - 2),
            color: token(props.disabled ? "color.content.disabled" : "color.content.primary"),
            placeholderColor: placeholderColor(),
            caretColor: token("color.accent.default"),
            fontFamily: props.monospace ? useAppearance().monospace : (props.inputFont ?? useAppearance().fontFamily),
            fontSize: inputFontSize(),
            fontWeight: props.monospace ? sizeToken("type.code.sm.fontWeight") : sizeToken("type.label.md.fontWeight"),
            letterSpacing: props.monospace ? 0 : inputFontSize() * sizeToken("type.label.md.letterSpacing"),
            lineHeight: props.multiline
              ? textLineHeight(props.monospace ? 12 : 13, 1.5)
              : inputLineHeight(),
          }}
        />
        <If
          when={Boolean(
            props.clearable && props.value.length > 0 && !props.readonly && !props.disabled,
          )}
        >
          <IconButton
            name="close"
            size="xs"
            iconSize={11}
            label={props.clearLabel}
            tooltip={props.clearLabel}
            onPress={() => props.onChange("")}
            boxSize={20}
          />
        </If>
        <If when={Boolean(props.trailing)}>
          <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 4 }}>
            {props.trailing}
          </View>
        </If>
      </FieldSurface>
      <If when={props.error ?? ""}>
        {errText => (
          <Text
            style={{ ...textRecipe("type.body.xs"), color: token("color.status.danger.content") }}
          >
            {errText()}
          </Text>
        )}
      </If>
      <If when={!props.error && (props.hint ?? "") ? props.hint! : ""}>
        {hintText => (
          <Text
            style={{ ...textRecipe("type.body.xs"), color: token("color.content.muted") }}
          >
            {hintText()}
          </Text>
        )}
      </If>
    </View>
  );
}

export interface SearchInputProps {
  surfaceHeight?: number;
  searchLabel: string;
  searchPlaceholder: string;
  testID?: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (text: string) => void;
  onKeyPress?: (e: { key: string }) => void;
  onClear?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onCompositionChange?: (composing: boolean) => void;
  placeholder?: string;
  shortcut?: string;
  countLabel?: string;
  clearLabel: string;
  clearTestID?: string;
  clearVariant?: "icon" | "text";
  trailing?: JSX.Element;
  trailingAction?: JSX.Element;
  footer?: JSX.Element;
  leadingIcon?: LibraryIconName | false;
  size?: InputSize;
  variant?: "default" | "embedded" | "panel";
  pill?: boolean;
  compact?: boolean;
  inputFont?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  readonly?: boolean;
  invalid?: boolean;
  accessibilityLabel?: string;
  accessibilityExpanded?: boolean;
  accessibilityActiveDescendant?: ViewRef | null;
  inputRef?: InputRef | ((node: InputRef) => void);
  style?: StyleProp<ViewStyle>;
}

/** A search field that can paint its own surface or share its container's surface. */
export function SearchInput(props: SearchInputProps) {
  let editor: InputRef | null = null;
  let composing = false;
  const setComposing = (active: boolean) => {
    if (composing === active) return;
    composing = active;
    props.onCompositionChange?.(active);
  };
  cleanup(() => setComposing(false));
  const panel = () => props.variant === "panel";
  const embedded = () => props.variant === "embedded";
  const bare = () => embedded() || panel();
  const size = () => props.size ?? "sm";
  const placeholderColor = () => token("color.field.placeholder");
  const clear = () => props.onClear ? props.onClear() : props.onChange("");
  const fieldHeight = () => {
    const base = sizeToken("control.height." + size());
    return Math.max(base, props.compact ? 36 : 0, editorHeight(inputLineHeight()) + 2 * sizeToken("border.width.default"));
  };
  const inputFontSize = () => {
    const base = textSize(sizeToken("type.label.md.fontSize"));
    return props.compact ? Math.max(16, base) : base;
  };
  const inputLineHeight = () => inputFontSize() * sizeToken("type.label.md.lineHeight");
  const clearSize = () => props.compact ? fieldHeight() : sizeToken("control.iconButton.xsSize");
  const row = (isPanel: boolean) => (
    <FieldSurface appearance={bare() ? "embedded" : "field"} shape={(props.pill ?? true) ? "pill" : "field"}
      surfaceHeight={props.surfaceHeight}
      onPressPadding={props.surfaceHeight ? () => editor?.focus() : undefined}
      disabled={props.disabled} invalid={props.invalid}
      testID={isPanel ? undefined : props.testID}
      style={[
        {
          height: fieldHeight(),
          minHeight: fieldHeight(),
          gap: space(1),
          paddingLeft: embedded() ? 0 : space(3),
          paddingRight: embedded() ? 0 : props.value.length > 0 || props.trailingAction
            ? Math.max(0, (fieldHeight() - clearSize()) / 2)
            : space(3),
          paddingVertical: 0,
        },
        isPanel ? undefined : props.style,
      ]}
    >
      <If when={props.leadingIcon !== false}>
        <Icon
          name={props.leadingIcon || "search"}
          size={size() === "lg" ? 20 : size() === "sm" ? 14 : 16}
          tint={props.disabled ? token("color.content.disabled") : placeholderColor()}
        />
      </If>
      <FieldInput
        ref={node => {
          editor = node;
          if (typeof props.inputRef === "function") props.inputRef(node);
        }}
        value={props.value}
        placeholder={props.placeholder ?? props.searchPlaceholder}
        autoFocus={props.autoFocus && !props.disabled}
        disabled={props.disabled}
        readonly={props.readonly || props.disabled}
        role={props.accessibilityExpanded === undefined ? undefined : "combobox"}
        accessibilityLabel={props.accessibilityLabel ?? props.placeholder ?? props.searchLabel}
        accessibilityState={props.accessibilityExpanded === undefined ? undefined : { expanded: props.accessibilityExpanded }}
        accessibilityActiveDescendant={props.accessibilityActiveDescendant}
        onChange={e => {
          if (!props.disabled && !props.readonly) props.onChange(e.value);
        }}
        submitBehavior={props.onSubmit ? "submit" : undefined}
        onSubmit={e => {
          if (!composing && !props.disabled) props.onSubmit?.(e.text);
        }}
        onKeyPress={props.onKeyPress}
        onFocus={props.onFocus}
        onBlur={() => {
          setComposing(false);
          props.onBlur?.();
        }}
        onCompositionChange={event => setComposing(event.composing)}
        style={{
          flex: 1,
          minWidth: 0,
          height: props.surfaceHeight ? editorHeight(inputLineHeight()) : "100%",
          minHeight: props.surfaceHeight ? undefined : Math.max(24, fieldHeight() - 2),
          color: token(props.disabled ? "color.content.disabled" : "color.content.primary"),
          placeholderColor: placeholderColor(),
          caretColor: token("color.accent.default"),
          fontFamily: (props.inputFont ?? useAppearance().fontFamily),
          fontSize: inputFontSize(),
          fontWeight: sizeToken("type.label.md.fontWeight"),
          lineHeight: inputLineHeight(),
          letterSpacing: inputFontSize() * sizeToken("type.label.md.letterSpacing"),
        }}
      />
      {props.trailing}
      <If when={props.countLabel ?? ""}>
        {count => (
          <Text
            style={{
              flexShrink: 0,
              color: token("color.content.muted"),
              fontSize: textSize(11),
              fontWeight: uiFontWeight("500"),
              fontVariant: ["tabular-nums"],
              lineHeight: textLineHeight(11, 1.3),
            }}
          >
            {count()}
          </Text>
        )}
      </If>
      <If when={props.value.length === 0 && (props.shortcut ?? "") ? props.shortcut! : ""}>
        {keys => <KeyHint label={keys()} />}
      </If>
      {props.trailingAction}
      <If when={props.value.length > 0}>
        <If when={props.clearVariant === "text"} else={
          <IconButton name="close" size="xs" boxSize={clearSize()} iconSize={props.compact ? 14 : undefined}
            disabled={props.disabled || props.readonly}
            testID={props.clearTestID} label={props.clearLabel} tooltip={props.clearLabel} onPress={clear} />
        }>
          <Button variant="ghost" size="xs" label={props.clearLabel} testID={props.clearTestID}
            disabled={props.disabled || props.readonly} onPress={clear} />
        </If>
      </If>
    </FieldSurface>
  );
  return (
    <If when={panel()} else={row(false)}>
      <FieldSurface appearance="panel" testID={props.testID} style={props.style} disabled={props.disabled} invalid={props.invalid}>
        {row(true)}
        {props.footer}
      </FieldSurface>
    </If>
  );
}
