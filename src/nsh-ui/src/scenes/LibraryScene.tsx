// Library (visual spec §4.8): one page for what a device keeps — assistants,
// agents, skills, spaces and routines. The page draws the title, the device it
// is looking at ("On {device}", a label set by where you are, never a prompt),
// the five tabs and one subtitle line; the tab's own scene draws its search,
// its one primary button and its rows under that. Which tab is open is
// `libraryTab` in `state.ts`, so the older scene ids open the right tab.

import { FloatingNotice } from "../ui/overlays";
import { Text, View } from "nsh";
import { ScrollArea } from "../../../../design-system/packages/nsh-ui/src/content";
import { fleetActive } from "../bridge";
import { fleetDeviceById } from "../fleetStore";
import { formatRelativeTime } from "../format";
import { tr } from "../i18n";
import type { MessageKey } from "../locales/en-US";
import { deviceContext, LIBRARY_TABS, libraryTab, type LibraryTab } from "../state";
import { compactLayout, layout, palette, space, textStyle } from "../theme";
import { deviceException } from "../ui/fleet";
import { CaptionDragStrip, SceneCaptionInset } from "../ui/titleBar";
import { createDirectionTracker, SmoothSwap } from "../ui/motion";
import { UnderlineTabs } from "../ui/primitives";
import { studioCompact, trackStudioWidth } from "../ui/studio";
import { AgentsScene } from "./AgentsScene";
import { AssistantsScene, assistantDetailShown } from "./AssistantsScene";
import { LibraryScopeChip, libraryColumnStyle, spaceDetailHeaderHidden } from "./LibraryChrome";
import { RoutinesScene } from "./RoutinesScene";
import { SkillsScene } from "./SkillsScene";
import { SpacesScene } from "./SpacesScene";

export { LibraryScopeChip };

const TAB_LABEL: Record<LibraryTab, MessageKey> = {
  assistants: "library.assistants",
  agents: "library.agents",
  skills: "library.skills",
  spaces: "library.spaces",
  routines: "library.routines",
};

function LibraryTabs(props: { scrollable?: boolean } = {}) {
  return (
    <UnderlineTabs
      size={compactLayout() ? "sm" : "md"}
      scrollable={props.scrollable}
      options={LIBRARY_TABS.map(tab => ({
        value: tab,
        label: tr(TAB_LABEL[tab]),
        accessibilityLabel: `library-tab-${tab}`,
      }))}
      value={libraryTab()}
      onChange={next => libraryTab.set(next)}
    />
  );
}

function scopeOfflineNotice(): string {
  if (!fleetActive()) return "";
  const current = fleetDeviceById(deviceContext());
  if (!current || deviceException(current.state) !== "offline") return "";
  if (current.state === "unreachable") return tr("device.unreachable");
  return tr("device.offline", { ago: formatRelativeTime(current.asOfMs) });
}

function LibraryHeader() {
  const captionInset = SceneCaptionInset();
  return (
    <View
      style={{
        ...libraryColumnStyle(),
        paddingTop: compactLayout() ? 0 : captionInset() > 0 ? space.sm : studioCompact() ? layout.phonePagePaddingTop : space.xxl,
        gap: space.lg,
        flexShrink: 0,
      }}
    >
      {/* On a phone the top bar carries the title and the scope chip. */}
      <If when={!compactLayout()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, minWidth: 0 }}>
          <Text role="header" style={{ ...textStyle("pageTitle"), flex: 1, minWidth: 0, numberOfLines: 1 }}>
            {tr("library.title")}
          </Text>
          <LibraryScopeChip />
        </View>
      </If>
      <View style={{ minWidth: 0 }}>
        <If
          when={studioCompact()}
          else={<LibraryTabs />}
        >
          <ScrollArea
            smoothWheel orientation="horizontal" scrollbarVisibility="hidden" label="library-tabs-scroll"
            style={{ width: "100%", minWidth: 0, flexShrink: 0 }}
            contentStyle={{ flexDirection: "row", flexGrow: compactLayout() ? 1 : undefined }}
          >
            <LibraryTabs scrollable />
          </ScrollArea>
        </If>
        <If when={scopeOfflineNotice()}>
          {notice => (
            <FloatingNotice tone="warning" message={notice()} />
          )}
        </If>
      </View>
    </View>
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
    case "routines":
      return <RoutinesScene embedded />;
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
