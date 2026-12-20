import { effect, signal, View, type JSX, type StyleProp, type ViewProps, type ViewRef, type ViewStyle } from "nsh";
import { Button as NativeButton } from "nsh/base";
import { focusPaint, sizeToken, space, TextLabel, textRecipe, token, useAppearance, type Tone } from "./appearance";
import { Button, type ButtonSize, type ButtonVariant } from "./controls";
import { RollingText } from "./content";
import { MOTION_DURATION, paintTransition, pressTransition, tactileActiveStyle } from "./motion";
import { cardFrameStyle } from "./surfaces";
import { resolveTooltipElement } from "./tooltipBubble";

interface ActionProps {
  label: string;
  leading?: JSX.Element;
  endContent?: JSX.Element;
  actions?: JSX.Element;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
  tone?: "neutral" | "danger";
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

type ActionItemProps = ActionProps & {
  children?: JSX.Element;
  shortcut?: JSX.Element;
  layout?: "menu" | "row" | "indented-row";
  accessory?: JSX.Element;
  touch?: boolean;
  tooltip?: ViewProps["tooltip"];
};

export function ActionItem(props: ActionItemProps) {
  return <If when={props.layout === "row" || props.layout === "indented-row"} else={<MenuActionItem {...props} />}>
    <RowActionItem {...props} />
  </If>;
}

function MenuActionItem(props: ActionItemProps) {
  const hover = () => token(props.tone === "danger" ? "color.status.danger.surface" : "color.action.neutral.surfaceHover");
  return <View style={[{ flexDirection: "row", alignItems: "center", minWidth: 0,
    minHeight: sizeToken("control.height.sm"), gap: space(1), paddingHorizontal: space(2),
    borderRadius: sizeToken("radius.base"), opacity: props.disabled ? 0.5 : 1,
    backgroundColor: props.selected ? token("color.selection.surface") : "transparent" }, props.style]}
    hoverStyle={props.disabled ? undefined : { backgroundColor: hover() }}>
    <NativeButton testID={props.testID} accessibilityLabel={props.label} selected={props.selected} disabled={props.disabled}
      onPress={props.onPress} focusVisibleStyle={focusPaint(-2)} activeStyle={{ backgroundColor: hover() }}
      style={{ flex: 1, alignSelf: "stretch", flexDirection: "row", alignItems: "center", minWidth: 0, gap: space(2), cursor: "pointer" }}>
      {props.leading}
      <View style={{ flex: 1, minWidth: 0 }}><If when={props.children != null} else={<TextLabel
        tone={props.tone === "danger" ? "danger" : undefined} size={sizeToken("type.label.md.fontSize")}
        style={{ numberOfLines: 1, textOverflow: "ellipsis", userSelect: "none" }}>{props.label}</TextLabel>}>
        {props.children}
      </If></View>
      {props.shortcut}{props.endContent}
    </NativeButton>
    {props.actions}
  </View>;
}

function RowActionItem(props: ActionItemProps) {
  const hovered = signal(false);
  // A virtualized list may reuse the row for a different item.
  effect(() => {
    void props.label;
    hovered.set(false);
  });

  const indented = () => props.layout === "indented-row";
  const split = () => props.actions != null || props.accessory != null;
  const radius = () => sizeToken("radius.xs");
  const color = () => token(props.selected ? "color.accent.surfaceSubtle" : "color.action.neutral.surfaceHover");
  const frame = (): ViewStyle => ({
    flexDirection: "row", alignItems: "center", minWidth: 0,
    minHeight: props.touch ? 44 : indented() ? 24 : split() ? 32 : 28,
    gap: space(indented() || split() ? 2 : 1),
    paddingLeft: space(indented() ? 6 : 2), paddingRight: space(split() ? 1 : 2),
    paddingVertical: indented() ? undefined : space(1),
    borderRadius: radius(), borderCurve: "continuous",
    backgroundColor: props.selected ? color() : "transparent",
    ...paintTransition(MOTION_DURATION.fast),
  });
  const press = (): ViewStyle => ({ cursor: props.disabled ? "default" : "pointer", userSelect: "none" });
  const hover = () => props.disabled ? undefined : { backgroundColor: color() };
  const content = () => <>
    {props.leading}
    {props.children ?? <TextLabel>{props.label}</TextLabel>}
    {props.shortcut}
    {props.endContent}
  </>;
  return <If when={split()} else={
    <View role="button" testID={props.testID} accessibilityLabel={props.label} accessibilityState={{ selected: props.selected }}
      tooltip={resolveTooltipElement(props.tooltip)} disabled={props.disabled} onPress={props.onPress}
      style={[frame(), press(), props.style]} hoverStyle={hover()} focusVisibleStyle={focusPaint()}
      activeStyle={indented() ? undefined : { opacity: 0.88 }}>
      {content()}
    </View>
  }>
    <View style={[frame(), props.style]} hoverStyle={hover()}
      onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}>
      {props.accessory}
      <View role="button" testID={props.testID} accessibilityLabel={props.label} accessibilityState={{ selected: props.selected }}
        tooltip={resolveTooltipElement(props.tooltip)} disabled={props.disabled} onPress={props.onPress}
        style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space(2),
          paddingVertical: space(1), borderRadius: radius(), ...press(), ...paintTransition(MOTION_DURATION.fast) }}
        activeStyle={{ opacity: 0.88 }} focusVisibleStyle={focusPaint()}>
        {content()}
      </View>
      <If when={props.actions != null}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(1), flexShrink: 0,
          opacity: props.touch || props.selected || hovered() ? 1 : 0.72, ...paintTransition(MOTION_DURATION.fast) }}>
          {props.actions}
        </View>
      </If>
    </View>
  </If>;
}

type ActionCardProps = ActionProps & {
  title?: string;
  description?: string;
  size?: "sm" | "md";
  layout?: "panel" | "row";
  children?: JSX.Element;
  actionPlacement?: "bottom" | "trailing";
  actionRef?: (node: ViewRef | null) => void;
  touch?: boolean;
};

export function ActionCard(props: ActionCardProps) {
  return <If when={props.layout === "panel"} else={<RowActionCard {...props} />}>
    <PanelActionCard {...props} />
  </If>;
}

function PanelActionCard(props: ActionCardProps) {
  const trailing = () => props.actionPlacement === "trailing";
  return <View style={[{
    minWidth: 0, justifyContent: "space-between", gap: space(3), padding: space(4),
    flexDirection: trailing() ? "row" : "column", alignItems: trailing() ? "flex-start" : "stretch",
    ...cardFrameStyle({ radius: sizeToken("radius.lg") }), ...paintTransition(MOTION_DURATION.fast),
  }, props.style]} hoverStyle={props.touch || props.disabled ? undefined : {
    backgroundColor: token("color.action.neutral.surfaceHover"), borderColor: token("color.border.default"),
  }}>
    <View ref={node => props.actionRef?.(node)} role="button" testID={props.testID} accessibilityLabel={props.label}
      accessibilityDescription={props.description} accessibilityState={{ selected: props.selected }}
      onPress={props.onPress} disabled={props.disabled}
      style={{ flexGrow: 1, flexBasis: trailing() ? 0 : undefined, minWidth: 0, gap: space(2),
        borderRadius: sizeToken("radius.sm"), cursor: props.disabled ? "default" : "pointer", userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast) }}
      activeStyle={tactileActiveStyle(0.99)} focusVisibleStyle={focusPaint()}>
      {props.children ?? <TextLabel>{props.title ?? props.label}</TextLabel>}
    </View>
    <If when={props.actions != null}><View style={{ flexShrink: 0 }}>{props.actions}</View></If>
  </View>;
}

function RowActionCard(props: ActionCardProps) {
  const metric = (name: string) => sizeToken(`control.actionCard.${name}`);
  return <View style={[{ alignSelf: "stretch", minWidth: 0, flexDirection: "row", alignItems: "center",
    minHeight: metric(`${props.size ?? "md"}MinBlockSize`), borderRadius: metric("radius"), borderWidth: 1,
    borderColor: props.selected ? token("color.border.default") : "transparent",
    backgroundColor: token(props.selected ? "color.selection.surface" : "color.actionCard.background"), opacity: props.disabled ? 0.5 : 1,
  }, props.style]} hoverStyle={props.disabled ? undefined : { backgroundColor: token("color.action.neutral.surfaceHover"), borderColor: token("color.border.default") }}>
    <NativeButton testID={props.testID} accessibilityLabel={props.label} selected={props.selected} disabled={props.disabled}
      onPress={props.onPress} focusVisibleStyle={focusPaint(-1)} activeStyle={{ backgroundColor: token("color.action.neutral.surfacePressed") }}
      style={{ flex: 1, minWidth: 0, alignSelf: "stretch", borderRadius: metric("radius"), flexDirection: "row", alignItems: "center",
        gap: metric("gap"), paddingHorizontal: metric("paddingInline"), paddingVertical: metric("paddingBlock"), cursor: "pointer" }}>
      <If when={props.leading != null}>
        <View style={{ width: metric("leadingSize"), height: metric("leadingSize"), flexShrink: 0,
          alignItems: "center", justifyContent: "center" }}>{props.leading}</View>
      </If>
      <View style={{ flex: 1, minWidth: 0, gap: metric("contentGap") }}>
        <TextLabel size={sizeToken("type.heading.section.fontSize")} weight="600" tone={props.tone === "danger" ? "danger" : undefined}
          style={{ numberOfLines: 1, textOverflow: "ellipsis", userSelect: "none" }}>{props.title ?? props.label}</TextLabel>
        <If when={props.description}>
          <RollingText text={props.description!} size={sizeToken("type.body.sm.fontSize")} />
        </If>
      </View>
      {props.endContent}
    </NativeButton>
    <If when={props.actions != null}><View style={{ alignSelf: "stretch", flexDirection: "row", alignItems: "center", flexShrink: 0,
      paddingRight: metric("actionsPaddingInlineEnd"), gap: metric("actionsGap") }}>{props.actions}</View></If>
  </View>;
}

export function Capsule(props: { label?: string; onPress?: () => void; children?: JSX.Element; leading?: JSX.Element;
  action?: { label: string; onPress: () => void; icon?: JSX.Element; disabled?: boolean }; layout?: "single" | "split";
  splitSizing?: "content" | "equal"; size?: ButtonSize; variant?: ButtonVariant; disabled?: boolean; style?: StyleProp<ViewStyle> }) {
  const radius = () => sizeToken("radius.pill");
  const split = () => props.layout === "split" && props.action != null;
  const equal = () => split() && props.splitSizing !== "content";
  return <View style={[{ minWidth: 0, maxWidth: "100%", width: equal() ? "100%" : undefined,
    flexDirection: "row", alignItems: "center", borderRadius: radius(), columnGap: split() ? 0 : space(1) }, props.style]}>
    <If when={props.label && props.onPress} else={props.children}>
      <Button label={props.label!} size={props.size ?? "sm"} variant={props.variant ?? "fill"} leading={props.leading}
        onPress={props.onPress!} disabled={props.disabled} labelBehavior="overflow"
        style={{ flex: equal() ? 1 : undefined, minWidth: 0, borderTopRightRadius: split() ? 0 : radius(), borderBottomRightRadius: split() ? 0 : radius() }} />
    </If>
    <If when={props.action}>{action => <Button label={action().label} size={props.size ?? "sm"} variant={props.variant ?? "fill"}
      disabled={props.disabled || action().disabled} onPress={action().onPress}
      style={{ flex: equal() ? 1 : undefined, minWidth: 0, borderTopLeftRadius: split() ? 0 : radius(), borderBottomLeftRadius: split() ? 0 : radius() }}>
      {action().icon}
    </Button>}</If>
  </View>;
}

export function LauncherButton(props: { label: string; leading?: JSX.Element; onPress: () => void; disabled?: boolean;
  selected?: boolean; tooltip?: string; testID?: string }) {
  const metric = (name: string) => sizeToken(`control.launcherButton.${name}`);
  return <Button label={props.label} onPress={props.onPress} disabled={props.disabled} selected={props.selected}
    testID={props.testID} tooltip={props.tooltip} leading={props.leading} variant="fill" labelBehavior="overflow"
    style={{ minWidth: metric("minInlineSize"), minHeight: metric("blockSize"), gap: metric("gap"),
      paddingHorizontal: metric("paddingInline"), borderRadius: metric("radius") }} />;
}

export function ActivityItem(props: { title: string; description?: string; timestamp?: string; leading?: JSX.Element;
  actions?: JSX.Element; status?: JSX.Element; tone?: Tone; selected?: boolean; onPress?: () => void; style?: StyleProp<ViewStyle> }) {
  const content = <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
    <TextLabel weight="600" tone={props.tone}>{props.title}</TextLabel>
    <If when={props.description}>{description => <TextLabel size={13} tone="secondary">{description()}</TextLabel>}</If>
  </View>;
  const metadata = <View style={{ alignItems: "flex-end", gap: space(1) }}>
    {props.status}<If when={props.timestamp}>{time => <TextLabel size={11} tone="muted">{time()}</TextLabel>}</If>
  </View>;
  return <If when={props.onPress} else={<View style={[{ flexDirection: "row", minWidth: 0, alignItems: "flex-start", gap: space(3),
    padding: space(2) }, props.style]}>{props.leading}{content}{metadata}{props.actions}</View>}>
    <ActionItem label={props.title} onPress={props.onPress!} selected={props.selected} leading={props.leading}
      endContent={metadata} actions={props.actions} style={props.style}>{content}</ActionItem>
  </If>;
}

export function ChangeCount(props: { additions?: number; deletions?: number; format?: (count: number) => string;
  variant?: "badge" | "inline"; style?: StyleProp<ViewStyle>; testID?: string }) {
  const value = (count?: number) => (props.format ?? String)(Math.abs(count ?? 0));
  const textStyle = () => ({ ...textRecipe("type.meta"), fontVariant: ["tabular-nums"] as ["tabular-nums"] });
  const ink = (kind: "added" | "removed") => useAppearance().tokens[`color.codeChange.${kind}`] as string | undefined
    ?? token(kind === "added" ? "color.status.success.content" : "color.status.danger.content");
  return <View testID={props.testID} style={[{ flexDirection: "row", alignItems: "center", flexShrink: 0,
    paddingHorizontal: props.variant === "inline" ? 0 : sizeToken("control.changeCount.paddingInline"),
    paddingVertical: props.variant === "inline" ? 0 : sizeToken("control.changeCount.paddingBlock"),
    borderRadius: sizeToken("control.changeCount.radius"), gap: sizeToken("control.changeCount.gap"),
  }, props.style]}>
    <TextLabel style={{ ...textStyle(), color: ink("added") }}>+{value(props.additions)}</TextLabel>
    <TextLabel style={{ ...textStyle(), color: ink("removed") }}>-{value(props.deletions)}</TextLabel>
  </View>;
}
