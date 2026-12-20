import { signal, View } from "nsh";
import * as ui from "../src/index";
import { space } from "../src/appearance";
import type { SpecimenLabels, SpecimenRenderer } from "./SpecimenLabels";

function WorkspaceNavigation(props: { labels: SpecimenLabels }) {
  const selected = signal("session");
  return <ui.NavigationPanel label={props.labels.local} style={{ width: 256 }}
    header={<ui.NavigationPanelHeader><ui.NavigationHeading label={props.labels.local} /></ui.NavigationPanelHeader>}
    footer={<ui.NavigationPanelFooter>
      <ui.NavigationLabel muted>{props.labels.assistant}</ui.NavigationLabel>
    </ui.NavigationPanelFooter>}>
    <ui.NavigationPanelContent>
      <ui.NavigationPanelBody>
        <ui.NavigationPanelSection title={props.labels.session}>
          <ui.NavigationItem label={props.labels.session} selected={selected() === "session"} onPress={() => selected.set("session")}
            leading={<ui.SessionIcon size={16} />}><ui.NavigationLabel selected={selected() === "session"}>{props.labels.session}</ui.NavigationLabel></ui.NavigationItem>
        </ui.NavigationPanelSection>
        <ui.NavigationPanelSeparator />
        <ui.NavigationPanelSection title={props.labels.settings}>
          <ui.NavigationPanelItem label={props.labels.appearance} selected={selected() === "appearance"}
            onPress={() => selected.set("appearance")} leading={<ui.Icon name="palette" size={16} />} />
        </ui.NavigationPanelSection>
      </ui.NavigationPanelBody>
    </ui.NavigationPanelContent>
  </ui.NavigationPanel>;
}

function DocumentTabSample(props: { labels: SpecimenLabels; pill?: boolean }) {
  const initial = [{ id: "readme", label: "README.md" }, { id: "app", label: "App.tsx" }];
  const open = signal(initial);
  const selected = signal("readme");
  const close = (id: string) => {
    const remaining = open().filter(tab => tab.id !== id);
    open.set(remaining);
    if (selected() === id) selected.set(remaining[0]?.id ?? "");
  };
  return <ui.Stack gap={space(2)} align="start">
    {props.pill ? <ui.PillTabs label={props.labels.session} items={open()} activeId={selected()} onSelect={selected.set} onClose={close} />
      : <ui.DocumentTabs label={props.labels.session} activeId={selected() || null} onSelect={selected.set} onClose={close}
        items={open().map(tab => ({ ...tab, closeLabel: props.labels.close }))} />}
    <ui.Button label={props.labels.open} size="sm" variant="quiet" onPress={() => { open.set(initial); selected.set("readme"); }} />
  </ui.Stack>;
}

function TabTriggerSample(props: { labels: SpecimenLabels }) {
  const selected = signal("readme");
  return <View role="tablist" accessibilityLabel={props.labels.session} style={{ flexDirection: "row", gap: space(2) }}>
    <Each of={[{ id: "readme", label: "README.md" }, { id: "app", label: "App.tsx" }]} key={item => item.id}>
      {item => <ui.DocumentTabTrigger label={item().label} selected={selected() === item().id}
        onPress={() => selected.set(item().id)} style={{ padding: space(2),
          backgroundColor: ui.token(selected() === item().id ? "color.selection.surface" : "color.surface.subtle") }}>
        <ui.TextLabel>{item().label}</ui.TextLabel>
      </ui.DocumentTabTrigger>}
    </Each>
  </View>;
}

function ToolbarParts(props: { labels: SpecimenLabels }) {
  const count = signal(2);
  return <ui.Toolbar label={props.labels.settings} bordered
    style={{ maxWidth: 380 }}
    leading={<ui.ToolbarGroup label={props.labels.settings}>
      <ui.IconButton name="plus" label={props.labels.open} onPress={() => count.update(value => value + 1)} />
      <ui.ToolbarSeparator />
      <ui.TextLabel>{props.labels.notifications}</ui.TextLabel>
    </ui.ToolbarGroup>}
    trailing={<ui.ToolbarBadge value={String(count())} />} />;
}

function SplitParts(props: { labels: SpecimenLabels }) {
  const primaryWidth = signal(140);
  return <View style={{ width: "100%", maxWidth: 400, height: 120, flexDirection: "row",
    borderWidth: ui.sizeToken("border.width.default"), borderColor: ui.token("color.border.subtle"), borderRadius: ui.sizeToken("radius.md") }}>
    <View style={{ flexShrink: 0, width: primaryWidth(), maxWidth: "70%", position: "relative" }}>
      <ui.SplitViewPrimaryDock>
        <ui.SplitViewSurface active accessibilityLabel={props.labels.local} style={{ padding: space(3) }}>
          <ui.TextLabel>{props.labels.local}</ui.TextLabel>
        </ui.SplitViewSurface>
      </ui.SplitViewPrimaryDock>
    </View>
    <ui.SplitHandle accessibilityLabel={props.labels.appearance} seam
      onDelta={delta => primaryWidth.update(width => Math.max(80, Math.min(260, width + delta)))}
      keyboardResize={{ value: primaryWidth(), min: 80, max: 260, setValue: primaryWidth.set }}
      onReset={() => primaryWidth.set(140)} />
    <ui.SplitViewSurface active accessibilityLabel={props.labels.settings} style={{ padding: space(3) }}>
      <ui.TextLabel tone="secondary">{props.labels.settings}</ui.TextLabel>
    </ui.SplitViewSurface>
  </View>;
}

const navigation: SpecimenRenderer = labels => <WorkspaceNavigation labels={labels} />;
const toolbar: SpecimenRenderer = labels => <ToolbarParts labels={labels} />;
const split: SpecimenRenderer = labels => <SplitParts labels={labels} />;

export const navigationSpecimens = {
  NavigationLabel: navigation,
  NavigationHeading: navigation,
  NavigationItem: navigation,
  NavigationPanelItem: navigation,
  NavigationPanelHeader: navigation,
  NavigationPanelContent: navigation,
  NavigationPanelBody: navigation,
  NavigationPanelFooter: navigation,
  NavigationPanelSection: navigation,
  NavigationPanelSeparator: navigation,
  DocumentTabTrigger: labels => <TabTriggerSample labels={labels} />,
  DocumentTabs: labels => <DocumentTabSample labels={labels} />,
  PillTabs: labels => <DocumentTabSample labels={labels} pill />,
  ToolbarGroup: toolbar,
  ToolbarSeparator: toolbar,
  ToolbarBadge: toolbar,
  SplitViewSurface: split,
  SplitViewPrimaryDock: split,
  SplitHandle: split,
} satisfies Record<string, SpecimenRenderer>;
