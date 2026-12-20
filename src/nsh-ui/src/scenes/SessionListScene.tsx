// The phone's session list: the account's devices → workspaces → sessions,
// the same tree a wide window keeps in its sidebar, at full width with touch
// rows. Opening a session pushes the session view; the top bar's back returns
// here. Display only, as the sidebar tree is (`ui/deviceSidebar.tsx`).

import { Scroll, Text, View, type JSX, type ViewRef } from "nsh";
import { ControlBackground } from "../../../../design-system/packages/nsh-ui/src/fieldSurface";
import { openGlobalSearchFromRef } from "../globalSearchStore";
import { tr } from "../i18n";
import { layout, palette, radii, space, textStyle } from "../theme";
import { DeviceSidebarTree } from "../ui/deviceSidebar";
import { SpaceShortcuts } from "../ui/SpaceShortcuts";
import { Icon } from "../ui/icons";
import { MOTION_DURATION, pressTransition, tactileActiveStyle, desktopWheelLineHeight } from "../ui/motion";
import { focusRingStyle } from "../ui/primitives";

/** A search field look-alike that opens the global search (sessions, files, commands). */
function SearchEntry(): JSX.Element {
  let barRef: ViewRef | null = null;
  return (
    <View
      ref={el => { barRef = el; }}
      role="button"
      accessibilityLabel="session-list-search"
      onPress={() => void openGlobalSearchFromRef(barRef)}
      activeStyle={tactileActiveStyle(0.985)}
      focusVisibleStyle={focusRingStyle()}
      style={{
        minHeight: layout.touchTarget,
        paddingHorizontal: space.md,
        borderRadius: radii.md,
        borderCurve: "continuous",
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        cursor: "pointer",
        ...pressTransition(MOTION_DURATION.fast),
      }}
    >
      <ControlBackground maxHeight={layout.phoneFieldHeight} style={{ borderRadius: radii.md, backgroundColor: palette().surfaceSubtle }} />
      <Icon name="search" size={16} color={palette().textMuted} />
      <Text style={{ ...textStyle("body", { color: palette().textMuted }), flex: 1, minWidth: 0, numberOfLines: 1 }}>
        {tr("nav.search")}
      </Text>
    </View>
  );
}

export function SessionListScene(): JSX.Element {
  return (
    <Scroll
      wheelLineHeight={desktopWheelLineHeight()}
      smoothWheel
      accessibilityLabel="session-list-scene"
      scrollbar={true}
      style={{ flex: 1, minHeight: 0, backgroundColor: palette().canvas }}
      contentStyle={{
        paddingHorizontal: layout.phoneGutter,
        paddingTop: 0,
        paddingBottom: space.x5l,
        gap: space.sm,
      }}
    >
      <SearchEntry />
      <SpaceShortcuts />
      <DeviceSidebarTree />
    </Scroll>
  );
}
