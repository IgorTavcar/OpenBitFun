import type { LibraryIconName } from "@openbitfun/nsh-ui";
import { computed, Scroll, signal, View, windowSize } from "nsh";
import { componentRegistry } from "@openbitfun/nsh-ui/catalog";
import { Button, Select, TabGroup, token, type ButtonSize, type ButtonVariant } from "@openbitfun/nsh-ui";
import { getComponentCategoryLabel, getComponentDescription } from "../src/i18n/componentMetadata";
import type { MessageKey } from "../src/i18n/messages";
import type { LabAppearance, LabTranslate } from "../src/nativeLabContract";
import { tokenRoute } from "../src/labRouting";
import { LabText, size, space, type LabNavigationProps } from "./chrome";
import { FormDisclosure } from "./PatternConfiguration";
import { Code, compact, CopyAction, LabSwitch, rule } from "./SpecimenTools";

const metadata = componentRegistry.find(item => item.name === "Button")!;
const variants = ["outline", "fill", "secondary", "primary", "quiet", "text"] as const satisfies readonly ButtonVariant[];
type Variant = typeof variants[number];
type State = "default" | "hover" | "active" | "disabled";
const states: readonly State[] = ["default", "hover", "active", "disabled"];
const sizes: readonly ButtonSize[] = ["sm", "md", "lg"];
const cue = "chevron-right";
const responsiveInspector = () => windowSize().width <= 1100;
const line = () => ({ flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: space(2) });
const optionNames = {
  default: "detail.option.default", hover: "detail.option.hover", active: "detail.option.active", disabled: "detail.option.disabled",
  outline: "detail.option.outline", fill: "detail.option.fill", secondary: "detail.option.secondary", primary: "detail.option.primary",
  quiet: "detail.option.quiet", text: "detail.option.text", xs: undefined, sm: "detail.option.sm", md: "detail.option.md",
  lg: "detail.option.lg", left: "detail.option.left", right: "detail.option.right", none: "detail.option.none", chevron: "detail.option.chevron",
} as const satisfies Readonly<Record<string, MessageKey | undefined>>;

function optionLabel(value: keyof typeof optionNames, t: LabTranslate) {
  const key = optionNames[value];
  return key ? t(key) : value;
}

function DemoButton(props: { label: string; variant: Variant; state: State; size: ButtonSize;
  leading?: LibraryIconName; trailing?: LibraryIconName; disabled?: boolean; loading?: boolean }) {
  const preview = () => props.state === "active" ? "pressed" : props.state === "hover" ? "hover" : undefined;
  return <Button label={props.label} size={props.size} variant={props.variant}
    disabled={props.disabled || props.state === "disabled"} loading={props.loading} previewState={preview()}
    leadingIcon={props.leading} trailingIcon={props.trailing} onPress={() => {}} />;
}

function ButtonMatrix(props: { t: LabTranslate; size: ButtonSize }) {
  const t = props.t;
  const width = signal(640);
  const sideInsets = computed(() => space(5) * 2);
  return <View onLayout={event => width.set(Math.max(640, event.bounds.size.width - sideInsets()))} style={{ minWidth: 0 }}>
    <Scroll horizontal scrollbar={true} contentStyle={{ padding: space(5) }}>
      <View style={{ width: width(), gap: space(6) }}>
        <Each of={["plain", "subtle"] as const}>{surface => <View style={{ gap: space(3), minWidth: 640,
          borderRadius: size("radius.md"), padding: space(4), backgroundColor: token(surface() === "plain" ? "color.surface.panel" : "color.surface.subtle") }}>
          <LabText role="label.md" heading={3}>{t(surface() === "plain" ? "detail.option.plain" : "detail.option.subtle")}</LabText>
          <View style={{ display: "grid", gridTemplateColumns: "96px repeat(4,minmax(100px,1fr))", gridAutoRows: "minmax(56px,auto)", alignItems: "center" }}>
            <View />
            <Each of={states}>{state => <View style={{ alignItems: "center" }}><LabText role="label.sm" tone="secondary">{optionLabel(state(), t)}</LabText></View>}</Each>
            <Each of={variants}>{variant => <>
              <LabText role="label.sm" tone="secondary">{optionLabel(variant(), t)}</LabText>
              <Each of={states}>{state => <View style={{ minHeight: 64, alignItems: "center", justifyContent: "center" }}>
                <DemoButton label={t("components.preview.session")} variant={variant()} state={state()} size={props.size} leading="chat" trailing="chevron-down" />
              </View>}</Each>
            </>}</Each>
          </View>
          <View style={line()}><Code>{'labelBehavior="static"'}</Code>
            <Button label={t("components.preview.cardDescription")} size="sm" variant="text" labelBehavior="static" style={{ maxWidth: 220 }} onPress={() => {}} />
          </View>
        </View>}</Each>
      </View>
    </Scroll>
  </View>;
}

function InspectorSelect<T extends keyof typeof optionNames>(props: { t: LabTranslate; label: string; value: T; choices: readonly T[]; onChange: (value: T) => void }) {
  return <View style={{ gap: space(1), minWidth: 0 }}><LabText role="label.sm" tone="secondary">{props.label}</LabText>
    <Select compact label={props.label} value={props.value} onChange={props.onChange}
      items={props.choices.map(value => ({ value, title: optionLabel(value, props.t) }))} />
  </View>;
}

const publicProps = [
  { name: "label", type: "string", defaultValue: "—" }, { name: "onPress", type: "() => void", defaultValue: "—" },
  { name: "variant", type: "outline | fill | secondary | primary | quiet | text | glass | soft", defaultValue: "outline" },
  { name: "size", type: "xs | sm | md | lg", defaultValue: "md" }, { name: "tone", type: "neutral | danger", defaultValue: "neutral" },
  { name: "loading", type: "boolean", defaultValue: "false" }, { name: "labelBehavior", type: "static | overflow", defaultValue: "static" },
  { name: "leading / trailing", type: "JSX.Element", defaultValue: "—" },
] as const;

export function ButtonWorkbench(props: { nav: LabNavigationProps; appearance: LabAppearance }) {
  const t = props.nav.t;
  const previewMode = signal<"overview" | "single">("overview");
  const inspector = signal(false);
  const inspectorTab = signal<"properties" | "styles">("properties");
  const variant = signal<Variant>("fill");
  const state = signal<State>("default");
  const extent = signal<ButtonSize>("md");
  const narrow = signal(false);
  const icon = signal<"none" | "chevron">("none");
  const position = signal<"left" | "right">("right");
  const disabled = signal(false);
  const loading = signal(false);
  const selectState = (next: State) => state.set(next);
  const leading = () => icon() === "chevron" && position() === "left" ? cue : undefined;
  const trailing = () => icon() === "chevron" && position() === "right" ? cue : undefined;
  const sample = () => 'import { Button } from "@openbitfun/nsh-ui";\n\n<Button\n  label="' + t("components.preview.session") +
    '"\n  variant="' + variant() + '"\n  size="' + extent() + '"\n  onPress={openSession}' +
    (disabled() ? '\n  disabled' : '') + (loading() ? '\n  loading' : '') + '\n/>';

  function Inspector() {
    const section = () => ({ padding: space(5), gap: space(4) });
    const facts = () => [
      [t("settings.scheme"), t(`settings.${props.appearance.colorScheme}`)],
      [t("settings.contrast"), t(props.appearance.contrast === "high" ? "settings.highContrast" : "settings.standard")],
      [t("settings.density"), t(`settings.${props.appearance.density}`)],
      [t("detail.inspector.category"), getComponentCategoryLabel(metadata.category, t)],
    ];
    return <View style={[rule(), { width: responsiveInspector() ? undefined : 280, backgroundColor: token("color.surface.panel"),
      borderRadius: size("radius.lg"), minWidth: 0 }]}>
      <TabGroup label={t("detail.inspector.label")} value={inspectorTab()} onChange={inspectorTab.set} variant="surface"
        items={[{ value: "properties", label: t("detail.inspector.properties") }, { value: "styles", label: t("detail.inspector.styles") }]} />
      <If when={inspectorTab() === "properties"} else={<View role="tabpanel" accessibilityLabel={t("detail.inspector.styles")}>
        <View style={section()}>
          <LabText role="heading.section" heading={2}>{t("detail.inspector.themeContext")}</LabText>
          <View style={{ borderTopWidth: 1, borderColor: token("color.border.subtle") }}>
            <Each of={facts()} key={item => item[0]}>{item => <View style={{ ...line(), justifyContent: "space-between", flexWrap: "nowrap",
              minHeight: 42, borderBottomWidth: 1, borderColor: token("color.border.subtle") }}>
              <LabText role="body.xs" tone="secondary">{item()[0]}</LabText><LabText role="body.xs" strong>{item()[1]}</LabText>
            </View>}</Each>
          </View>
        </View>
        <View style={section()}>
          <LabText role="heading.section" heading={2}>{t("detail.inspector.supportedStates")}</LabText>
          <View style={line()}><Each of={metadata.states}>{item => <View style={[rule(), { paddingHorizontal: space(2), paddingVertical: space(1),
            borderRadius: size("radius.sm"), backgroundColor: token("color.surface.tertiary") }]}><Code>{item()}</Code></View>}</Each></View>
        </View>
      </View>}>
        <View role="tabpanel" accessibilityLabel={t("detail.inspector.properties")} style={section()}>
          <LabText role="heading.section" heading={2}>{t("detail.inspector.basicProperties")}</LabText>
          <InspectorSelect t={t} label={t("detail.variant")} value={variant()} choices={variants} onChange={variant.set} />
          <InspectorSelect t={t} label={t("detail.size")} value={extent()} choices={sizes} onChange={extent.set} />
          <InspectorSelect t={t} label={t("detail.state")} value={state()} choices={states} onChange={selectState} />
          <LabSwitch label={t("detail.disabled")} showLabel value={disabled()} onChange={disabled.set} />
          <LabSwitch label={t("detail.loading")} showLabel value={loading()} onChange={loading.set} />
          <InspectorSelect t={t} label={t("detail.icon")} value={icon()} choices={["none", "chevron"]} onChange={icon.set} />
          <InspectorSelect t={t} label={t("detail.iconPosition")} value={position()} choices={["left", "right"]} onChange={position.set} />
        </View>
      </If>
    </View>;
  }

  return <View style={{ flexDirection: responsiveInspector() ? "column-reverse" : "row", gap: space(6), alignItems: responsiveInspector() ? "stretch" : "flex-start" }}>
    <View style={{ flex: responsiveInspector() ? undefined : 1, minWidth: 0, gap: space(6) }}>
      <View style={{ gap: space(3), paddingBottom: space(6) }}>
        <LabText role="label.sm" chrome tone="muted">{getComponentCategoryLabel(metadata.category, t)}</LabText>
        <LabText role="heading.page" heading={1}>Button</LabText>
        <LabText role="body.md" tone="secondary">{getComponentDescription(metadata.name, metadata.description, t)}</LabText>
      </View>
      <View style={[rule(), { borderRadius: size("radius.lg"), backgroundColor: token("color.surface.panel"), overflow: "hidden", minWidth: 0 }]}>
        <View style={[line(), { padding: space(3), paddingHorizontal: space(4), gap: space(3), justifyContent: "space-between",
          borderBottomWidth: size("border.width.default"), borderColor: token("color.border.subtle") }]}>
          <LabText role="heading.section" heading={2}>{t("detail.preview")}</LabText>
          <TabGroup label={t("detail.preview")} value={previewMode()} size="sm" variant="surface"
            onChange={mode => { previewMode.set(mode); if (mode === "overview") inspector.set(false); }}
            items={[{ value: "overview", label: t("design.allVariants") }, { value: "single", label: t("design.standalone") }]} />
          <Button label={t(inspector() ? "design.closeConfigure" : "design.configure")} size="sm" variant="text" expanded={inspector()} onPress={() => {
            inspector.update(value => !value);
            if (inspector()) previewMode.set("single");
          }} />
        </View>
        <If when={previewMode() === "single"} else={<ButtonMatrix t={t} size={extent()} />}>
          <View style={[line(), { paddingHorizontal: space(4), paddingBottom: space(3) }]}>
            <InspectorSelect t={t} label={t("detail.state")} value={state()} choices={states} onChange={selectState} />
            <Button label={t(narrow() ? "design.narrowWidth" : "design.fullWidth")} size="sm" variant="text" selected={narrow()} onPress={() => narrow.update(value => !value)} />
          </View>
          <View style={{ minHeight: 300, alignItems: "center", justifyContent: "center", padding: space(compact() ? 5 : 8),
            borderTopWidth: size("border.width.default"), borderColor: token("color.border.subtle") }}>
            <View style={{ width: "100%", maxWidth: narrow() ? 360 : undefined, alignItems: "center" }}>
              <DemoButton label={t("components.preview.session")} variant={variant()} state={state()} size={extent()}
                disabled={disabled()} loading={loading()} leading={leading()} trailing={trailing()} />
            </View>
          </View>
        </If>
      </View>
      <FormDisclosure label={t("design.usage")}><LabText role="body.sm" tone="secondary">{t("preview.note.matrix")}</LabText></FormDisclosure>
      <FormDisclosure label={t("detail.code")}>
        <View style={{ gap: space(3), padding: space(4), borderRadius: size("radius.md"), backgroundColor: token("color.surface.subtle") }}>
          <View style={[line(), { justifyContent: "space-between" }]}><Code>NSH · TypeScript</Code>
            <CopyAction t={t} label={t("detail.copy")} value={sample()} actionLabel={t("detail.copy")} textLabel />
          </View>
          <Scroll horizontal><Code>{sample()}</Code></Scroll>
        </View>
      </FormDisclosure>
      <FormDisclosure label={t("detail.inspector.publicApi")}>
        <Each of={publicProps}>{item => <View style={[line(), { minHeight: 40, gap: space(4), borderBottomWidth: 1, borderColor: token("color.border.subtle") }]}>
          <View style={{ width: 110 }}><Code>{item().name}</Code></View>
          <View style={{ flex: 1, minWidth: 0 }}><LabText role="body.sm">{item().type}</LabText></View><Code>{item().defaultValue}</Code>
        </View>}</Each>
      </FormDisclosure>
      <FormDisclosure label={t("detail.ownedTokens")}>
        <View style={line()}><Each of={metadata.tokens}>{name => <Code>{name()}</Code>}</Each></View>
        <Button label={t("detail.openWorkbench")} onPress={() => props.nav.navigate(tokenRoute("Button"))} variant="text" />
      </FormDisclosure>
    </View>
    <If when={inspector()}><Inspector /></If>
  </View>;
}
