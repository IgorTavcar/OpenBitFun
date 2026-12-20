import { signal, View, windowSize, type JSX } from "nsh";
import { componentRegistry, type ComponentMeta } from "@openbitfun/nsh-ui/catalog";
import { Button, Glyph, Select, TabGroup, token } from "@openbitfun/nsh-ui";
import { getComponentCategoryLabel, getComponentDescription } from "../src/i18n/componentMetadata";
import type { MessageKey } from "../src/i18n/messages";
import { previewEn } from "../src/i18n/previewMessages";
import { tokenRoute } from "../src/labRouting";
import type { LabAppearance } from "../src/nativeLabContract";
import { getComponentPresentation, getInitialPreviewState, getOverviewStates, hasComponentOverview } from "../src/preview/componentPresentation";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";
import { FlowBody } from "./ConversationCards";
import { FormDisclosure } from "./PatternConfiguration";
import { Code, compact, CopyAction, rule } from "./SpecimenTools";

const categories = Array.from(new Set(componentRegistry.map(item => item.category)));
const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: space(3), minWidth: 0 });

export function ReferenceWorkbench(props: {
  meta: ComponentMeta;
  nav: LabNavigationProps;
  appearance: LabAppearance;
  render: (state: string, interactive: boolean) => JSX.Element;
  code: string;
  extra?: JSX.Element;
  controls?: JSX.Element;
  overviewContent?: JSX.Element;
  variants?: readonly string[];
  renderVariant?: (variant: string) => JSX.Element;
}) {
  const t = props.nav.t;
  const component = props.meta;
  const chat = component.category === "flow-chat";
  const mobile = component.category === "mobile";
  const presentation = getComponentPresentation(component);
  const overview = hasComponentOverview(presentation);
  const current = signal(getInitialPreviewState(component));
  const mode = signal<"overview" | "single" | "conversation">(overview ? "overview" : chat ? "conversation" : "single");
  const inspect = signal(false);
  const tabs = signal<"properties" | "styles">("properties");
  const narrow = signal(false);
  const guides = signal(false);
  const isolated = () => mode() === "single";
  const title = () => getComponentCategoryLabel(component.category, t);
  const inspectorAbove = () => windowSize().width <= 1100;
  const section = () => ({ padding: space(5), gap: space(4) });
  const propsForDisplay = component.props;
  const stateLabel = (state: string) => {
    const key = `preview.state.${state}`;
    if (key in previewEn) return t(key as MessageKey);
    return state.replaceAll("-", " ");
  };

  function StateSelect() {
    return <If when={component.states.length > 1}><View style={row()}>
      <LabText role="label.sm" tone="secondary">{t("detail.state")}</LabText>
      <Select label={t("detail.state")} value={current()} items={component.states.map(value => ({ value, title: stateLabel(value) }))}
        onChange={current.set} compact />
    </View></If>;
  }

  function Properties() {
    return <Each of={propsForDisplay} key={prop => prop.name}>{prop => <View style={[row(), {
      paddingVertical: space(3), borderBottomWidth: 1, borderColor: token("color.border.subtle"),
    }]}>
      <View style={{ minWidth: 96 }}><Code>{prop().name}</Code></View>
      <View style={{ flexGrow: 1, flexBasis: 160, minWidth: 0 }}><LabText role="body.sm">{prop().type}</LabText></View>
      <Code>{prop().defaultValue ?? "—"}</Code>
    </View>}</Each>;
  }

  function Styles() {
    const entries = () => [
      [t("settings.scheme"), t(`settings.${props.appearance.colorScheme}`)],
      [t("settings.contrast"), t(props.appearance.contrast === "high" ? "settings.highContrast" : "settings.standard")],
      [t("settings.density"), t(`settings.${props.appearance.density}`)],
      [t("detail.inspector.category"), title()],
    ];
    return <View role="tabpanel" accessibilityLabel={t("detail.inspector.styles")}>
      <View style={section()}>
        <LabText role="heading.section" heading={2}>{t("detail.inspector.themeContext")}</LabText>
        <View style={{ borderTopWidth: 1, borderColor: token("color.border.subtle") }}>
          <Each of={entries()} key={item => item[0]}>{item => <View style={{ ...row(), justifyContent: "space-between",
            minHeight: 42, borderBottomWidth: 1, borderColor: token("color.border.subtle") }}>
            <LabText role="body.xs" tone="secondary">{item()[0]}</LabText><LabText role="body.xs" strong>{item()[1]}</LabText>
          </View>}</Each>
        </View>
      </View>
      <View style={section()}>
        <LabText role="heading.section" heading={2}>{t("detail.inspector.supportedStates")}</LabText>
        <View style={row()}><Each of={component.states}>{item => <View style={[rule(), { borderRadius: size("radius.sm"),
          backgroundColor: token("color.surface.tertiary"), paddingHorizontal: space(2), paddingVertical: space(1) }]}><Code>{item()}</Code></View>}</Each></View>
      </View>
    </View>;
  }

  function Examples() {
    const width = signal(0);
    const inset = () => space(compact() ? 4 : 6);
    const gap = () => space(6);
    const minimum = presentation === "compact" ? 160 : presentation === "stack" ? mobile ? 320 : 1500 : 260;
    const columns = (count: number) => compact() && presentation !== "compact" ? 1 : Math.min(count,
      Math.max(1, Math.floor((width() + gap()) / (minimum + gap()))));
    const cell = (count: number) => Math.max(0, (width() - gap() * (columns(count) - 1)) / columns(count));
    const states = getOverviewStates(component);
    return <View style={{ margin: inset(), gap: space(3), minWidth: 0 }} onLayout={event => width.set(event.bounds.size.width)}>
      <If when={props.variants?.length}>
        <LabText role="label.sm" heading={3} tone="secondary">{t("preview.styles")}</LabText>
        <View style={{ ...row(), gap: gap(), alignItems: "flex-start", paddingBottom: space(3) }}>
          <Each of={props.variants ?? []}>{variant => <View style={{ width: cell(props.variants?.length ?? 1), gap: space(3), alignItems: "flex-start" }}>
            <LabText role="label.sm" tone="secondary">{stateLabel(variant())}</LabText>{props.renderVariant?.(variant())}
          </View>}</Each>
        </View>
        <LabText role="label.sm" heading={3} tone="secondary">{t("preview.states")}</LabText>
      </If>
      <View style={{ ...row(), alignItems: "flex-start", gap: gap() }}>
        <Each of={states}>{state => <View style={{ width: cell(states.length), gap: space(3), minWidth: 0 }}>
          <Button label={t("preview.inspect", { component: component.name, state: stateLabel(state()) })} size="xs" variant="text"
            style={{ alignSelf: "flex-start", paddingHorizontal: 0 }} onPress={() => { current.set(state()); mode.set("single"); }}>
            <LabText role="label.sm" tone="secondary">{stateLabel(state())}</LabText><Glyph paths={icons.external} size={12} tone="muted" />
          </Button>
          <View style={{ maxWidth: mobile ? 390 : undefined, minWidth: 0, alignItems: presentation === "compact" ? "flex-start" : "stretch" }}>
            {props.render(state(), true)}
          </View>
        </View>}</Each>
      </View>
    </View>;
  }

  return <View style={{ flexDirection: inspectorAbove() ? "column-reverse" : "row", gap: space(6), alignItems: inspectorAbove() ? "stretch" : "flex-start" }}>
    <View style={{ flex: inspectorAbove() ? undefined : 1, minWidth: 0, gap: space(6) }}>
      <View style={{ gap: space(3), paddingBottom: space(4), marginBottom: space(3) }}>
        <View style={row()}><LabText role="label.sm" chrome strong>{String(categories.indexOf(component.category) + 1).padStart(2, "0")}</LabText>
          <LabText role="label.sm" chrome tone="muted">{title()}</LabText></View>
        <LabText role="heading.page" heading={1}>{component.name}</LabText>
        <View style={{ maxWidth: 736 }}><LabText role="body.md" tone="secondary">{getComponentDescription(component.name, component.description, t)}</LabText></View>
      </View>
      <View style={[rule(), { borderRadius: size("radius.lg"), overflow: "hidden", backgroundColor: token("color.surface.panel"), minWidth: 0 }]}>
        <View style={[row(), { paddingVertical: space(3), paddingHorizontal: space(4), justifyContent: "space-between",
          flexDirection: compact() ? "column" : "row", alignItems: compact() ? "flex-start" : "center" }]}>
          <LabText role="heading.section" heading={2}>{t("detail.preview")}</LabText>
          <If when={overview || chat}><TabGroup label={t("detail.preview")} value={mode()} size="sm" variant="surface"
            items={chat ? [{ value: "single", label: t("design.standalone") }, { value: "conversation", label: t("design.inConversation") }]
              : [{ value: "overview", label: t("preview.examples") }, { value: "single", label: t("design.standalone") }]}
            onChange={value => { mode.set(value); if (value === "overview") inspect.set(false); }} /></If>
          <Button label={t(inspect() ? "design.closeConfigure" : "design.configure")} variant="text" size="sm" expanded={inspect()}
            onPress={() => { inspect.update(value => !value); if (overview && inspect()) mode.set("single"); }} />
        </View>
        <If when={mode() === "overview"} else={<>
          <View style={[row(), { paddingHorizontal: space(4), paddingVertical: space(3) }]}>
            <StateSelect />
            <Button label={t(narrow() ? "design.narrowWidth" : "design.fullWidth")} size="sm" variant="text" selected={narrow()}
              onPress={() => narrow.update(value => !value)} />
            <If when={chat}><Button label={t("design.inspectLayout")} size="sm" variant="text" selected={guides()}
              onPress={() => guides.update(value => !value)} /></If>
          </View>
          <View style={{ borderTopWidth: 1, borderColor: token("color.border.subtle"), padding: space(compact() ? 5 : 8), minHeight: 300,
            alignItems: "center", justifyContent: "center", backgroundColor: token(chat ? "color.surface.canvas" : "color.surface.panel") }}>
            <View style={{ gap: space(2), width: "100%", maxWidth: mobile ? 390 : narrow() ? 360 : chat ? 900 : undefined, minWidth: 0 }}>
              <If when={mobile}><View style={{ alignItems: "center", paddingBottom: space(2) }}><LabText role="body.xs" tone="muted">{t("preview.mobileWidth")}</LabText></View></If>
              <If when={chat && !isolated()}>
                <View style={{ alignSelf: "flex-end", maxWidth: "72%", backgroundColor: token("color.surface.subtle"), borderRadius: size("radius.lg"), padding: space(3) }}>
                  <FlowBody>{t("design.contextUser")}</FlowBody></View>
                <FlowBody tone="secondary">{t("design.contextAssistant")}</FlowBody>
              </If>
              <View testID="component-specimen" style={{ minWidth: 0, alignItems: chat ? "stretch" : "center", borderWidth: guides() ? 1 : 0, borderStyle: "dashed",
                borderColor: token("color.border.strong") }}>
                <Each of={[current()]}>{state => props.render(state(), true)}</Each>
              </View>
              <If when={chat && !isolated()}><FlowBody tone="secondary">{t("design.contextAfter")}</FlowBody></If>
              <If when={current() === "hidden"}><LabText role="body.sm" tone="secondary">{t("preview.hidden")}</LabText></If>
            </View>
          </View>
        </>}><If when={props.overviewContent} else={<Examples />}>{props.overviewContent}</If></If>
      </View>
      <If when={chat}><FormDisclosure label={t("design.compare")}>
        <View style={{ gap: space(5), padding: space(4) }}><Each of={component.states}>{state => <View testID={`comparison-${state()}`} style={{ gap: space(3) }}>
          <LabText role="label.sm" heading={3}>{stateLabel(state())}</LabText>{props.render(state(), false)}
        </View>}</Each></View>
      </FormDisclosure></If>
      <FormDisclosure label={t("design.usage")}>
        <LabText role="body.sm" tone="secondary">{t(`preview.note.${presentation}`)}</LabText>
        <If when={chat}><Button label={t("design.conversation")} variant="text" onPress={() => props.nav.navigate("#flow-chat-mock")} /></If>
      </FormDisclosure>
      <FormDisclosure label={t("detail.code")}>
        <View style={{ gap: space(3), padding: space(4), backgroundColor: token("color.surface.subtle"), borderRadius: size("radius.md") }}>
          <LabText role="label.sm">NSH · TypeScript</LabText>
          <CopyAction t={t} label={t("detail.copy")} value={props.code} textLabel /><Code>{props.code}</Code>
        </View>
      </FormDisclosure>
      <FormDisclosure label={t("detail.inspector.publicApi")}><Properties /></FormDisclosure>
      <FormDisclosure label={t("detail.ownedTokens")}>
        <View style={row()}><Each of={component.tokens}>{item => <Code>{item()}</Code>}</Each></View>
        <Button label={t("detail.openWorkbench")} variant="text" onPress={() => props.nav.navigate(tokenRoute(component.name))} />
      </FormDisclosure>
      {props.extra}
      <Button label={t("design.tokens")} onPress={() => props.nav.navigate(tokenRoute(component.name))} style={{ alignSelf: "flex-start" }} />
    </View>
    <If when={inspect()}><View style={[rule(), { width: inspectorAbove() ? undefined : 280, minWidth: 0,
      borderRadius: size("radius.lg"), backgroundColor: token("color.surface.panel") }]}>
      <TabGroup label={t("detail.inspector.label")} value={tabs()} onChange={tabs.set} variant="surface"
        items={[{ value: "properties", label: t("detail.inspector.properties") }, { value: "styles", label: t("detail.inspector.styles") }]} />
      <If when={tabs() === "properties"} else={<Styles />}><View role="tabpanel" style={section()} accessibilityLabel={t("detail.inspector.properties")}>
        <LabText role="heading.section" heading={2}>{t("detail.inspector.basicProperties")}</LabText><StateSelect />{props.controls}<Properties />
      </View></If>
    </View></If>
  </View>;
}
