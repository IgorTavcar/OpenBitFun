import { context, signal, Text, View, type JSX } from "nsh";
import { tr } from "../i18n";
import { compactLayout, palette, radii, space, textStyle } from "../theme";
import { ModalDialog } from "../ui/overlays";

const CatalogNarrow = context<() => boolean>(compactLayout);
const rowSpacing = { columnGap: space.md, rowGap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm };
const columns = {
  content: { flexGrow: 1.25, flexShrink: 1, flexBasis: 0, minWidth: 0 },
  source: { flexGrow: 1.15, flexShrink: 1, flexBasis: 0, minWidth: 0 },
  state: { width: 116, flexShrink: 0 },
  actions: { width: 176, flexShrink: 0 },
};

export function ExternalResourceToolbar(props: { search?: JSX.Element; actions?: JSX.Element }) {
  return <View testID="external-resource-toolbar"
    style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, minWidth: 0 }}>
    {props.search}
    {props.actions}
  </View>;
}

export function ExternalResourceTable(props: { selectAll?: JSX.Element; statusLabel?: string; children: JSX.Element }) {
  const narrow = signal(compactLayout());
  return <View testID="external-resource-table" onLayout={event => {
    const width = event.bounds.size.width;
    if (width > 0) narrow.set(width < 570);
  }} style={{ borderWidth: 1, borderColor: palette().borderSubtle, borderRadius: radii.md, overflow: "hidden", minWidth: 0 }}>
    <CatalogNarrow.Provider value={narrow}>
      <If when={!narrow()}>
        <View testID="external-resource-columns" style={{ ...rowSpacing, flexDirection: "row", alignItems: "center", backgroundColor: palette().surfaceSubtle }}>
          <If when={props.selectAll}><View style={{ width: 22, flexShrink: 0 }}>{props.selectAll}</View></If>
          <Text style={{ ...textStyle("caption"), ...columns.content }}>{tr("settings.externalImports.catalog.content")}</Text>
          <Text style={{ ...textStyle("caption"), ...columns.source }}>{tr("settings.externalImports.catalog.source")}</Text>
          <Text style={{ ...textStyle("caption"), ...columns.state }}>{props.statusLabel ?? tr("settings.externalImports.catalog.currentStatus")}</Text>
          <Text style={{ ...textStyle("caption"), ...columns.actions, textAlign: "right" }}>{tr("common.actions")}</Text>
        </View>
      </If>
      <If when={narrow() && props.selectAll}>
        <View style={{ ...rowSpacing, alignItems: "flex-start", backgroundColor: palette().surfaceSubtle }}>{props.selectAll}</View>
      </If>
      {props.children}
    </CatalogNarrow.Provider>
  </View>;
}

export function ExternalResourceTableRow(props: {
  testID?: string;
  selection?: JSX.Element;
  selectable?: boolean;
  title: string;
  description?: string;
  source?: string;
  location?: string;
  sourceMeta?: string;
  status?: JSX.Element;
  actions?: JSX.Element;
}) {
  const narrow = CatalogNarrow();
  const actionStyle = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: space.xs } as const;
  return <View testID={props.testID} style={{ ...rowSpacing, borderTopWidth: 1, borderColor: palette().borderSubtle,
    flexDirection: narrow() ? "column" : "row", alignItems: narrow() ? "stretch" : "center" }}>
    <View style={narrow() ? { gap: space.sm } : { flex: 1, flexDirection: "row", alignItems: "center", columnGap: space.md, minWidth: 0 }}>
      <View style={narrow() ? { flexDirection: "row", alignItems: "center", columnGap: space.md } : {
        flexGrow: 2.4, flexBasis: 0, flexShrink: 1, flexDirection: "row", alignItems: "center", columnGap: space.md, minWidth: 0,
      }}>
        <If when={props.selectable}><View style={{ width: 22, flexShrink: 0 }}>{props.selection}</View></If>
        <View style={{ ...columns.content, gap: space.hair }}>
          <Text style={{ ...textStyle("label"), numberOfLines: 1 }}>{props.title}</Text>
          <If when={props.description}><Text style={{ ...textStyle("caption"), numberOfLines: 2 }}>{props.description}</Text></If>
        </View>
        <If when={!narrow()}>
          <ResourceSourceCell source={props.source} location={props.location} metadata={props.sourceMeta} />
        </If>
      </View>
      <If when={narrow()}><ResourceSourceCell source={props.source} location={props.location} metadata={props.sourceMeta} compact /></If>
      <If when={!narrow()}>
        <View style={{ ...columns.state, alignItems: "flex-start" }}>{props.status}</View>
        <View style={{ ...columns.actions, ...actionStyle }}>{props.actions}</View>
      </If>
      <If when={narrow() && (props.status || props.actions)}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          {props.status}
          <View style={actionStyle}>{props.actions}</View>
        </View>
      </If>
    </View>
  </View>;
}

function ResourceSourceCell(props: { source?: string; location?: string; metadata?: string; compact?: boolean }) {
  return <View style={{ ...(props.compact ? { minWidth: 0 } : columns.source), gap: space.hair }}>
    <If when={props.source || !props.location}>
      <Text style={{ ...textStyle("smallBody"), numberOfLines: 2 }}>{props.source || "—"}</Text>
    </If>
    <If when={props.location}><Text style={{ ...textStyle("caption"), numberOfLines: 2 }}>{props.location}</Text></If>
    <If when={props.metadata}><Text style={{ ...textStyle("caption"), numberOfLines: 2 }}>{props.metadata}</Text></If>
  </View>;
}

export function ExternalResourceDetails(props: {
  title: string;
  description?: string;
  source?: string;
  location?: string;
  metadata?: JSX.Element;
  accessibilityLabel?: string;
  onClose: () => void;
}) {
  return <ModalDialog open title={props.title} size="lg" accessibilityLabel={props.accessibilityLabel} onClose={props.onClose}>
    <View style={{ gap: space.md }}>
      <If when={props.source || props.location}>
        <View style={{ gap: space.xs }}>
          <Text style={textStyle("label")}>{tr("settings.externalImports.catalog.sourceLocation")}</Text>
          <If when={props.source}><Text style={textStyle("body")}>{props.source}</Text></If>
          <If when={props.location}><Text style={{ ...textStyle("mono"), userSelect: "text" }}>{props.location}</Text></If>
        </View>
      </If>
      <If when={props.description}><Text style={textStyle("body")}>{props.description}</Text></If>
      {props.metadata}
    </View>
  </ModalDialog>;
}
