import { Text, View, type JSX } from "nsh";
import { layout, space, textStyle, uiFontWeight } from "../../theme";
import { PhoneMaterial } from "./PhoneMaterial";

interface PhoneNavigationBarProps {
  title: string;
  root?: boolean;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  accessibilityLabel?: string;
}

/** The two root tabs share a title baseline and gutter. Pushed pages centre
 * their title between the back target and a matching trailing slot. */
export function PhoneNavigationBar(props: PhoneNavigationBarProps): JSX.Element {
  return (
    <PhoneMaterial tone="canvas" accessibilityLabel={props.accessibilityLabel}
      style={{
        minHeight: layout.phoneTopBarHeight, flexShrink: 0,
        flexDirection: "row", alignItems: "center",
        paddingLeft: props.root ? layout.phoneGutter : space.sm,
        paddingRight: space.sm,
      }}>
      <View style={{ minWidth: props.root ? 0 : layout.touchTarget, flexShrink: 0 }}>
        {props.leading}
      </View>
      <Text role="header" style={{
        ...textStyle(props.root ? "pageTitle" : "prose"), fontWeight: uiFontWeight("600"),
        flex: 1, minWidth: 0, textAlign: props.root ? "left" : "center",
        numberOfLines: 1, textOverflow: "ellipsis",
      }}>
        {props.title}
      </Text>
      <View style={{
        minWidth: layout.touchTarget, maxWidth: props.root ? "62%" : layout.touchTarget,
        flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.xs,
      }}>
        {props.trailing}
      </View>
    </PhoneMaterial>
  );
}
