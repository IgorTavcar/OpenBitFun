// Shared controls for the Library and Routines.
// Every Library tab, sub-view, card, inset row, detail page, and modal form
// composes these primitives so heights (32 px toolbar / 40 px modal fields),
// corner radii (8 px controls / 12 px cards & groups), section counts, and
// interaction feedback stay 100% unified across tabs.

import { computed, context, signal, Text, View, type JSX, type StyleProp, type ViewRef, type ViewStyle } from "nsh";
import { ScrollArea } from "../../../../design-system/packages/nsh-ui/src/content";
import { DesignSystemProvider } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { ActionCard } from "../../../../design-system/packages/nsh-ui/src/actions";
import { SelectTrigger } from "../../../../design-system/packages/nsh-ui/src/controls";
import { fleetActive } from "../bridge";
import { fleetDeviceById, fleetDevices } from "../fleetStore";
import type { FleetDevice } from "../fleetTypes";
import { formatRelativeTime } from "../format";
import { tr } from "../i18n";
import { deviceContext, selectDeviceContext } from "../state";
import {
  compactLayout,
  componentWorkbenchAppearance,
  controlHeight,
  layout,
  palette,
  radii,
  space,
  textLineHeight,
  textSize,
  textStyle,
  touchSlop,
  uiFontWeight,
} from "../theme";
import { deviceException, deviceGlyphIcon } from "../ui/fleet";
import type { IconName } from "../ui/icons";
import { MOTION_DURATION, pressTransition, tactileActiveStyle } from "../ui/motion";
import { DropdownMenu, FloatingNotice, type DropdownMenuItem } from "../ui/overlays";
import { Button, IconButton, ToggleSwitch, focusRingStyle, type ButtonVariant } from "../ui/primitives";
import { SceneCaptionInset } from "../ui/titleBar";
import { studioCompact, studioGutter } from "../ui/studio";

const NON_RUNTIME_HOST_KINDS = new Set(["cloud", "mobile", "phone", "browser", "web"]);

/**
 * Runtime devices the Library can look at: includes this local desktop
 * (`isClientDevice: true`) and remote desktop/CLI/container runtimes, while
 * excluding the cloud control-plane node and frontend-only phones/browsers.
 */
function scopeDevices(): FleetDevice[] {
  return fleetDevices().filter(device => !NON_RUNTIME_HOST_KINDS.has(device.hostKind.toLowerCase()));
}

function scopeMenuItems(): DropdownMenuItem[] {
  const current = deviceContext();
  return scopeDevices().map(device => ({
    id: `library-scope-${device.deviceId}`,
    label: device.name,
    icon: deviceGlyphIcon(device.hostKind),
    active: device.deviceId === current,
    disabled: device.state === "offline" || device.state === "unreachable",
    trailingHint: device.state === "update_required" ? tr("state.updateNeeded") : undefined,
    accessibilityLabel: `library-scope-${device.deviceId}`,
    onSelect: () => void selectDeviceContext(device.deviceId),
  }));
}

/**
 * "On {device}": the device whose library is shown. With the fleet layer it
 * opens a menu of the account's runtime devices (offline ones listed but
 * disabled); without it, this device and no menu.
 */
export function LibraryScopeChip() {
  const open = signal(false);
  const anchor = signal<ViewRef | null>(null);
  const current = () => fleetDeviceById(deviceContext());
  const label = () => {
    const name = current()?.name;
    return name ? tr("library.on", { device: name }) : tr("library.thisDevice");
  };
  const menuEnabled = () => fleetActive() && scopeDevices().length > 0;

  return (
    <View ref={el => anchor.set(el)} style={{ flexShrink: 1, minWidth: 0 }}>
      <DesignSystemProvider appearance={componentWorkbenchAppearance()}>
        <SelectTrigger
          raised
          label={label()}
          leadingIcon={deviceGlyphIcon(current()?.hostKind ?? "laptop")}
          touch={compactLayout()}
          accessibilityLabel="library-scope-chip"
          open={open()}
          hitSlop={menuEnabled() ? touchSlop(compactLayout() ? layout.touchTarget : controlHeight.sm) : undefined}
          onPress={menuEnabled() ? () => open.update(value => !value) : undefined}
        />
      </DesignSystemProvider>
      <DropdownMenu
        open={open()}
        anchor={anchor()}
        placement="bottom"
        align="end"
        items={scopeMenuItems()}
        onClose={() => open.set(false)}
      />
    </View>
  );
}

function scopeOfflineNotice(): string {
  if (!fleetActive()) return "";
  const current = fleetDeviceById(deviceContext());
  if (!current || deviceException(current.state) !== "offline") return "";
  if (current.state === "unreachable") return tr("device.unreachable");
  return tr("device.offline", { ago: formatRelativeTime(current.asOfMs) });
}

/** The phone shell already shows the title and device above the scene. */
export function DevicePageHeader(props: { title: string; children?: JSX.Element }) {
  const captionInset = SceneCaptionInset();
  return (
    <View style={{
      ...libraryColumnStyle(),
      paddingTop: compactLayout() ? 0 : captionInset() > 0 ? space.sm : studioCompact() ? layout.phonePagePaddingTop : space.xxl,
      gap: space.lg,
      flexShrink: 0,
    }}>
      <If when={!compactLayout()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, minWidth: 0 }}>
          <Text role="header" style={{ ...textStyle("pageTitle"), flex: 1, minWidth: 0, numberOfLines: 1 }}>
            {props.title}
          </Text>
          <LibraryScopeChip />
        </View>
      </If>
      {props.children}
      <If when={scopeOfflineNotice()}>
        {notice => <FloatingNotice tone="warning" message={notice()} />}
      </If>
    </View>
  );
}

/** True while Spaces is presenting a full-page detail/listing/app view (hides the Library tab header). */
export const spaceDetailHeaderHidden = signal(false);

/** All Library tabs share the exact 720 px page column width so tab switches never jump horizontally. */
export const LIBRARY_GALLERY_WIDTH = layout.pageWidth;

/** Page gutter: 32, 16 on a phone-sized scene. */
export function libraryGutter(): number {
  return studioGutter();
}

/** Touch-target dimensions for Library controls when in compact/phone layout. */
export function libraryTouchStyle(square = false): ViewStyle | undefined {
  if (!compactLayout()) return undefined;
  return square
    ? {
        width: layout.touchTarget,
        height: layout.touchTarget,
        minWidth: layout.touchTarget,
        minHeight: layout.touchTarget,
      }
    : {
        height: layout.touchTarget,
        minHeight: layout.touchTarget,
      };
}

/** The centred 720 px page column plus its gutters (kept uniform across all Library tabs). */
export function libraryColumnStyle(_wide = false): ViewStyle {
  const gutter = libraryGutter();
  return {
    width: "100%",
    minWidth: 0,
    maxWidth: layout.pageWidth + gutter * 2,
    alignSelf: "center",
    paddingHorizontal: gutter,
  };
}

/** The phone toolbar and fields already have vertical space inside their targets. */
export function libraryBodyStyle(wide = false): ViewStyle {
  return {
    ...libraryColumnStyle(wide),
    flexDirection: "column",
    paddingBottom: space.x5l,
    gap: compactLayout() ? space.sm : space.xxl,
  };
}

const phoneToolbar = context(false);

/** On phones the actions stay within reach while long localized tab sets scroll. */
export function LibraryToolbar(props: {
  leading?: JSX.Element;
  primary?: JSX.Element;
  /** Use the remaining width for a search field instead of scrolling tabs. */
  fillLeading?: boolean;
  wide?: boolean;
  accessibilityLabel?: string;
}) {
  // Read the slot once so measuring its presence never creates duplicate controls.
  const leading = computed(() => props.leading);
  const scrollLeading = () => compactLayout() && !props.fillLeading && leading() != null;
  return (
    <View
      accessibilityLabel={props.accessibilityLabel}
      style={{
        ...libraryColumnStyle(props.wide),
        // The tabs and icon targets each include their own inner gutter.
        ...(scrollLeading() ? { paddingHorizontal: space.sm } : {}),
        paddingVertical: compactLayout() ? 0 : space.md,
        flexDirection: "row",
        alignItems: "center",
        flexWrap: compactLayout() ? "nowrap" : "wrap",
        justifyContent: "space-between",
        paddingBottom: compactLayout() && props.fillLeading ? space.sm : undefined,
        gap: compactLayout() ? space.xs : space.sm,
      }}
    >
      <If when={scrollLeading()} else={leading()}>
        <ScrollArea orientation="horizontal" scrollbarVisibility="hidden" edgeFade edgeColor={palette().canvas}
          style={{ flex: 1, minWidth: 0 }} contentStyle={{ flexDirection: "row", alignItems: "center" }}>
          {leading()}
        </ScrollArea>
      </If>
      <If when={Boolean(props.primary)}>
        <View
          style={{
            maxWidth: "100%",
            flexWrap: "wrap",
            flexGrow: scrollLeading() || props.fillLeading ? 0 : 1,
            justifyContent: "flex-end",
            flexDirection: "row",
            alignItems: "center",
            gap: compactLayout() ? 0 : space.sm,
            flexShrink: 0,
          }}
        >
          <phoneToolbar.Provider value={compactLayout()}>
            {props.primary}
          </phoneToolbar.Provider>
        </View>
      </If>
    </View>
  );
}

/**
 * Secondary filter bar sitting directly below `LibraryToolbar` when a view
 * offers search and/or scope/category/sort dropdowns. Every child uses `size="sm"`
 * (32 px desktop / 44 px phone) and `radii.md` (8 px continuous) corners.
 */
export function LibraryFilterBar(props: {
  children: JSX.Element;
  wide?: boolean;
  accessibilityLabel?: string;
  /** Render flush inside `StudioBody` (no extra horizontal page gutter). */
  inset?: boolean;
  /** Keep filters together beside search when they fit, or wrap the group below it. */
  inlineFilters?: boolean;
}) {
  const stacked = () => studioCompact() && !(compactLayout() && props.inlineFilters);
  return (
    <View
      accessibilityLabel={props.accessibilityLabel}
      style={{
        ...(props.inset ? { width: "100%", minWidth: 0 } : libraryColumnStyle(props.wide)),
        paddingBottom: props.inset ? 0 : compactLayout() ? space.xs : space.lg,
        flexDirection: stacked() ? "column" : "row",
        flexWrap: props.inlineFilters && compactLayout() ? "wrap" : "nowrap",
        alignItems: stacked() ? "stretch" : "center",
        columnGap: space.sm,
        // Separate the next row from the field's lower edge on touch browsers.
        rowGap: compactLayout() && props.inlineFilters ? space.md : space.sm,
      }}
    >
      {props.children}
    </View>
  );
}

/** Standardized single refresh icon button for Library toolbars (32 px desktop / 44 px phone). */
export function LibraryRefreshButton(props: {
  tooltip: string;
  accessibilityLabel: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <IconButton
      icon="refresh"
      size="sm"
      boxSize={compactLayout() ? layout.touchTarget : undefined}
      iconSize={compactLayout() ? space.lg : undefined}
      tooltip={props.tooltip}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      style={libraryTouchStyle(true)}
      onPress={props.onPress}
    />
  );
}

/** Standardized toolbar CTA button (32 px height, continuous 8 px corners matching all Library controls). */
export function LibraryActionButton(props: {
  label: string;
  variant?: ButtonVariant;
  leadingIcon?: IconName;
  loading?: boolean;
  disabled?: boolean;
  tooltip?: string;
  accessibilityLabel?: string;
  onPress: () => void;
}) {
  return <If when={phoneToolbar() ? props.leadingIcon : undefined} else={
    <Button
      label={props.label}
      variant={props.variant ?? "primary"}
      size="sm"
      pill={false}
      leadingIcon={props.leadingIcon}
      loading={props.loading}
      disabled={props.disabled}
      tooltip={props.tooltip}
      accessibilityLabel={props.accessibilityLabel}
      style={{ paddingHorizontal: space.sm, ...libraryTouchStyle() }}
      onPress={props.onPress}
    />
  }>
    {icon => <IconButton icon={icon()} size="md" boxSize={layout.touchTarget} iconSize={18}
      testID={props.accessibilityLabel} accessibilityLabel={props.label} tooltip={props.tooltip ?? props.label}
      disabled={props.disabled} loading={props.loading} onPress={props.onPress} />}
  </If>;
}

export function LibrarySectionCount(props: { count: string | number }) {
  return <Text style={textStyle("caption", { tabular: true })}>{String(props.count)}</Text>;
}

export { InsetDivider as LibraryInsetDivider } from "../ui/studio";

/**
 * Unified architectural card used across all Library grid surfaces (Agents,
 * Spaces, Market, Capability cards): `panelRaised`, 1 px `borderSubtle` rim,
 * continuous `12 px` radius, crisp hover border lift, and an independent
 * action slot so nested buttons never fight card navigation.
 */
export function LibraryCard(props: {
  label: string;
  description?: string;
  testID?: string;
  children: JSX.Element;
  actions?: JSX.Element;
  actionPlacement?: "bottom" | "trailing";
  viewRef?: (node: ViewRef | null) => void;
  style?: StyleProp<ViewStyle>;
  onOpen: () => void;
}) {
  return (
    <DesignSystemProvider appearance={componentWorkbenchAppearance()}>
      <ActionCard
        layout="panel"
        testID={props.testID}
        label={props.label}
        description={props.description}
        touch={compactLayout()}
        onPress={props.onOpen}
        actionRef={props.viewRef}
        actions={props.actions}
        actionPlacement={props.actionPlacement}
        style={props.style}
      >
        {props.children}
      </ActionCard>
    </DesignSystemProvider>
  );
}

/**
 * Unified full-page detail header for Library drill-downs (Assistant Studio,
 * Installed Space Detail, Market Listing Detail): clean back link, identity
 * row, trailing action bar, and optional bottom underline tabs.
 */
export function LibraryDetailHeader(props: {
  backLabel: string;
  backAccessibilityLabel: string;
  onBack: () => void;
  leading?: JSX.Element;
  title: JSX.Element;
  subtitle?: JSX.Element;
  actions?: JSX.Element;
  extra?: JSX.Element;
  tabs?: JSX.Element;
  showBack?: boolean;
  /** When true and fleet is active on desktop, shows the device scope switcher flush right on the back row. */
  showDeviceScope?: boolean;
}) {
  const captionInset = SceneCaptionInset();
  const hasTabs = () => Boolean(props.tabs);
  const showScope = () => Boolean(props.showDeviceScope) && fleetActive() && !compactLayout();
  return (
    <View
      style={{
        width: "100%",
        borderBottomWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().canvas,
        flexShrink: 0,
      }}
    >
      <View
        style={{
          ...libraryColumnStyle(),
          paddingTop: compactLayout() ? 0 : captionInset() > 0 ? space.sm : studioCompact() ? space.md : space.xl,
          paddingBottom: hasTabs() ? 0 : compactLayout() ? space.xs : space.lg,
          gap: compactLayout() ? space.xs : space.md,
        }}
      >
        <If when={props.showBack !== false || showScope()}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
            <If when={props.showBack !== false} else={<View />}>
              <Button
                label={props.backLabel}
                variant="ghost"
                size="sm"
                leadingIcon="chevron-left"
                accessibilityLabel={props.backAccessibilityLabel}
                style={{
                  marginLeft: -space.md,
                  ...(libraryTouchStyle() ?? {}),
                }}
                onPress={props.onBack}
              />
            </If>
            <If when={showScope()}>
              <LibraryScopeChip />
            </If>
          </View>
        </If>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexWrap: studioCompact() ? "wrap" : "nowrap",
            gap: space.md,
            minWidth: 0,
          }}
        >
          <If when={Boolean(props.leading)}>
            <View style={{ flexShrink: 0 }}>{props.leading}</View>
          </If>
          <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
            {props.title}
            {props.subtitle}
          </View>
          <If when={Boolean(props.actions)}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                flexShrink: 0,
                gap: space.sm,
              }}
            >
              {props.actions}
            </View>
          </If>
        </View>
        <If when={Boolean(props.extra)}>
          <View style={{ minWidth: 0 }}>{props.extra}</View>
        </If>
        <If when={Boolean(props.tabs)}>
          <View style={{ marginBottom: -1 }}>{props.tabs}</View>
        </If>
      </View>
    </View>
  );
}

// ── Flat Modal Form Primitives (Zero Nested Bordered Boxes) ───────────────────

/** Flat labeled modal field matching `NewWorkspaceModal` craft. */
export function LibraryModalField(props: {
  label: string;
  right?: JSX.Element;
  hint?: string;
  children?: JSX.Element;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View style={[{ minWidth: 0, gap: space.xs }, props.style]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0 }}>
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            color: palette().textSecondary,
            fontSize: textSize(12),
            fontWeight: uiFontWeight("500"),
            lineHeight: textLineHeight(12, 1.35),
          }}
        >
          {props.label}
        </Text>
        <If when={Boolean(props.right)}>
          <View style={{ flexShrink: 0 }}>{props.right}</View>
        </If>
      </View>
      {props.children}
      <If when={props.hint ?? ""}>
        {note => (
          <Text
            style={{
              color: palette().textMuted,
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.42),
            }}
          >
            {note()}
          </Text>
        )}
      </If>
    </View>
  );
}

/** Hairline horizontal separator between logical groups inside a modal form. */
export function LibraryModalDivider() {
  return <View style={{ height: 1, backgroundColor: palette().borderSubtle }} />;
}

/** Flat borderless switch row inside a modal form. */
export function LibraryModalToggleRow(props: {
  label: string;
  description?: string;
  value: boolean;
  disabled?: boolean;
  accessibilityLabel: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.md,
        minHeight: compactLayout() ? layout.touchTarget : 36,
        minWidth: 0,
      }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
        <Text
          style={{
            color: palette().text,
            fontSize: textSize(13),
            fontWeight: uiFontWeight("500"),
            lineHeight: textLineHeight(13, 1.35),
          }}
        >
          {props.label}
        </Text>
        <If when={props.description ?? ""}>
          {desc => (
            <Text
              style={{
                color: palette().textMuted,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.4),
              }}
            >
              {desc()}
            </Text>
          )}
        </If>
      </View>
      <ToggleSwitch
        value={props.value}
        disabled={props.disabled}
        accessibilityLabel={props.accessibilityLabel}
        onChange={props.onChange}
      />
    </View>
  );
}

/** Tactile selectable preset/filter chip with unambiguous active border & tint. */
export function LibraryPresetChip(props: {
  label: string;
  active: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  onPress: () => void;
}) {
  return (
    <View
      role="button"
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ selected: props.active, disabled: Boolean(props.disabled) }}
      hitSlop={touchSlop(28)}
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      style={{
        boxSizing: "border-box",
        minHeight: compactLayout() ? layout.touchTarget : 28,
        paddingHorizontal: space.md,
        borderRadius: radii.sm,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: props.active ? palette().accentBorder : palette().borderSubtle,
        backgroundColor: props.active ? palette().accentSoft : "transparent",
        alignItems: "center",
        justifyContent: "center",
        cursor: props.disabled ? "not-allowed" : "pointer",
        userSelect: "none",
        opacity: props.disabled ? 0.45 : 1,
        ...pressTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={
        props.disabled || compactLayout()
          ? undefined
          : {
              backgroundColor: props.active ? palette().accentSoft : palette().panelHover,
              borderColor: props.active ? palette().accentBorder : palette().border,
            }
      }
      activeStyle={props.disabled ? undefined : tactileActiveStyle(0.97)}
      focusVisibleStyle={focusRingStyle()}
    >
      <Text
        style={{
          color: props.active ? palette().accent : palette().textSecondary,
          fontSize: textSize(12),
          fontWeight: uiFontWeight(props.active ? "600" : "500"),
          lineHeight: textLineHeight(12, 1.3),
          numberOfLines: 1,
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}
