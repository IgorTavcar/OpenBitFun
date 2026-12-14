import {
  Scroll, Text, View, cleanup, computed, effect, keymap, signal, untracked,
  type Align, type InputRef, type KeyEvent, type Placement, type StyleProp, type ViewProps, type ViewRef, type ViewStyle,
} from "nsh";
import { ListRowContent, listRowHoverBg, menuSurfaceStyle, popoverWidth } from "./anchoredMenu";
import { focusPaint, sizeToken, space, textRecipe, token, useAppearance } from "./appearance";
import { SelectTrigger } from "./controls";
import { FieldInput } from "./fieldSurface";
import { useFieldSurface } from "./formLayout";
import { Icon, type LibraryIconName } from "./icon";
import { ListboxEmpty, ListboxGroup, ListboxOption, MenuSeparator } from "./menu";
import {
  MOTION_DURATION, MOTION_EASE_DRAWER_BEZIER, MOTION_EASE_STANDARD, SlidingRowHighlight,
  motionReduced, paintTransition, popoverOrigin, popupMenuTransform, pressTransition, tactileActiveStyle,
} from "./motion";
import { registerEscapeDismiss } from "./overlayStack";
import { bindPickerNavigation } from "./pickerNavigation";
import { PopupOverlay, PopupPresence, usePopupOpen, usePopupProgress } from "./popupPresence";

const menuSize = (name: string) => sizeToken("overlay.menu." + name);
const textSize = (size: number) => useAppearance().scaleText?.(size) ?? size;

export interface SelectDropdownOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  icon?: LibraryIconName;
  disabled?: boolean;
  /** Draws a hairline above this option, e.g. to set an action ("New…") apart from values. */
  separator?: boolean;
  accessibilityLabel?: string;
}

export type SelectDropdownVariant = "default" | "ghost";
export type SelectDropdownSize = "sm" | "md" | "lg";

export interface SelectDropdownProps<T extends string = string> {
  options: ReadonlyArray<SelectDropdownOption<T>>;
  value: T | null | undefined;
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyLabel?: string;
  variant?: SelectDropdownVariant;
  size?: SelectDropdownSize;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityDescription?: string;
  testID?: string;
  minWidth?: number;
  maxWidth?: number;
  /** Stretch trigger horizontally to fill its parent container (e.g. a `ConfigRow` rail). */
  fullWidth?: boolean;
  placement?: Placement;
  align?: Align;
  style?: StyleProp<ViewStyle>;
  compactItemHeight?: number;
  surfaceHeight?: number;
  instantMotion?: boolean;
  disabledOpacity?: number;
  hitSlop?: ViewProps["hitSlop"];
  inputFont?: string;
  labels: { selection: string; filter: string; filterPlaceholder: string; empty: string };
  onChange: (value: T) => void;
}

function SelectPopoverSurface<T extends string>(props: Pick<SelectDropdownProps<T>,
  "compactItemHeight" | "instantMotion" | "inputFont" | "labels"> & {
  options: ReadonlyArray<SelectDropdownOption<T>>;
  value: T | null | undefined;
  placement: Placement;
  align: Align;
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyLabel?: string;
  maxHeight: number;
  query: string;
  onQueryChange: (q: string) => void;
  onSelect: (value: T) => void;
  onClose: () => void;
  listRef: (node: ViewRef | null) => void;
  onActiveOption: (node: ViewRef | null) => void;
}) {
  const popupProgress = usePopupProgress();
  const open = usePopupOpen();
  let searchInput: InputRef | undefined;
  const queryFocused = signal(false);
  const composing = signal(false);
  effect(() => open() ? registerEscapeDismiss(props.onClose) : undefined);

  const enabledOptions = () => props.options.filter(option => !option.disabled);
  const startValue = (options: readonly SelectDropdownOption<T>[]) =>
    options.find(option => option.value === props.value)?.value ?? options[0]?.value ?? null;
  const highlighted = signal<T | null>(startValue(enabledOptions()));
  const activeOption = signal<ViewRef | null>(null);
  const rowRefs = new Map<string, ViewRef>();
  const rowMetrics = signal<Record<string, { wrapY: number; itemY: number; height: number }>>({});
  const updateRowMetric = (value: string, patch: Partial<{ wrapY: number; itemY: number; height: number }>) => {
    rowMetrics.update(current => {
      const prev = current[value] ?? { wrapY: 0, itemY: 0, height: 0 };
      const next = { ...prev, ...patch };
      if (prev.wrapY === next.wrapY && prev.itemY === next.itemY && prev.height === next.height) return current;
      return { ...current, [value]: next };
    });
  };
  const activeHighlightRect = computed<{ y: number; height: number } | null>(() => {
    const val = highlighted();
    if (!val) return null;
    const option = props.options.find(item => item.value === val && !item.disabled);
    if (!option) return null;
    const metric = rowMetrics()[val];
    if (!metric || metric.height <= 0) return null;
    return { y: metric.wrapY + metric.itemY, height: metric.height };
  });
  const highlight = (value: T | null, reveal = false) => {
    highlighted.set(value);
    const node = value === null ? null : rowRefs.get(value) ?? null;
    activeOption.set(node);
    props.onActiveOption(node);
    if (reveal) node?.reveal({ vertical: "nearest", animated: false });
  };
  let lastQuery = props.query;
  effect(() => {
    const query = props.query;
    const options = enabledOptions();
    untracked(() => {
      // A new filter starts at its first match; the list it opened with keeps the current value.
      if (query !== lastQuery) {
        lastQuery = query;
        highlight(options[0]?.value ?? null);
      } else if (!options.some(option => option.value === highlighted())) {
        highlight(startValue(options));
      }
    });
  });

  const moveHighlight = (step: 1 | -1) => {
    const options = enabledOptions();
    if (!options.length) return;
    const current = options.findIndex(option => option.value === highlighted());
    const from = current < 0 && step < 0 ? 0 : current;
    const next = options[(from + step + options.length) % options.length];
    highlight(next.value, true);
  };
  const pickHighlighted = () => {
    const options = enabledOptions();
    const option = options.find(candidate => candidate.value === highlighted()) ?? options[0];
    if (option) props.onSelect(option.value);
  };
  effect(() => {
    if (!open()) return;
    untracked(() => highlight(startValue(enabledOptions())));
    searchInput?.focus();
  });
  const arrows = { down: () => moveHighlight(1), up: () => moveHighlight(-1) };
  bindPickerNavigation(queryFocused, composing, () => open() && enabledOptions().length > 0, arrows);
  effect(() => {
    if (!open()) return;
    if (props.searchable) {
      if (!queryFocused() || composing()) return;
      // Re-anchor tab navigation before the portalled input is removed.
      return keymap.bind({ tab: props.onClose, "shift+tab": props.onClose },
        { when: "always", overFocused: true, passThrough: true });
    }
    cleanup(keymap.bind(arrows, { when: "notEditing", repeat: true, forFocus: true }));
    return keymap.bind({
      home: () => highlight(enabledOptions()[0]?.value ?? null, true),
      end: () => highlight(enabledOptions().at(-1)?.value ?? null, true),
      enter: pickHighlighted,
      space: pickHighlighted,
    }, { when: "notEditing", forFocus: true });
  });

  const listMaxHeight = () =>
    Math.max(96, props.maxHeight - (props.searchable ? 56 : 12));

  return (
    <View
      style={[
        {
          ...menuSurfaceStyle(),
          ...popoverWidth(),
          maxHeight: props.maxHeight,
          padding: menuSize("surfacePadding"),
          transformOrigin: popoverOrigin(props.placement, props.align),
          transform: popupMenuTransform(popupProgress, props.placement),
          gap: 6,
        },
      ]}
    >
      <If when={Boolean(props.searchable)}>
        <View
          style={{
            boxSizing: "border-box",
            height: props.compactItemHeight ? 36 : sizeToken("control.height.sm"),
            minHeight: props.compactItemHeight ? 36 : sizeToken("control.height.sm"),
            flexShrink: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: space(1) * 1.5,
            paddingHorizontal: space(2),
            paddingVertical: 0,
            borderRadius: sizeToken("radius.md"),
            borderCurve: "continuous",
            borderWidth: 1,
            borderColor: token("color.border.default"),
            backgroundColor: token("color.field.background"),
            ...paintTransition(MOTION_DURATION.fast),
          }}
          focusWithinStyle={{
            borderColor: token("color.field.borderFocus"),
            boxShadow: `0 0 0 2px ${token("color.accent.surfaceSubtle")}`,
          }}
        >
          <Icon name="search" size={13} tint={token("color.field.placeholder")} />
          <FieldInput
            ref={node => { searchInput = node; node?.focus(); }}
            value={props.query}
            placeholder={props.searchPlaceholder ?? props.labels.filterPlaceholder}
            accessibilityLabel={props.searchPlaceholder ?? props.labels.filter}
            accessibilityActiveDescendant={activeOption()}
            style={{
              flex: 1,
              minWidth: 0,
              height: "100%",
              minHeight: props.compactItemHeight ? 34 : sizeToken("control.height.sm") - 2,
              color: token("color.content.primary"),
              placeholderColor: token("color.field.placeholder"),
              caretColor: token("color.accent.default"),
              fontFamily: props.inputFont ?? useAppearance().fontFamily,
              fontSize: props.compactItemHeight ? Math.max(16, textSize(14)) : textSize(12),
            }}
            onChange={e => props.onQueryChange(e.value)}
            onFocus={() => queryFocused.set(true)}
            onBlur={() => { queryFocused.set(false); composing.set(false); }}
            onCompositionChange={event => composing.set(event.composing)}
            onSubmit={() => { if (!composing()) pickHighlighted(); }}
            onKeyPress={e => {
              if (e.key === "Escape") props.onClose();
            }}
          />
        </View>
      </If>
      <Scroll
        ref={node => {
          if (typeof props.listRef === "function") props.listRef(node);
        }}
        role="listbox"
        smoothWheel
        style={{ flexShrink: 1, minHeight: 0, maxHeight: listMaxHeight() }}
        scrollbar={true}
      >
        <View style={{ position: "relative", gap: menuSize("rowGap") }}>
          <SlidingRowHighlight
            activeRect={activeHighlightRect}
            instant={props.instantMotion}
            backgroundColor={listRowHoverBg}
            radius={menuSize("itemRadius")}
          />
          <Each of={props.options} key={opt => opt.value}>
            {opt => (
              <ListboxGroup style={{ gap: menuSize("rowGap") }}
                onLayout={event => updateRowMetric(opt().value, { wrapY: event.bounds.origin.y })}>
                <If when={opt().separator}><MenuSeparator style={{ marginVertical: space(1), marginHorizontal: space(1) * 1.5 }} /></If>
                <ListboxOption
                  ref={el => {
                    if (el) rowRefs.set(opt().value, el);
                    else rowRefs.delete(opt().value);
                    if (opt().value === highlighted()) {
                      activeOption.set(el);
                      props.onActiveOption(el);
                    }
                  }}
                  onLayout={event =>
                    updateRowMetric(opt().value, {
                      itemY: event.bounds.origin.y,
                      height: event.bounds.size.height,
                    })}
                  onMouseEnter={() => {
                    if (!opt().disabled) highlight(opt().value);
                  }}
                  focusable={false}
                  hoverable={false}
                  disabled={opt().disabled}
                  label={opt().accessibilityLabel ?? opt().label}
                  selected={opt().value === props.value}
                  onPress={() => {
                    if (opt().disabled) return;
                    props.onSelect(opt().value);
                  }}
                  style={{
                    minHeight: props.compactItemHeight ?? menuSize("itemHeight"),
                    flexDirection: "row",
                    alignItems: "center",
                    paddingHorizontal: menuSize("itemPaddingInline"),
                    paddingVertical: space(1),
                    borderRadius: menuSize("itemRadius"),
                    borderCurve: "continuous",
                    backgroundColor:
                      highlighted() === opt().value && !activeHighlightRect()
                        ? listRowHoverBg()
                        : "transparent",
                    cursor: opt().disabled ? "not-allowed" : "pointer",
                    userSelect: "none",
                    ...pressTransition(MOTION_DURATION.fast),
                  }}
                  activeStyle={tactileActiveStyle(0.985, {
                    backgroundColor: token("color.action.neutral.surfaceHover"),
                  })}
                  focusVisibleStyle={focusPaint(-1)}
                >
                  <ListRowContent
                    icon={opt().icon}
                    iconColor={token("color.content.secondary")}
                    title={opt().label}
                    titleWeight={opt().value === props.value ? "500" : "400"}
                    subtitle={opt().description}
                    trailing={
                      opt().value === props.value ? (
                        <Icon name="check" size={13} tint={token("color.accent.default")} />
                      ) : undefined
                    }
                  />
                </ListboxOption>
              </ListboxGroup>
            )}
          </Each>
          <If when={props.options.length === 0}>
            <ListboxEmpty label={props.emptyLabel ?? props.labels.empty} />
          </If>
        </View>
      </Scroll>
    </View>
  );
}

export function SelectDropdown<T extends string = string>(props: SelectDropdownProps<T>) {
  const open = signal(false);
  const query = signal("");
  const anchorRef = signal<ViewRef | null>(null);
  const listRef = signal<ViewRef | null>(null);
  const activeOption = signal<ViewRef | null>(null);
  const effectivePlacement = signal<Placement | null>(null);
  const availableHeight = signal<number | null>(null);
  const ghost = () => props.variant === "ghost";
  const ambient = () => !ghost() && useFieldSurface() === "ambient";
  const placeholderColor = () => token("color.field.placeholder");
  const selectedOption = () => props.options.find(opt => opt.value === props.value);

  const selectedLabel = () => selectedOption()?.label ?? props.placeholder ?? props.labels.selection;

  const visibleOptions = () => {
    const needle = query().trim().toLowerCase();
    if (!needle) return props.options;
    return props.options.filter(
      opt =>
        opt.label.toLowerCase().includes(needle) ||
        (opt.description ?? "").toLowerCase().includes(needle),
    );
  };

  const openMenu = () => {
    query.set("");
    effectivePlacement.set(null);
    availableHeight.set(null);
    open.set(true);
  };
  const closeMenu = (restoreFocus: boolean) => {
    if (!open()) return;
    open.set(false);
    if (restoreFocus) anchorRef()?.focus();
  };

  effect(() => {
    if (props.disabled) untracked(() => closeMenu(false));
  });

  const onTriggerKey = ({ key, modifiers, defaultPrevented }: KeyEvent) => {
    if (props.disabled || open() || modifiers.alt || modifiers.control || modifiers.platform) return;
    if (key === "ArrowDown" || key === "ArrowUp") {
      openMenu();
      return;
    }
    const edge = key === "Home" || key === "End";
    const printable = !defaultPrevented && key.length === 1 && key.trim();
    if (!edge && !printable) return;
    const options = props.options.filter(option => !option.disabled);
    let match: SelectDropdownOption<T> | undefined;
    if (edge) {
      match = key === "Home" ? options[0] : options.at(-1);
    } else {
      const next = options.findIndex(option => option.value === props.value) + 1;
      const prefix = key.toLowerCase();
      match = [...options.slice(next), ...options.slice(0, next)]
        .find(option => option.label.trimStart().toLowerCase().startsWith(prefix));
    }
    if (match && match.value !== props.value) props.onChange(match.value);
  };

  const resolvedMinWidth = (): number | undefined => {
    if (props.minWidth !== undefined) return props.minWidth;
    if ((props.variant ?? "default") === "ghost") return 0;
    if (props.maxWidth !== undefined) return Math.min(160, props.maxWidth);
    return 160;
  };

  const resolvedMaxHeight = (): number => {
    const avail = availableHeight();
    if (avail && avail > 0) return Math.max(120, Math.min(340, Math.floor(avail - 4)));
    return 340;
  };

  return (
    <View
      onFocusOut={() => { if (!props.searchable) closeMenu(false); }}
      style={[
        {
          flex: props.fullWidth ? 1 : undefined,
          width: props.fullWidth ? "100%" : undefined,
          minWidth: props.fullWidth ? 0 : resolvedMinWidth(),
          maxWidth: props.maxWidth ?? "100%",
          flexShrink: 1,
        },
        props.style,
      ]}
    >
      <SelectTrigger
        surfaceHeight={props.surfaceHeight}
        triggerRef={el => anchorRef.set(el)} open={open()} ghost={ghost()} height={sizeToken("control.height." + (props.size ?? "md"))}
        role="combobox"
        testID={props.testID}
        disabled={props.disabled}
        focusable={!props.disabled}
        captureKeys={props.disabled || open() ? "none" : ["up", "down", "home", "end"]}
        onKeyDown={onTriggerKey}
        hitSlop={props.hitSlop}
        accessibilityLabel={props.accessibilityLabel}
        accessibilityDescription={props.accessibilityDescription}
        accessibilityControls={open() ? listRef() : null}
        accessibilityActiveDescendant={open() && !props.searchable ? activeOption() : null}
        accessibilityState={{
          expanded: open(),
          disabled: Boolean(props.disabled),
        }}
        onPress={() => {
          if (props.disabled) return;
          if (open()) closeMenu(true);
          else {
            if (!props.searchable) anchorRef()?.focus();
            openMenu();
          }
        }}
        style={{
          borderColor: ghost() ? open() ? token("color.border.default") : "transparent"
            : token(open() ? "color.field.borderHover" : "color.field.border"),
          backgroundColor: ambient() ? "transparent"
            : ghost() ? open() ? token("color.surface.subtle") : "transparent" : token("color.field.background"),
          gap: ghost() || props.surfaceHeight ? space(1) : space(2),
          ...(props.surfaceHeight ? { paddingHorizontal: space(2) } : {}),
          ...pressTransition(MOTION_DURATION.fast),
        }}
        hoverStyle={props.disabled ? undefined : {
          borderColor: ghost() ? open() ? token("color.border.default") : "transparent" : token("color.field.borderHover"),
          backgroundColor: ambient() ? "transparent"
            : token(ghost() ? "color.surface.subtle" : "color.field.backgroundHover"),
        }}
        activeStyle={tactileActiveStyle(0.98)}
        focusVisibleStyle={focusPaint()}
        disabledStyle={{ opacity: props.disabledOpacity ?? 0.48 }}
      >
        <Text
          style={{
            ...textRecipe("type.label.md"),
            color: props.disabled ? token("color.content.disabled")
              : selectedOption() ? token("color.content.primary") : placeholderColor(),
            flexGrow: ghost() ? 0 : 1,
            flexBasis: ghost() || props.surfaceHeight ? "auto" : 0,
            flexShrink: 1,
            minWidth: 0,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {selectedLabel()}
        </Text>
        <View
          style={{
            flexShrink: 0,
            transform: [{ rotate: open() ? "180deg" : "0deg" }],
            transitionProperty: motionReduced() ? "none" : "transform",
            transitionDuration: motionReduced() ? 0 : MOTION_DURATION.fast,
            transitionTimingFunction: MOTION_EASE_STANDARD,
          }}
        >
          <Icon
            name="chevron-down"
            size={sizeToken("control.icon.sizeSm")}
            tint={placeholderColor()}
          />
        </View>
      </SelectTrigger>

      <PopupPresence
        when={open() && anchorRef() !== null}
        enterDuration={props.compactItemHeight ? MOTION_DURATION.menuInMobile : MOTION_DURATION.menuIn}
        exitDuration={MOTION_DURATION.menuOut}
        easing={MOTION_EASE_DRAWER_BEZIER}
      >
        <PopupOverlay
          opaqueSurface
          anchor={anchorRef()}
          placement={props.placement ?? "bottom"}
          align={props.align ?? "start"}
          offset={4}
          margin={8}
          onPosition={pos => {
            effectivePlacement.set(pos.placement);
            availableHeight.set(pos.available.height);
          }}
          onPressOutside={() => closeMenu(false)}
          onCancel={() => closeMenu(true)}
        >
          <SelectPopoverSurface
            labels={props.labels}
            compactItemHeight={props.compactItemHeight}
            instantMotion={props.instantMotion}
            inputFont={props.inputFont}
            options={visibleOptions()}
            value={props.value}
            placement={effectivePlacement() ?? props.placement ?? "bottom"}
            align={props.align ?? "start"}
            searchable={props.searchable}
            searchPlaceholder={props.searchPlaceholder}
            emptyLabel={props.emptyLabel}
            maxHeight={resolvedMaxHeight()}
            query={query()}
            listRef={listRef.set}
            onActiveOption={activeOption.set}
            onQueryChange={q => query.set(q)}
            onSelect={val => {
              closeMenu(true);
              if (!props.disabled) props.onChange(val);
            }}
            onClose={() => closeMenu(true)}
          />
        </PopupOverlay>
      </PopupPresence>
    </View>
  );
}
