import { context, Scroll, View, type JSX, type ViewStyle } from "nsh";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { WorkbenchTitleBar } from "../../../../design-system/packages/nsh-ui/src/workbench";
import { componentChromeAppearance, layout, palette, space, textStyle } from "../theme";
import { desktopWheelLineHeight } from "./motion";

/** Width of this scene header occupied by the host's caption buttons, in layout points. */
export const SceneCaptionInset = context<() => number>(() => 0);

/** True when this scene sits at the top edge of a native window whose title bar uses native drag regions. */
export const SceneAtWindowTop = context<() => boolean>(() => false);

/** The desktop tab row can share a scene's existing caption without another header. */
export const SceneWorkbenchTabs = context<{ visible: () => boolean; render: () => JSX.Element } | null>(null);

/** Bottom padding that aligns a topmost scene toolbar with the native window controls. */
export const SceneToolbarBottomPadding = context<() => number>(() => 0);

/** The collapsed sidebar's actions for a scene that owns the top toolbar. */
export const SceneLeadingNavigation = context<() => {
  inset: () => number;
  actions: () => JSX.Element;
} | null>(() => null);

/**
 * Full-width Windows title bar sharing the navigation sidebar chrome palette
 * and reserving space for the native minimize/maximize/close caption buttons.
 */
export function WindowsChromeTitleBar(props: {
  testID?: string;
  title: () => string;
  leading?: JSX.Element;
}) {
  return <UiTheme.Provider value={componentChromeAppearance()}>
    <WorkbenchTitleBar testID={props.testID ?? "windows-title-bar"} title={props.title()} leading={props.leading}
      fill={palette().chromeBg} border={palette().chromeBorder}
      titleStyle={textStyle("label", { color: palette().chromeTextMuted })} />
  </UiTheme.Provider>;
}

/**
 * Reserves the native top-right caption row (e.g. Windows minimize/maximize/close)
 * inside scrolling or split-column scenes that do not have a full-width 44 px
 * toolbar header, keeping scrolled content clear of the OS caption buttons and
 * giving the top strip a native drag / double-click-maximize region.
 */
export function CaptionDragStrip(props: { testID?: string; backgroundColor?: string } = {}) {
  const captionInset = SceneCaptionInset();
  const atWindowTop = SceneAtWindowTop();
  const tabs = SceneWorkbenchTabs();
  return (
    <If when={captionInset() > 0 || tabs?.visible()}>
      <View
        testID={props.testID}
        focusable={false}
        desktop={atWindowTop() ? { windowDrag: true } : undefined}
        style={{
          minHeight: layout.topBarHeight,
          flexShrink: 0,
          flexDirection: "row",
          paddingLeft: tabs?.visible() ? space.xs : undefined,
          paddingRight: tabs?.visible() ? captionInset() : undefined,
          backgroundColor: props.backgroundColor ?? palette().canvas,
          borderBottomWidth: tabs?.visible() ? 1 : undefined,
          borderColor: palette().borderSubtle,
        }}
      >
        <If when={tabs?.visible()}>{tabs?.render()}</If>
      </View>
    </If>
  );
}

/** Narrow panes let the actions scroll within the space left by the caption. */
export function CaptionActionStrip(props: {
  inset: number;
  gap: number;
  role?: "tablist";
  children?: JSX.Element;
}) {
  const row = (): ViewStyle => ({
    flexDirection: "row",
    alignItems: props.role === "tablist" ? "stretch" : "center",
    gap: props.gap,
  });
  return (
    <If
      when={props.inset > 0}
      else={
        <View role={props.role} style={{ ...row(), minWidth: 0, flexShrink: props.role === "tablist" ? 1 : 0 }}>
          {props.children}
        </View>
      }
    >
      <Scroll wheelLineHeight={desktopWheelLineHeight()} horizontal role={props.role} style={{ minWidth: 0, maxWidth: "60%", flexShrink: 1 }} contentStyle={row()}>
        {props.children}
      </Scroll>
    </If>
  );
}
