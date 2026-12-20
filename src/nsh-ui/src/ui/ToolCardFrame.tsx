import { signal, View, type ContextMenuEvent, type JSX } from "nsh";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { FlowDisclosureRow, ToolCardDetails, ToolCardSurface } from "../../../../design-system/packages/nsh-ui/src/conversation";
import { designTokens } from "../generated/designTokens";
import { compactLayout, componentAppearance, designControlColors, layout, palette, space, textLineHeight } from "../theme";
import { Icon } from "./icons";
import {
  MOTION_DURATION,
  MorphSlot,
  SmoothDisclosure,
  paintTransition,
  pressTransition,
  rotatingChevronStyle,
} from "./motion";
import { resolveTooltip, focusRingStyle } from "./primitives";

export const toolCardMetrics = designTokens.metrics.toolCard;
const metrics = toolCardMetrics;

export function toolCardHeaderHeight(): number {
  if (compactLayout()) return layout.touchTarget;
  return textLineHeight(metrics.ambientBodySize, metrics.ambientBodyLineHeight);
}

export function ToolCardFrame(props: {
  name: string;
  expanded: boolean;
  canExpand: boolean;
  muted: boolean;
  confirmation: boolean;
  hint?: string;
  headerMinHeight?: number;
  /** Optional state key for in-place leading icon morphs (e.g. spinner → settled icon). */
  leadingKey?: string;
  live?: boolean;
  onToggle: () => void;
  onHeaderContextMenu?: (event: ContextMenuEvent) => void;
  leading: JSX.Element;
  summary: (engaged: () => boolean) => JSX.Element;
  actions?: JSX.Element;
  body: () => JSX.Element;
}) {
  const expanded = () => props.canExpand && props.expanded;
  const hovered = signal(false);
  const focused = signal(false);
  const engaged = () => hovered() || focused();
  const inlineAffordance = () => props.canExpand && (expanded() || engaged() || compactLayout());

  return (
    <UiTheme.Provider value={componentAppearance()}>
    <ToolCardSurface testID="tool-card" confirmation={props.confirmation}
      mutedOpacity={props.muted ? designControlColors()?.mutedOpacity ?? 0.75 : undefined}
      style={paintTransition(MOTION_DURATION.base)}>
      <SmoothDisclosure
        open={expanded}
        contentGap={space.sm}
        content={() => (
          <ToolCardDetails>{props.body()}</ToolCardDetails>
        )}
      >
        <View onContextMenu={props.onHeaderContextMenu} style={{
          flexDirection: "row", minWidth: 0, alignItems: "center", gap: space.xs,
          paddingRight: space.sm,
        }}>
          <FlowDisclosureRow label={`tool-card-${props.name}`}
            accessibilityHint={props.hint}
            expanded={expanded()}
            tooltip={resolveTooltip(props.hint)}
            onPress={props.canExpand ? props.onToggle : undefined}
            onMouseEnter={() => hovered.set(true)}
            onMouseLeave={() => hovered.set(false)}
            onFocus={() => focused.set(true)}
            onBlur={() => focused.set(false)}
            style={{
              flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center",
              gap: metrics.iconGap,
              minHeight: Math.max(toolCardHeaderHeight(), props.headerMinHeight ?? 0),
              paddingLeft: 0,
              paddingVertical: 0,
              ...pressTransition(),
            }}
            hoverStyle={props.canExpand ? { backgroundColor: palette().surfaceSubtle } : undefined}
            focusVisibleStyle={props.canExpand ? focusRingStyle() : undefined}>
            <If
              when={Boolean(props.live)}
              else={
                <View
                  style={{
                    width: metrics.iconSlot, height: metrics.iconSlot, flexShrink: 0,
                    alignItems: "center", justifyContent: "center",
                  }}
                >
                  <If when={inlineAffordance()} else={props.leading}>
                    <View style={rotatingChevronStyle(expanded())}>
                      <Icon name="chevron-right" size={metrics.iconSize} color={palette().textSecondary} />
                    </View>
                  </If>
                </View>
              }
            >
              <MorphSlot
                morphKey={() => (inlineAffordance() ? "chevron" : (props.leadingKey ?? "icon"))}
                mode="scale"
                duration={MOTION_DURATION.fast}
                style={{
                  width: metrics.iconSlot, height: metrics.iconSlot, flexShrink: 0,
                  alignItems: "center", justifyContent: "center",
                }}
              >
                <If when={inlineAffordance()} else={props.leading}>
                  <View style={rotatingChevronStyle(expanded())}>
                    <Icon name="chevron-right" size={metrics.iconSize} color={palette().textSecondary} />
                  </View>
                </If>
              </MorphSlot>
            </If>
            {props.summary(engaged)}
          </FlowDisclosureRow>
          {props.actions}
        </View>
      </SmoothDisclosure>
    </ToolCardSurface>
    </UiTheme.Provider>
  );
}
