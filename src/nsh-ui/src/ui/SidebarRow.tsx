import { type JSX, type ViewProps } from "nsh";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { NavigationItem, NavigationLabel } from "../../../../design-system/packages/nsh-ui/src/navigation";
import { designTokens } from "../generated/designTokens";
import { compactLayout, componentChromeAppearance, layout, palette, space } from "../theme";
import { Icon, type IconName } from "./icons";
import { TooltipBubble } from "./primitives";

export function SidebarRow(props: {
  label: string;
  variant?: "search";
  icon?: IconName;
  leading?: JSX.Element;
  active: boolean;
  accessibilityLabel?: string;
  testID?: string;
  trailing?: JSX.Element;
  disabled?: boolean;
  tooltip?: string;
  touchSized?: boolean;
  onPress: () => void;
  onContextMenu?: ViewProps["onContextMenu"];
  onLongPress?: ViewProps["onLongPress"];
}) {
  const tip = () => {
    const trimmed = props.tooltip?.trim() ?? "";
    if (!trimmed || trimmed === props.label.trim() || compactLayout()) return undefined;
    return <TooltipBubble text={trimmed} />;
  };
  return (
    <UiTheme.Provider value={componentChromeAppearance()}>
      <NavigationItem label={props.accessibilityLabel ?? props.label} testID={props.testID} selected={props.active}
        variant={props.variant} disabled={props.disabled} tooltip={tip()} onPress={props.onPress}
        onContextMenu={props.onContextMenu} onLongPress={props.onLongPress}
        height={props.touchSized ? layout.touchTarget : undefined} leadingSize={designTokens.metrics.navigationPanel.iconSize}
        surfaceHeight={compactLayout() && props.touchSized ? layout.phoneFieldHeight : undefined}
        endContent={props.trailing}
        leading={
          <If when={props.leading} else={<Icon name={props.icon ?? "inbox"} size={space.lg} color={palette().chromeTextMuted} />}>
            {props.leading}
          </If>
        }>
        <NavigationLabel selected={props.active} muted={props.disabled || props.variant === "search"}>{props.label}</NavigationLabel>
      </NavigationItem>
    </UiTheme.Provider>
  );
}
