import { Text, View, type JSX, type TextStyle } from "nsh";
import { TitleBar } from "nsh/base";
import { space, textRecipe, token } from "./appearance";

/** Dimensions of the native workbench frame and its navigation rail. */
export const workbenchLayout = {
  wideMinWidth: 1200,
  mediumDockMinWidth: 960,
  phoneMaxWidth: 719,
  navDefaultWidth: 300,
  navMinWidth: 216,
  navMaxWidth: 480,
  navMediumWidth: 240,
  navDrawerWidth: 264,
  canvasInset: 6,
  chromeBorderWidth: 1,
  topBarHeight: 44,
} as const;

export function WorkbenchCanvas(props: {
  floating: boolean;
  joinsSidebar?: boolean;
  insetTop: number;
  insetOutside: number;
  insetLeading: number;
  paddingLeft?: number;
  paddingRight?: number;
  paddingBottom?: number;
  radius: number;
  fill?: string;
  border?: string;
  shadow?: string;
  testID?: string;
  children?: JSX.Element;
}) {
  const leadingRadius = () => props.floating || props.joinsSidebar ? props.radius : 0;
  const trailingRadius = () => props.floating ? props.radius : 0;
  return <View testID={props.testID} style={{
    flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column", overflow: "hidden",
    marginTop: props.insetTop, marginRight: props.insetOutside,
    marginBottom: props.insetOutside, marginLeft: props.insetLeading,
    paddingLeft: props.paddingLeft, paddingRight: props.paddingRight, paddingBottom: props.paddingBottom,
    borderTopLeftRadius: leadingRadius(), borderBottomLeftRadius: leadingRadius(),
    borderTopRightRadius: trailingRadius(), borderBottomRightRadius: trailingRadius(),
    borderCurve: props.floating ? "continuous" : "circular",
    borderWidth: props.floating ? workbenchLayout.chromeBorderWidth : 0,
    borderColor: props.border ?? token("color.border.subtle"),
    backgroundColor: props.fill ?? token("color.surface.scene"),
    boxShadow: props.floating || props.joinsSidebar ? props.shadow : undefined,
  }}>
    {props.children}
  </View>;
}

/** Full-width title row with native drag and caption button clearance. */
export function WorkbenchTitleBar(props: {
  title: string;
  leading?: JSX.Element;
  fill?: string;
  border?: string;
  titleStyle?: TextStyle;
  testID?: string;
}) {
  return <TitleBar testID={props.testID} style={{
    minHeight: workbenchLayout.topBarHeight, flexShrink: 0,
    backgroundColor: props.fill ?? token("color.surface.chrome"),
    borderBottomWidth: workbenchLayout.chromeBorderWidth,
    borderColor: props.border ?? token("color.border.subtle"),
  }}>
    <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: space(3), paddingRight: space(2),
      gap: space(2), minWidth: 0, flexShrink: 1 }}>
      {props.leading}
      <Text style={{ ...(props.titleStyle ?? textRecipe("type.label.md")), flexShrink: 1, minWidth: 0,
        numberOfLines: 1, textOverflow: "ellipsis" }}>{props.title}</Text>
    </View>
  </TitleBar>;
}
