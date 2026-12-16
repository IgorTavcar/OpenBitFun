import { Scroll, signal, View, windowSize, type JSX, type StyleProp, type ViewStyle } from "nsh";
import { TextLabel, token } from "./appearance";
import { desktopWheelLineHeight } from "./motion";

const spacing = (step: number) => Number.parseFloat(token(`space.${step}`));

export function SetupWizard(props: {
  title: string;
  headerActions?: JSX.Element;
  guideLabel: string;
  step: { label: string; progress: string; title: string; description: string };
  contained?: boolean;
  footer?: JSX.Element;
  children: JSX.Element;
  style?: StyleProp<ViewStyle>;
}) {
  const width = signal(windowSize().width);
  const stacked = () => width() <= 640;
  const sidebarWidth = () => Math.max(240, width() * (0.9 / 2.2));
  const background = () => token("color.surface.chrome");
  const contentPadding = () => spacing(stacked() ? 5 : 8);
  const headerPadding = () => ({ paddingHorizontal: stacked() ? spacing(4) : spacing(8), paddingVertical: stacked() ? spacing(4) : spacing(6) });
  const form = () => <View style={{ flex: 1, minHeight: 0, padding: contentPadding(),
    justifyContent: props.contained || stacked() ? "flex-start" : "center" }}>{props.children}</View>;

  return <View onLayout={event => width.set(event.bounds.size.width)} testID="setup-wizard-surface" style={[{
    minWidth: 0, height: Math.min(780, windowSize().height * 0.84), overflow: "hidden", backgroundColor: token("color.surface.scene"),
  }, props.style]}>
    <View style={{ flexDirection: "row", alignItems: "stretch" }}>
      <View style={{ ...headerPadding(), justifyContent: "center", minWidth: 0, width: stacked() ? undefined : sidebarWidth(),
        flex: stacked() ? 1 : undefined, backgroundColor: background() }}>
        <TextLabel heading={2} size={Number.parseFloat(token("type.heading.dialog.fontSize"))} weight="600">{props.title}</TextLabel>
      </View>
      <View style={{ ...headerPadding(), flex: stacked() ? undefined : 1, justifyContent: "flex-end", alignItems: "center",
        flexDirection: "row", gap: spacing(2), backgroundColor: stacked() ? background() : undefined }}>{props.headerActions}</View>
    </View>
    <View style={{ flex: 1, minHeight: 0, flexDirection: stacked() ? "column" : "row" }}>
      <Scroll wheelLineHeight={desktopWheelLineHeight()} role="region" accessibilityLabel={props.guideLabel} style={{ width: stacked() ? undefined : sidebarWidth(),
        maxHeight: stacked() ? Math.min(180, windowSize().height * 0.24) : undefined, minHeight: 0, flexShrink: 0, backgroundColor: background() }}
        contentStyle={{ flexGrow: 1, gap: spacing(stacked() ? 4 : 8), padding: contentPadding() }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing(3) }}>
          <TextLabel size={12} tone="muted">{props.guideLabel}</TextLabel>
          <TextLabel size={12} tone="muted">{props.step.progress}</TextLabel>
          <TextLabel size={12} weight="600">{props.step.label}</TextLabel>
        </View>
        <View style={{ flex: 1, justifyContent: "center", gap: spacing(3) }}>
          <TextLabel heading={3} size={18} weight="600">{props.step.title}</TextLabel>
          <TextLabel size={13} tone="secondary">{props.step.description}</TextLabel>
        </View>
      </Scroll>
      <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
        <If when={props.contained} else={<Scroll wheelLineHeight={desktopWheelLineHeight()} style={{ flex: 1, minHeight: 0 }} contentStyle={{ flexGrow: 1 }}>{form()}</Scroll>}>
          {form()}
        </If>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap",
          gap: spacing(2), paddingHorizontal: contentPadding(), paddingVertical: spacing(4) }}>{props.footer}</View>
      </View>
    </View>
  </View>;
}
