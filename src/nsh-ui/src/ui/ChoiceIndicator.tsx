import type { JSX, StyleProp, ViewStyle } from "nsh";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { Checkbox, ChoiceMark } from "../../../../design-system/packages/nsh-ui/src/forms";
import { componentAppearance } from "../theme";

/** The check or radio mark inside an already accessible, pressable row. */
export function ChoiceIndicator(props: {
  kind: "checkbox" | "radio";
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  size?: "md" | "lg";
  style?: StyleProp<ViewStyle>;
}) {
  return <UiTheme.Provider value={UiTheme() ?? componentAppearance()}>
    <ChoiceMark {...props} />
  </UiTheme.Provider>;
}

export function ChoiceCheckbox(props: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  accessibilityLabel: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  children?: JSX.Element;
  onChange: (checked: boolean) => void;
}) {
  return <UiTheme.Provider value={UiTheme() ?? componentAppearance()}>
    <Checkbox checked={props.checked} indeterminate={props.indeterminate} disabled={props.disabled}
      label={props.accessibilityLabel} testID={props.testID} onCheckedChange={props.onChange} style={props.style} indicatorOnly>
      {props.children}
    </Checkbox>
  </UiTheme.Provider>;
}
