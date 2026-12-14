import { signal, type JSX } from "nsh";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { TabGroup as LibraryTabGroup } from "../../../../design-system/packages/nsh-ui/src/controls";
import { compactLayout, componentAppearance, designControlColors, layout, palette, radii, space } from "../theme";
import { designTokens } from "../generated/designTokens";
import { SelectionCapsule, type CapsuleFrame } from "./motion";

export function TabGroup<T extends string>(props: {
  items: ReadonlyArray<{ value: T; label: string; accessibilityLabel?: string; badge?: string | number; disabled?: boolean; testID?: string; icon?: JSX.Element }>;
  value: T;
  size?: "sm" | "md";
  variant?: "outline" | "quiet";
  wrap?: boolean;
  accessibilityLabel?: string;
  onChange: (value: T) => void;
}) {
  const quiet = () => props.variant !== "outline";
  const frames = signal<Record<string, CapsuleFrame>>({});
  const recordFrame = (value: T, target: CapsuleFrame) => {
    // The indicator follows the label, not the entire touch row.
    const height = compactLayout() ? Math.min(target.height, layout.phoneTabHeight) : target.height;
    const frame = { ...target, y: target.y + (target.height - height) / 2, height };
    const old = frames()[value];
    if (old && old.x === frame.x && old.y === frame.y && old.width === frame.width && old.height === frame.height) return;
    frames.update(current => ({ ...current, [value]: frame }));
  };
  return <UiTheme.Provider value={UiTheme() ?? componentAppearance()}>
    <LibraryTabGroup items={props.items} value={props.value} onChange={props.onChange}
      label={props.accessibilityLabel} size={props.size} wrap={props.wrap}
      variant={quiet() ? "quiet" : "surface"}
      style={quiet() ? { gap: space.hair } : undefined}
      selectionIndicator={{
        ready: () => compactLayout() || Boolean(frames()[props.value]),
        recordFrame,
        view: <SelectionCapsule testID={props.accessibilityLabel ? props.accessibilityLabel + "-indicator" : undefined}
          value={() => props.value} frames={frames} style={() => ({
          borderRadius: quiet() ? radii.md : designTokens.metrics.tabGroup.radius,
          borderCurve: "continuous",
          backgroundColor: designControlColors()?.rowSelection ?? palette().panelHover,
        })} />,
      }}
      minimumItemHeight={compactLayout() ? layout.touchTarget : undefined} />
  </UiTheme.Provider>;
}
