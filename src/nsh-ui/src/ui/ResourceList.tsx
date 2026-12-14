import { List, Text, View, type JSX, type ViewRef } from "nsh";
import { compactLayout, layout, palette, radii, space, textStyle } from "../theme";
import { pressTransition } from "./motion";
import { focusRingStyle, SkeletonBlock } from "./primitives";

/** The parent scene owns scrolling. Let the row's highlight extend into its gutter. */
export function ResourceList<T>(props: {
  items: readonly T[];
  keyOf: (item: T) => string;
  accessibilityLabel?: string;
  children: (item: () => T) => JSX.Element;
}) {
  return (
    <View accessibilityLabel={props.accessibilityLabel} style={{ minWidth: 0, marginHorizontal: -space.sm }}>
      <List<T> viewport="parent" each={props.items} keyExtractor={props.keyOf}
        estimatedItemSize={space.x6l} contentStyle={{ gap: layout.navItemGap }}>
        {item => props.children(item)}
      </List>
    </View>
  );
}

/** Keep identity, optional metadata and description in one column. The actions
 * are siblings of the main target so they have their own focus and press paths. */
export function ResourceRow(props: {
  title: string;
  label?: string;
  description: string;
  detail?: string;
  leading: JSX.Element;
  metadata?: JSX.Element;
  trailing?: JSX.Element;
  actions?: JSX.Element;
  testID?: string;
  viewRef?: (node: ViewRef | null) => void;
  onOpen: () => void;
}) {
  return (
    <View
      style={{
        flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0,
        paddingRight: space.sm, borderRadius: radii.md, borderCurve: "continuous", ...pressTransition(),
      }}
      hoverStyle={compactLayout() ? undefined : { backgroundColor: palette().surfaceSubtle }}
    >
      <View
        ref={node => props.viewRef?.(node)}
        role="button"
        testID={props.testID}
        accessibilityLabel={props.label ?? props.title}
        accessibilityDescription={props.detail ? props.description + "\n" + props.detail : props.description}
        onPress={props.onOpen}
        style={{
          flex: 1, minWidth: 0, alignSelf: "stretch", minHeight: layout.touchTarget,
          flexDirection: "row", alignItems: "center", gap: space.md, paddingLeft: space.sm,
          paddingVertical: space.md, borderRadius: radii.md, borderCurve: "continuous",
          cursor: "pointer", userSelect: "none",
        }}
        activeStyle={{ backgroundColor: palette().panelHover }}
        focusVisibleStyle={{ ...focusRingStyle(), outlineOffset: -space.hair }}
      >
        <View style={{ width: space.xl, flexShrink: 0, alignItems: "center", alignSelf: "flex-start",
          justifyContent: "center", height: textStyle("body").lineHeight }}>
          {props.leading}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
          <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: space.sm }}>
            <Text style={{ ...textStyle("body"), fontWeight: "500", flexShrink: 1, minWidth: 0,
              numberOfLines: 1, textOverflow: "ellipsis" }}>{props.title}</Text>
            {props.metadata}
          </View>
          <Text style={{ ...textStyle("caption", { color: palette().textSecondary }),
            numberOfLines: 2, textOverflow: "ellipsis" }}>{props.description}</Text>
          <If when={props.detail}>
            {detail => <Text style={{ ...textStyle("caption", { tabular: true }), numberOfLines: 1,
              textOverflow: "ellipsis" }}>{detail()}</Text>}
          </If>
        </View>
        {props.trailing}
      </View>
      {props.actions}
    </View>
  );
}

export function ResourceSkeleton() {
  return <View accessibilityLabel="gallery-skeleton" style={{ gap: space.md }}>
    <Each of={[0, 1, 2, 3]}>{() => <SkeletonBlock height={space.x5l} borderRadius={radii.md} />}</Each>
  </View>;
}
