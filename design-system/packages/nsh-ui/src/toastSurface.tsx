import { platform, signal, View, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { sizeToken, space, TextLabel, token, useAppearance } from "./appearance";
import { IconButton } from "./controls";
import type { AlertTone } from "./feedback";
import { Icon, type LibraryIconName } from "./icon";

const toastIcons = {
  neutral: "info", info: "info", success: "check-circle", warning: "warning", danger: "alert-circle",
} as const satisfies Record<Exclude<AlertTone, "error">, LibraryIconName>;

function ToastText(props: { text: string; heading: boolean; testID?: string }) {
  const size = () => useAppearance().scaleText?.(13) ?? 13;
  return <TextLabel testID={props.testID} size={size()} weight={props.heading ? "600" : "500"}
    lineHeight={Math.round(size() * 1.4)}
    style={{ minWidth: 0, numberOfLines: 3, textOverflow: "ellipsis" }}>{props.text}</TextLabel>;
}

/** A toast's presentation. The caller controls its placement, lifetime, and actions. */
export function ToastSurface(props: {
  title?: string;
  message?: string;
  tone?: AlertTone;
  icon?: LibraryIconName;
  actions?: JSX.Element;
  closeLabel?: string;
  onDismiss?: () => void;
  copyLabel?: string;
  copiedLabel?: string;
  onCopy?: (text: string) => Promise<boolean>;
  surfaceColor?: string;
  compact?: boolean;
  announce?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const hovered = signal(false);
  const copyFocused = signal(false);
  const copied = signal(false);
  const touchFirst = platform.os === "ios" || platform.os === "android";
  const tone = () => props.tone === "error" ? "danger" : props.tone ?? "info";
  const assertive = () => tone() === "danger" || tone() === "warning";
  const closable = () => Boolean(props.closeLabel && props.onDismiss);
  const copyVisible = () => touchFirst || hovered() || copyFocused();
  const copyLabel = () => (copied() && props.copiedLabel) || props.copyLabel || "";
  const controlSize = () => sizeToken("control.button.xsHeight");
  const copy = async () => {
    copied.set(await props.onCopy?.([props.title, props.message].filter(Boolean).join("\n")) === true);
  };

  return <View testID={props.testID} role={props.announce === false ? undefined : assertive() ? "alert" : "region"}
    accessibilityLabel={props.accessibilityLabel ?? props.title ?? props.message}
    accessibilityLiveRegion={props.announce === false ? undefined : assertive() ? "assertive" : "polite"}
    onMouseLeave={() => { hovered.set(false); copied.set(false); }}
    style={[{ flexDirection: "row", alignItems: "center",
      width: props.compact ? "100%" : undefined, maxWidth: props.compact ? "100%" : 380,
      paddingVertical: space(3), paddingHorizontal: space(4),
      borderRadius: sizeToken("radius.lg"), borderCurve: "continuous", borderWidth: sizeToken("border.width.default"),
      borderColor: token(tone() === "neutral" ? "color.border.default" : `color.status.${tone()}.border`),
      backgroundColor: props.surfaceColor ?? token("color.surface.raised"),
      boxShadow: token("shadow.overlay"), pointerEvents: "box-none" }, props.style]}>
    <View style={{ marginRight: space(2), flexShrink: 0, pointerEvents: "none" }}>
      <Icon name={props.icon ?? toastIcons[tone()]} size={15}
        tint={token(tone() === "neutral" ? "color.content.secondary" : `color.status.${tone()}.content`)} />
    </View>
    <View style={{ flex: 1, minWidth: 0, gap: space(1), pointerEvents: "box-none" }}>
      <View selectable onMouseEnter={() => hovered.set(true)} style={{ minWidth: 0, gap: space(1), userSelect: "text" }}>
        <If when={props.title && props.message}><ToastText text={props.title!} heading /></If>
        <ToastText text={props.message ?? props.title ?? ""} heading={!props.message} testID="toast-message" />
      </View>
      {props.actions}
    </View>
    <If when={props.onCopy && props.copyLabel}>
      <View onFocusIn={() => copyFocused.set(true)} onFocusOut={() => copyFocused.set(false)}
        style={{ flexDirection: "row", alignItems: "center", alignSelf: "stretch", flexShrink: 0,
          width: copyVisible() ? space(2) + controlSize() : 0, opacity: copyVisible() ? 1 : 0,
          pointerEvents: copyVisible() ? "auto" : "none" }}>
        <View testID="toast-copy-gap" style={{ width: space(2), flexShrink: 0, alignSelf: "stretch" }} />
        <IconButton testID="toast-copy" label={copyLabel()} name={copied() ? "check" : "copy"}
          size="xs" tooltip={copyLabel()} onPress={() => void copy()} />
      </View>
    </If>
    <If when={closable()}>
      <IconButton testID="toast-dismiss" label={props.closeLabel!} name="close" iconSize={12}
        shape="square" size="xs" variant="quiet" onPress={() => props.onDismiss?.()} style={{ marginLeft: space(2) }} />
    </If>
  </View>;
}
