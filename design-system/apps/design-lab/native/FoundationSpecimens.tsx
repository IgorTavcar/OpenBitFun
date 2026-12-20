import { signal, View } from "nsh";
import { Glyph, RadioOptions, TabGroup, token } from "@openbitfun/nsh-ui";
import type { LabTranslate } from "../src/nativeLabContract";
import { nonColorTokenCatalog } from "../src/token-editor/catalog";
import { icons, LabText, size, space } from "./chrome";
import { Code, compact, condensed, CopyAction, cssToken, LabSwitch, rule, SampleNumber, TokenCopy } from "./SpecimenTools";

const spacing = nonColorTokenCatalog.filter(item => /^space\.\d+$/.test(item.name))
  .sort((a, b) => Number(a.name.slice(6)) - Number(b.name.slice(6)));
const spaceViews = ["inline", "stack", "inset"] as const;
const surfaces = ["canvas", "panel", "subtle", "raised"] as const;
const contentRoles = ["primary", "secondary", "muted"] as const;
const corners = ["sm", "md", "lg", "xl", "pill"] as const;
const shadows = ["xs", "sm", "lg"] as const;
type SpecimenProps = { t: LabTranslate; value: (name: string) => string };

function Dot(props: { color: string; width?: number }) {
  return <View accessibilityElementsHidden style={[
    { width: props.width ?? 16, height: props.width ?? 16, borderRadius: size("radius.xs"), backgroundColor: props.color },
    rule(),
  ]} />;
}

export function ColorRelationships(props: SpecimenProps) {
  const selected = signal<typeof surfaces[number]>("panel");
  const name = () => "color.surface." + selected();
  return (
    <View style={{ gap: space(4) }}>
      <View style={[rule(), {
        flexDirection: compact() ? "column" : "row", alignItems: compact() ? "stretch" : "center",
        gap: space(condensed() ? 5 : 8), padding: space(condensed() ? 5 : 8),
        borderRadius: size("radius.lg"), backgroundColor: token(name()),
      }]}>
        <View style={{ flex: 1, minWidth: 0, gap: space(2) }}>
          <LabText heading={3} role="heading.section">{props.t("design.foundations")}</LabText>
          <LabText role="body.md" tone="secondary">{props.t("design.foundationsIntro")}</LabText>
          <LabText role="body.sm" tone="muted">{props.t("foundations.color.supporting")}</LabText>
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space(compact() ? 3 : 4), paddingTop: compact() ? space(4) : 0,
          borderTopWidth: compact() ? 1 : 0, borderColor: token("color.border.subtle") }}>
          <Each of={contentRoles}>{role => {
            const color = () => "color.content." + role();
            return (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), flexWrap: "wrap" }}>
                <Dot color={token(color())} />
                <View style={{ flexGrow: 1 }}><TokenCopy t={props.t} name={color()} /></View>
                <Code>{props.value(color())}</Code>
              </View>
            );
          }}</Each>
        </View>
      </View>
      <LabText role="body.xs" tone="secondary">{props.t("foundations.color.background")}</LabText>
      <RadioOptions label={props.t("foundations.color.background")} value={selected()} onChange={selected.set}
        items={surfaces.map(value => ({ value, label: "surface." + value }))}
        style={{ display: "grid", gridTemplateColumns: condensed() ? "repeat(2,minmax(0,1fr))" : "repeat(4,minmax(0,1fr))", gap: space(3) }}
        itemStyle={{ flexDirection: "row", alignItems: "center", padding: space(2), paddingHorizontal: space(3), gap: space(2),
          minHeight: size("control.height.lg"), borderWidth: 1, borderColor: "transparent", borderRadius: size("radius.md") }}
        selectedStyle={{ borderColor: token("color.border.strong"), backgroundColor: token("color.surface.subtle") }}>
        {item => <><Dot color={token("color.surface." + item().value)} /><Code>{item().label}</Code></>}
      </RadioOptions>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: space(4) }}>
        <LabText role="body.sm" tone="muted">{props.t("foundations.color.hint")}</LabText>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
          <TokenCopy t={props.t} name={name()} /><Code>{props.value(name())}</Code>
        </View>
      </View>
    </View>
  );
}

function SpacingObject(props: { label: string }) {
  return (
    <View style={{ width: space(16), height: space(12), borderWidth: 1, borderColor: token("color.border.strong"),
      backgroundColor: token("color.surface.subtle"), borderRadius: size("radius.md"), alignItems: "center", justifyContent: "center" }}>
      <Code>{props.label}</Code>
    </View>
  );
}

export function SpacingExplorer(props: SpecimenProps) {
  const selected = signal("space.4");
  const view = signal<typeof spaceViews[number]>("inline");
  const guides = signal(true);
  const value = () => props.value(selected());
  const gap = () => size(selected());
  const declaration = () => view() === "inset" ? "padding: " + cssToken(selected()) + ";"
    : "display: flex;\n" + (view() === "stack" ? "flex-direction: column;\n" : "") + "gap: " + cssToken(selected()) + ";";
  const caption = () => props.t(("foundations.space." + view() + "Description") as
    "foundations.space.inlineDescription" | "foundations.space.stackDescription" | "foundations.space.insetDescription", { value: value() });
  return (
    <View style={{ gap: space(4) }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: space(3) }}>
        <TabGroup label={props.t("foundations.space.arrangement")} value={view()} onChange={view.set} variant="surface" size="sm"
          items={spaceViews.map(item => ({ value: item, label: props.t("foundations.space." + item as
            "foundations.space.inline" | "foundations.space.stack" | "foundations.space.inset") }))} />
        <LabSwitch label={props.t("foundations.space.guides")} showLabel value={guides()} onChange={guides.set} />
      </View>
      <View role="tabpanel" accessibilityLabel={props.t("foundations.space.arrangement")} style={[rule(), {
        flexDirection: compact() ? "column" : "row", borderRadius: size("radius.lg"), overflow: "hidden",
        backgroundColor: token("color.surface.panel"),
      }]}>
        <View style={{ minWidth: 0, flex: 1 }}>
          <View role="image" accessibilityLabel={caption()} style={{
            minHeight: compact() ? 260 : 280, padding: space(compact() ? 4 : 6),
            justifyContent: "center", alignItems: "center",
          }}>
            <If when={view() === "inset"} else={
              <View style={{ flexDirection: view() === "stack" ? "column" : "row", alignItems: "center", justifyContent: "center" }}>
                <SpacingObject label="A" />
                <View style={{
                  width: view() === "stack" ? space(16) : gap(), height: view() === "stack" ? gap() : space(12),
                  borderColor: token("color.accent.border"), borderLeftWidth: guides() && view() === "inline" ? 1 : 0,
                  borderRightWidth: guides() && view() === "inline" ? 1 : 0, borderTopWidth: guides() && view() === "stack" ? 1 : 0,
                  borderBottomWidth: guides() && view() === "stack" ? 1 : 0,
                  backgroundColor: guides() ? token("color.accent.surfaceSubtle") : "transparent",
                  justifyContent: "center", alignItems: "center",
                }}>
                  <If when={guides()}><View style={{ position: "absolute", minWidth: 44, alignItems: "center" }}><Code>{value()}</Code></View></If>
                </View>
                <SpacingObject label="B" />
              </View>
            }>
              <View style={{ width: 320, maxWidth: "100%", padding: gap(), borderWidth: 1, borderColor: token("color.border.strong"),
                borderRadius: size("radius.md"), backgroundColor: token("color.accent.surfaceSubtle") }}>
                <View style={{ minHeight: 72, justifyContent: "center", alignItems: "center", padding: space(2), borderWidth: 1,
                  borderStyle: "dashed", borderColor: token("color.border.strong"), backgroundColor: token("color.surface.canvas") }}>
                  <LabText role="body.sm" tone="secondary">{props.t("foundations.space.content")}</LabText>
                </View>
                <If when={guides()}><View style={{ position: "absolute", top: 0, height: gap(), left: "50%",
                  borderLeftWidth: 1, borderColor: token("color.accent.border"), justifyContent: "center" }}><Code>{value()}</Code></View></If>
              </View>
            </If>
          </View>
          <View style={{ padding: space(4), borderTopWidth: 1, borderColor: token("color.border.subtle") }}>
            <LabText role="body.sm" tone="secondary">{caption()}</LabText>
          </View>
        </View>
        <View style={{
          width: compact() ? "100%" : condensed() ? 200 : 256, padding: space(condensed() ? 4 : 6),
          borderLeftWidth: compact() ? 0 : 1, borderTopWidth: compact() ? 1 : 0, borderColor: token("color.border.subtle"), gap: space(2),
        }}>
          <LabText role="label.sm" tone="muted">{props.t("design.actualSize")}</LabText>
          <SampleNumber>{value()}</SampleNumber>
          <TokenCopy t={props.t} name={selected()} />
          <LabText role="body.sm" tone="secondary">{props.t("foundations.space.selectHint")}</LabText>
          <CopyAction t={props.t} label={props.t("foundations.copyCSS")} value={declaration()} textLabel />
          <Code>{declaration()}</Code>
        </View>
      </View>
      <LabText role="body.xs" tone="secondary">{props.t("foundations.spacingScale")}</LabText>
      <RadioOptions label={props.t("foundations.spacingScale")} value={selected()} onChange={selected.set}
        items={spacing.map(item => ({ value: item.name, label: item.name + ", " + props.value(item.name) }))}
        style={{ display: "grid", gridTemplateColumns: "repeat(" + (compact() ? 3 : condensed() ? 4 : 8) + ",minmax(0,1fr))", gap: space(2) }}
        itemStyle={{ alignItems: "center", minWidth: 0, padding: space(2), gap: space(1), overflow: "hidden" }}>
        {item => (
          <>
            <View accessibilityElementsHidden style={{ flexDirection: "row", alignItems: "center", justifyContent: "center",
              minHeight: space(8), gap: size(item().value) }}>
              <View style={{ width: 1, height: space(4), backgroundColor: token("color.accent.default") }} />
              <View style={{ width: 1, height: space(4), backgroundColor: token("color.accent.default") }} />
            </View>
            <Code>{props.value(item().value)}</Code><LabText role="label.xs" tone="muted">{item().value}</LabText>
          </>
        )}
      </RadioOptions>
    </View>
  );
}

export function ShapeExplorer(props: SpecimenProps) {
  const selected = signal<typeof corners[number]>("md");
  const name = () => "radius." + selected();
  const corner = () => Math.min(size(name()), 80);
  return (
    <View style={{ gap: space(4) }}>
      <LabText role="label.md" tone="secondary" heading={3}>{props.t("foundations.corners")}</LabText>
      <View style={{ flexDirection: compact() ? "column" : "row", alignItems: compact() ? "stretch" : "center",
        gap: space(condensed() ? 6 : 8), marginBottom: space(4) }}>
        <View style={{ flex: 1, minWidth: 0, alignItems: "center", gap: space(6), paddingTop: space(5) }}>
          <View style={{ width: 280, maxWidth: "100%", height: 160, alignItems: "center", justifyContent: "center", gap: space(2),
            borderWidth: 1, borderColor: token("color.border.strong"), borderRadius: size(name()), backgroundColor: token("color.surface.subtle") }}>
            <View accessibilityElementsHidden style={{ position: "absolute", left: 0, top: 0, width: corner(), height: corner(),
              borderBottomWidth: 1, borderRightWidth: 1, borderStyle: "dashed", borderColor: token("color.accent.border") }} />
            <SampleNumber>{props.value(name())}</SampleNumber>
            <Code>{name()}</Code>
          </View>
          <LabText role="body.sm" tone="secondary">{props.t(selected() === "pill" ? "foundations.shape.pillHint" : "foundations.shape.cornerHint")}</LabText>
        </View>
        <View style={{ width: compact() ? "100%" : condensed() ? 220 : 240, gap: space(2) }}>
          <LabText role="body.xs" tone="secondary">{props.t("foundations.shape.compare")}</LabText>
          <RadioOptions label={props.t("foundations.shape.compare")} value={selected()} onChange={selected.set} axis="vertical"
            items={corners.map(value => ({ value, label: "radius." + value + ", " + props.value("radius." + value) }))}
            style={{ gap: space(1) }} itemStyle={{ flexDirection: "row", alignItems: "center", gap: space(2),
              padding: space(2), minHeight: size("control.height.md") }}>
            {item => (
              <><View accessibilityElementsHidden style={[rule(), { width: 22, height: 22, borderRadius: size("radius." + item().value) }]} />
                <View style={{ flex: 1 }}><Code>{"radius." + item().value}</Code></View><Code>{props.value("radius." + item().value)}</Code></>
            )}
          </RadioOptions>
          <TokenCopy t={props.t} name={name()} />
        </View>
      </View>
      <LabText role="label.md" tone="secondary" heading={3}>{props.t("foundations.elevation")}</LabText>
      <View style={[rule(), { display: "grid", gridTemplateColumns: compact() ? "1fr" : "repeat(3,minmax(0,1fr))",
        gap: space(condensed() ? 5 : 8), padding: space(6), paddingBottom: space(12),
        borderRadius: size("radius.lg"), backgroundColor: token("color.surface.panel") }]}>
        <Each of={shadows}>{shadow => (
          <View style={{ minWidth: 0, alignItems: "center", gap: space(4) }}>
            <View style={{ width: 200, maxWidth: "100%", height: 112, marginTop: space(3), borderWidth: 1, borderStyle: "dashed",
              borderColor: token("color.border.strong"), borderRadius: size("radius.md") }}>
              <View style={[rule(), { position: "absolute", top: -space(3), left: space(3), right: -space(2), bottom: space(3),
                boxShadow: token("shadow." + shadow()), borderRadius: size("radius.md"), alignItems: "center", justifyContent: "center",
                gap: space(2), backgroundColor: token("color.surface.raised") }]}>
                <Glyph size={20} tone="secondary" paths={icons.blocks} />
                <Code>surface.raised</Code>
              </View>
            </View>
            <TokenCopy t={props.t} name={"shadow." + shadow()} />
          </View>
        )}</Each>
        <View style={{ position: "absolute", left: space(4), bottom: space(3) }}><Code tone="muted">surface.panel</Code></View>
      </View>
      <LabText role="body.sm" tone="muted">{props.t("foundations.shape.layerHint")}</LabText>
    </View>
  );
}
