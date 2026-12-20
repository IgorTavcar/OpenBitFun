// The Library groups reusable resources on the selected runtime. Direct
// shortcuts and older scene links open the same tabs through state.ts.

import { View } from "nsh";
import { ScrollArea } from "../../../../design-system/packages/nsh-ui/src/content";
import { tr } from "../i18n";
import { LIBRARY_TAB_ICONS } from "../sidebarNavigation";
import { LIBRARY_TABS, libraryTab, type LibraryTab } from "../state";
import { compactLayout, palette } from "../theme";
import { CaptionDragStrip } from "../ui/titleBar";
import { createDirectionTracker, SmoothSwap } from "../ui/motion";
import { UnderlineTabs } from "../ui/primitives";
import { studioCompact, trackStudioWidth } from "../ui/studio";
import { AgentsScene } from "./AgentsScene";
import { AssistantsScene, assistantDetailShown } from "./AssistantsScene";
import { DevicePageHeader, spaceDetailHeaderHidden } from "./LibraryChrome";
import { SkillsScene } from "./SkillsScene";
import { SpacesScene } from "./SpacesScene";

function LibraryTabs(props: { scrollable?: boolean } = {}) {
  return (
    <UnderlineTabs
      size={compactLayout() ? "sm" : "md"}
      scrollable={props.scrollable}
      options={LIBRARY_TABS.map(tab => ({
        value: tab,
        label: tr(`library.${tab}`),
        icon: props.scrollable ? undefined : LIBRARY_TAB_ICONS[tab],
        accessibilityLabel: `library-tab-${tab}`,
      }))}
      value={libraryTab()}
      onChange={next => libraryTab.set(next)}
    />
  );
}

function LibraryHeader() {
  return (
    <DevicePageHeader title={tr("library.title")}>
      <If when={studioCompact()} else={<LibraryTabs />}>
        <ScrollArea
          smoothWheel orientation="horizontal" scrollbarVisibility="hidden" label="library-tabs-scroll"
          style={{ width: "100%", minWidth: 0, flexShrink: 0 }}
          contentStyle={{ flexDirection: "row", flexGrow: compactLayout() ? 1 : undefined }}
        >
          <LibraryTabs scrollable />
        </ScrollArea>
      </If>
    </DevicePageHeader>
  );
}

function tabScene(tab: LibraryTab) {
  switch (tab) {
    case "agents":
      return <AgentsScene embedded />;
    case "skills":
      return <SkillsScene embedded />;
    case "spaces":
      return <SpacesScene embedded />;
    default:
      return <AssistantsScene embedded />;
  }
}

function detailViewActive(): boolean {
  return (
    (libraryTab() === "assistants" && assistantDetailShown()) ||
    (libraryTab() === "spaces" && spaceDetailHeaderHidden())
  );
}

/** The Library route: header, then the open tab's scene. */
export function LibraryScene() {
  const tabDirection = createDirectionTracker(() => LIBRARY_TABS, libraryTab);
  return (
    <View
      onLayout={trackStudioWidth}
      style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column", backgroundColor: palette().canvas }}
    >
      <CaptionDragStrip testID="library-caption-drag-strip" />
      {/* Any full-page detail view (Assistant Studio, Space Detail, Market Listing, Space Page) owns its own header. */}
      <If when={!detailViewActive()}>
        <LibraryHeader />
      </If>
      <SmoothSwap swapKey={libraryTab} direction={tabDirection} skipInitial>
        {tab => tabScene(tab as LibraryTab)}
      </SmoothSwap>
    </View>
  );
}
