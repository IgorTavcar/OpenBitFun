import { computed, signal, View, windowSize, type JSX } from "nsh";
import { Button, Disclosure, Field, Glyph, KeyHint, Link, OptionRow, RadioOptions, Select, StatusPill, TabGroup, TextLabel,
  UiTheme, token, useAppearance } from "@openbitfun/nsh-ui";
import { nativeComponentName, type NativeComponentName } from "../src/nativeComponentNames";
import { nativeReference, nativeTokenScope } from "../src/labRouting";
import { CatalogTokenSample } from "./CatalogReference";
import type { MessageKey } from "../src/i18n/messages";
import type { LabTranslate } from "../src/nativeLabContract";
import { editableTokenCatalog } from "../src/token-editor/catalog";
import { getActiveTokenMode, getTokenDraftKey, validateTokenValue, type TokenDrafts, type TokenEditorContext } from "../src/token-editor/model";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";
import { checkGlyph, compact, LabSwitch, rule } from "./SpecimenTools";

const inline = () => ({ flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: space(3) });
const surfaces = ["canvas", "panel", "subtle", "raised"] as const;
const statusTones = ["info", "success", "warning", "danger"] as const;
const geometry = [
  { token: "layout.splitView.contentPanelRadius", label: "effect.panelCorners" },
  { token: "space.3", label: "effect.componentGaps" },
  { token: "motion.duration.normal", label: "effect.motionNormal" },
] as const;
const eye = ["M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7Z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"];
const folder = ["M3 6h6l2 2h10v11H3z"];

function SampleButtons(props: { primary: string; outline: string }) {
  const style = () => ({ borderRadius: size("radius.pill"), minHeight: size("control.height.md"), paddingHorizontal: space(4) });
  return <View style={inline()}>
    <Button label={props.primary} variant="primary" style={style()} onPress={() => {}}>
      <TextLabel size={size("type.label.md.fontSize")} style={{ color: token("color.action.primary.content") }}>{props.primary}</TextLabel>
    </Button>
    <Button label={props.outline} style={style()} onPress={() => {}}><LabText role="label.md">{props.outline}</LabText></Button>
  </View>;
}

function SampleSwitches(props: { label: string }) {
  const first = signal(false);
  const second = signal(true);
  return <View style={inline()}>
    <LabSwitch label={props.label} value={first()} onChange={first.set} />
    <LabSwitch label={props.label} value={second()} onChange={second.set} />
  </View>;
}

function EffectCard(props: { label: string; span: number; children: JSX.Element }) {
  return <View style={[rule(), { gridColumn: `span ${compact() ? 12 : props.span}`, gap: space(3), minWidth: 0,
    borderRadius: size("radius.lg"), backgroundColor: token("color.surface.panel"), padding: space(4) }]}>
    <LabText role="body.xs" tone="muted" strong>{props.label.toUpperCase()}</LabText>
    {props.children}
  </View>;
}

function GeneralPreview(props: { t: LabTranslate }) {
  const t = props.t;
  return <View style={{ gap: space(5) }}>
    <View style={{ flexDirection: compact() ? "column" : "row", alignItems: compact() ? "flex-start" : "flex-end", justifyContent: "space-between", gap: space(4) }}>
      <View style={{ gap: space(1) }}>
        <LabText role="body.xs" tone="muted" strong>{t("effect.eyebrow")}</LabText>
        <LabText role="flow.sectionTitle" heading={2}>{t("effect.title")}</LabText>
      </View>
      <LabText role="body.xs" tone="muted">{t("effect.subtitle")}</LabText>
    </View>
    <View style={{ display: "grid", gridTemplateColumns: "repeat(12,minmax(0,1fr))", gap: space(3) }}>
      <EffectCard label={t("effect.surfaces")} span={6}>
        <View style={{ display: "grid", gridTemplateColumns: compact() ? "repeat(2,minmax(0,1fr))" : "repeat(4,minmax(0,1fr))", gap: space(2) }}>
          <Each of={surfaces}>{surface => <View style={{ minHeight: 64, padding: space(2), justifyContent: "flex-end",
            backgroundColor: token(`color.surface.${surface()}`), borderRadius: size("radius.md"),
            borderColor: token("color.border.default"), borderWidth: size("border.width.default"),
            boxShadow: surface() === "raised" ? token("shadow.raised") : undefined }}>
            <LabText role="body.xs" tone="secondary">{t(`effect.${surface()}`)}</LabText>
          </View>}</Each>
        </View>
      </EffectCard>
      <EffectCard label={t("effect.typography")} span={6}>
        <View style={{ gap: space(1) }}>
          <LabText role="heading.display" strong>{t("effect.display")}</LabText>
          <LabText role="flow.sectionTitle">{t("effect.interfaceTitle")}</LabText>
          <LabText role="body.md" tone="secondary">{t("effect.body")}</LabText>
          <LabText role="body.xs" tone="muted">{t("effect.caption")}</LabText>
        </View>
      </EffectCard>
      <EffectCard label={t("effect.components")} span={windowSize().width <= 980 ? 12 : 7}>
        <View style={{ gap: space(4) }}>
          <SampleButtons primary={t("effect.filled")} outline={t("effect.outline")} />
          <SampleSwitches label={t("components.preview.notifications")} />
        </View>
      </EffectCard>
      <EffectCard label={t("effect.geometry")} span={windowSize().width <= 980 ? 12 : 5}>
        <View style={{ display: "grid", gridTemplateColumns: compact() ? "minmax(0,1fr)" : "repeat(3,minmax(0,1fr))", gap: space(2) }}>
          <Each of={geometry}>{item => <View style={{ minHeight: 72, minWidth: 0, padding: space(3), gap: space(1), justifyContent: "center",
            borderColor: token("color.border.default"), borderWidth: size("border.width.default"),
            borderRadius: item().token === "layout.splitView.contentPanelRadius" ? 0 : size("radius.md"),
            borderTopLeftRadius: item().token === "layout.splitView.contentPanelRadius" ? size(item().token) : undefined,
            borderBottomLeftRadius: item().token === "layout.splitView.contentPanelRadius" ? size(item().token) : undefined,
            backgroundColor: token("color.surface.subtle") }}>
            <LabText role="code.sm" strong>{item().token}</LabText>
            <LabText role="body.xs" tone="secondary">{t(item().label)}</LabText>
          </View>}</Each>
        </View>
      </EffectCard>
      <EffectCard label={t("effect.status")} span={12}>
        <View style={inline()}>
          <Each of={statusTones}>{tone => <View style={inline()}>
            <View style={{ width: 8, height: 8, borderRadius: size("radius.pill"), backgroundColor: token(`color.status.${tone()}.content`) }} />
            <LabText role="body.sm" tone="secondary">{t(`effect.${tone()}`)}</LabText>
          </View>}</Each>
        </View>
      </EffectCard>
    </View>
  </View>;
}

export function ComponentTokenSample(props: { name: NativeComponentName; t: LabTranslate }) {
  const t = (name: string) => props.t(`components.preview.${name}` as MessageKey);
  const value = signal(props.name === "Textarea" ? t("fieldValue") : "");
  const open = signal(true);
  const enabled = signal(false);
  const choice = signal("ask");
  const choices = [{ value: "ask", title: "Ask" }, { value: "plan", title: "Plan" }];
  switch (props.name) {
    case "Button": return <SampleButtons primary={t("primary")} outline={t("button")} />;
    case "Switch": return <SampleSwitches label={t("notifications")} />;
    case "Input": return <Field label={t("inputLabel")} placeholder={t("inputPlaceholder")} value={value()} onChange={value.set}
      suffix={<Glyph paths={eye} tone="secondary" size={16} />} style={{ width: "100%", maxWidth: 360 }} />;
    case "Textarea": return <View style={{ width: "100%", maxWidth: 380, gap: space(1) }}>
      <Field label={t("inputLabel")} value={value()} onChange={value.set} multiline style={{ minHeight: 92 }} />
      <LabText role="body.xs" tone="muted">{value().length}</LabText>
    </View>;
    case "SearchField": return <Field label={t("searchLabel")} placeholder={t("searchPlaceholder")} value={value()} onChange={value.set}
      prefix={<Glyph paths={icons.search} tone="secondary" size={16} />} suffix={<KeyHint label="⌘ K" />} style={{ width: "100%", maxWidth: 360 }} />;
    case "KeyHint": return <KeyHint label="⌘ K" />;
    case "Disclosure": return <Disclosure label={t("appearance")} open={open()} onChange={open.set} style={{ minWidth: 180 }}>
      <LabText role="body.sm" tone="secondary">{t("appearanceDescription")}</LabText></Disclosure>;
    case "Field": return <View style={inline()}><View style={{ minWidth: 0, flexShrink: 1 }}>
      <LabText role="label.md">{t("notifications")}</LabText><LabText role="body.sm" tone="secondary">{t("fieldDescription")}</LabText>
    </View><LabSwitch label={t("notifications")} value={enabled()} onChange={enabled.set} /></View>;
    case "StatusPill": return <StatusPill label="Ask" leading={<View style={{ width: 8, height: 8, borderWidth: 1,
      borderRadius: size("radius.pill"), borderColor: token("color.content.secondary") }} />} />;
    case "Icon": return <View style={inline()}><Glyph paths={icons.search} size={18} /><Glyph paths={folder} size={18} tone="secondary" />
      <Glyph paths={checkGlyph} size={18} tone="success" /></View>;
    case "Select": return <Select label={t("appearance")} items={choices} value={choice()} onChange={choice.set} />;
    case "Listbox": return <View role="listbox" accessibilityLabel={t("appearance")} style={{ width: 180 }}>
      <Each of={choices} key={item => item.value}>{item => <OptionRow label={item().title} selected={item().value === choice()}
        onPress={() => choice.set(item().value)} style={{ minHeight: 34, justifyContent: "center", paddingHorizontal: space(2) }}>
        <LabText role="label.md">{item().title}</LabText>
      </OptionRow>}</Each></View>;
    case "Radio": return <RadioOptions label={t("fieldValue")} value="selected" onChange={() => {}} items={[{ value: "selected", label: t("fieldValue") }]}
      itemStyle={{ flexDirection: "row", gap: space(2), alignItems: "flex-start", backgroundColor: "transparent" }} selectedStyle={{}}>
      {() => <><View style={{ width: 16, height: 16, borderRadius: size("radius.pill"), borderWidth: 4,
        backgroundColor: token("color.surface.panel"), borderColor: token("color.accent.default") }} />
        <View><LabText role="label.md">{t("fieldValue")}</LabText><LabText role="body.sm" tone="secondary">{t("fieldDescription")}</LabText></View></>}
    </RadioOptions>;
    case "TabGroup": return <TabGroup label={t("tabGroupLabel")} value={choice() === "ask" ? "welcome" : choice()} onChange={choice.set} variant="surface"
      items={[{ value: "welcome", label: t("welcome") }, { value: "settings", label: t("settings") }]} />;
    case "SegmentedControl": return <TabGroup label={t("segmentedLabel")} value={choice() === "ask" ? "chat" : choice()} onChange={choice.set}
      items={[{ value: "chat", label: t("segmentedChat") }, { value: "agent", label: t("segmentedAgent") }]} />;
  }
}

export function DraftTheme(props: { context: TokenEditorContext; drafts: TokenDrafts; children: JSX.Element }) {
  const previewTheme = computed(() => {
    const baseline = useAppearance();
    const tokens = { ...baseline.tokens };
    for (const item of editableTokenCatalog) {
      const value = props.drafts[getTokenDraftKey(item.collection, getActiveTokenMode(item, props.context), item.name)];
      if (value !== undefined && !validateTokenValue(item.type, value)) tokens[item.name] = value.trim();
    }
    return { tokens, fontFamily: String(tokens["type.body.md.fontFamily"]), monospace: String(tokens["type.code.sm.fontFamily"]) };
  });
  return <UiTheme.Provider value={previewTheme()}>{props.children}</UiTheme.Provider>;
}

export function TokenEffectPreview(props: { nav: LabNavigationProps; scope: string; context: TokenEditorContext; drafts: TokenDrafts;
  locale: import("../src/nativeLabContract").NativeLabState["locale"] }) {
  const t = props.nav.t;
  return <DraftTheme context={props.context} drafts={props.drafts}>
    <View role="region" accessibilityLabel={t("tokens.previewLabel")} style={[rule(), { padding: space(6), marginTop: space(2),
      borderRadius: size("radius.lg"), backgroundColor: token("color.surface.canvas"), boxShadow: token("shadow.menu") }]}>
      <If when={nativeTokenScope(props.scope)} else={<GeneralPreview t={t} />}>
        {name => <View style={{ gap: space(4) }}>
          <LabText role="label.sm" tone="muted">{t("design.selectedComponent")}</LabText>
          <LabText role="heading.section" heading={2}>{name()}</LabText>
          <View style={{ alignItems: "center", justifyContent: "center", minHeight: 240, padding: space(5),
            backgroundColor: token("color.surface.subtle"), borderRadius: size("radius.lg") }}>
            <Each of={[name()]}>{component => <If when={nativeComponentName(component())} else={
              <If when={nativeReference("#component/" + component())}>{meta =>
                <CatalogTokenSample meta={meta()} nav={props.nav} locale={props.locale} />}
              </If>}>
              {native => <ComponentTokenSample name={native()} t={t} />}
            </If>}</Each>
          </View>
          <Link href={props.nav.url + "#component/" + name().toLowerCase()} onOpen={() => props.nav.navigate("#component/" + name().toLowerCase())}>
            <LabText role="label.md">{t("design.relatedComponent")}</LabText>
          </Link>
        </View>}
      </If>
    </View>
  </DraftTheme>;
}
