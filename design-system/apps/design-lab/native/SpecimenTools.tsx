import { cleanup, host, signal, View, windowSize, type JSX } from "nsh";
import { Button, Glyph, Switch, TextLabel, token } from "@openbitfun/nsh-ui";
import { editableTokenCatalog } from "../src/token-editor/catalog";
import type { LabTranslate } from "../src/nativeLabContract";
import { LabText, size, space } from "./chrome";

const byName = new Map(editableTokenCatalog.map(item => [item.name, item]));

export function cssToken(name: string) {
  const entry = byName.get(name);
  if (!entry) throw new Error("Unknown Design Lab token: " + name);
  return "var(" + entry.cssVariable + ")";
}

export const compact = () => windowSize().width <= 600;
export const condensed = () => windowSize().width <= 1100;
export const rule = () => ({ borderWidth: size("border.width.default"), borderColor: token("color.border.subtle") });
export const copyGlyph = ["M8 8h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1ZM3 16H2V2h14v1"];
export const checkGlyph = ["m5 12 4 4L19 6"];
export const replayGlyph = ["M3 11a9 9 0 1 1 3 8M3 4v7h7"];

export function Code(props: { children?: JSX.Element; tone?: "secondary" | "muted" }) {
  return <LabText role="code.sm" tone={props.tone ?? "secondary"}>{props.children}</LabText>;
}

export function CopyAction(props: { t: LabTranslate; label: string; value: string; textLabel?: boolean; actionLabel?: string; stretch?: boolean }) {
  const state = signal<"idle" | "copied" | "failed">("idle");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  cleanup(() => { revision++; clearTimeout(timer); });

  function copy() {
    const request = ++revision;
    clearTimeout(timer);
    state.set("idle");
    const finish = (next: "copied" | "failed") => {
      if (request !== revision) return;
      state.set(next);
      timer = setTimeout(() => state.set("idle"), 2000);
    };
    void host.call("lab.copy", { text: props.value }).then(() => finish("copied"), () => finish("failed"));
  }

  return (
    <Button size="sm" variant={props.stretch ? "outline" : "quiet"}
      label={props.actionLabel ?? props.t("foundations.copy", { name: props.label })} onPress={copy}
      style={{ minHeight: size(props.stretch ? "control.height.md" : "control.height.sm"), paddingHorizontal: props.stretch ? space(2) : 0,
        minWidth: 0, alignSelf: props.stretch ? "stretch" : "flex-start" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), flex: props.stretch ? 1 : undefined, minWidth: 0,
        justifyContent: props.stretch ? "space-between" : "flex-start" }} accessibilityLiveRegion="polite">
        <If when={state() === "idle"} else={<LabText role="label.sm">{props.t(state() === "copied" ? "detail.copied" : "detail.copyUnavailable")}</LabText>}>
          <If when={props.textLabel} else={<LabText role="code.sm" tone="secondary" lines={props.stretch ? 1 : undefined}>{props.label}</LabText>}>
            <LabText role="label.sm">{props.label}</LabText>
          </If>
        </If>
        <Glyph paths={state() === "copied" ? checkGlyph : copyGlyph} size={14} tone="muted" />
      </View>
    </Button>
  );
}

export function TokenCopy(props: { t: LabTranslate; name: string }) {
  return <CopyAction t={props.t} label={props.name} value={cssToken(props.name)} />;
}

export function LabSwitch(props: { value: boolean; label: string; showLabel?: boolean; disabled?: boolean; onChange: (value: boolean) => void }) {
  return (
    <Switch value={props.value} label={props.showLabel ? props.label : undefined} accessibilityLabel={props.label} disabled={props.disabled} onChange={props.onChange}
      metrics={{
        trackWidth: size("control.switch.trackWidth"), trackHeight: size("control.switch.trackHeight"),
        thumbSize: size("control.switch.thumbSize"), thumbInset: size("control.switch.thumbInset"),
        thumbTravel: size("control.switch.thumbTravel"),
      }} gap={space(2)} radius={size("radius.pill")} disabledOpacity={0.48}
      trackColor={token(props.value ? "color.control.switch.trackChecked" : "color.control.switch.track")}
      thumbColor={token("color.control.switch.thumb")}
      focusVisibleStyle={{ outlineColor: token("color.focus.ring"), outlineOffset: 2, outlineWidth: 2 }}
      labelStyle={{ fontSize: size("type.label.sm.fontSize"), color: token("color.content.secondary") }} />
  );
}

export function SampleNumber(props: { children?: JSX.Element; size?: number }) {
  return <TextLabel size={props.size ?? 30} lineHeight={(props.size ?? 30) * 1.2} weight="600">{props.children}</TextLabel>;
}
