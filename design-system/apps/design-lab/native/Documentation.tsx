import { Scroll, View, type JSX } from "nsh";
import { Button, Glyph, Link, TextLabel, token } from "@openbitfun/nsh-ui";
import { guideSnippet, guideSteps, resources } from "../src/documentation";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";

function PageHeading(props: { children: JSX.Element }) {
  return (
    <View style={{ paddingBottom: space(4), marginBottom: space(6) }}>
      <LabText heading={1} role="heading.page">{props.children}</LabText>
    </View>
  );
}

function TileIcon(props: { icon: keyof typeof icons; size?: number }) {
  return (
    <View accessibilityElementsHidden style={{ width: 40, height: 40, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
      <Glyph paths={icons[props.icon]} size={props.size ?? 16} />
    </View>
  );
}

const actions = [
  { hash: "#components", label: "gettingStarted.browseComponents", arrow: true },
  { hash: "#tokens", label: "gettingStarted.openTokens", arrow: false },
  { hash: "#resources", label: "gettingStarted.viewResources", arrow: true },
] as const;

export function GettingStarted(props: { nav: LabNavigationProps; stack: boolean }) {
  const t = props.nav.t;
  return (
    <View role="region" accessibilityLabel={t("gettingStarted.title")} style={{ gap: space(8) }}>
      <PageHeading>{t("gettingStarted.title")}</PageHeading>
      <GuideBody nav={props.nav} stack={props.stack} headingLevel={2} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(3), marginTop: space(6) }}>
        <Each of={actions}>{action =>
          <Button label={t(action().label)} variant="text" onPress={() => props.nav.navigate(action().hash)}>
            <TextLabel size={13} weight="500">{t(action().label)}</TextLabel>
            <If when={action().arrow}><Glyph paths={icons.arrow} size={14} /></If>
          </Button>
        }</Each>
      </View>
    </View>
  );
}

export function GuideBody(props: { nav: LabNavigationProps; stack: boolean; headingLevel: number }) {
  const t = props.nav.t;
  return (
    <View style={{ flexDirection: props.stack ? "column" : "row", alignItems: props.stack ? "stretch" : "flex-start", gap: space(8) }}>
      <View role="list" accessibilityLabel={t("gettingStarted.stepsLabel")}
        style={{ flex: props.stack ? undefined : 0.85, gap: space(6), minWidth: 0 }}>
        <Each of={guideSteps}>{step =>
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space(3) }}>
            <TileIcon icon={step().icon} />
            <View style={{ gap: space(2), flex: 1, minWidth: 0 }}>
              <LabText heading={props.headingLevel} role="heading.section">{t(step().title)}</LabText>
              <LabText tone="secondary" role="body.sm">{t(step().description)}</LabText>
            </View>
          </View>
        }</Each>
      </View>
      <View style={{
        flex: props.stack ? undefined : 1.15, minWidth: 0, overflow: "hidden",
        borderRadius: size("radius.lg"), backgroundColor: token("color.surface.subtle"),
      }}>
        <View style={{ minHeight: 40, flexDirection: "row", paddingHorizontal: 13, alignItems: "center", gap: space(2) }}>
          <Glyph paths={icons.code} size={14} tone="secondary" />
          <LabText role="micro" tone="secondary">App.tsx</LabText>
        </View>
        <Scroll horizontal scrollbar={true}>
          <View style={{ padding: space(5), alignItems: "flex-start" }}>
            <LabText role="code.sm" tone="secondary">{guideSnippet}</LabText>
          </View>
        </Scroll>
      </View>
    </View>
  );
}

const resourcePairs = Array.from({ length: Math.ceil(resources.length / 2) }, (_, index) => resources.slice(index * 2, index * 2 + 2));

export function Resources(props: { nav: LabNavigationProps; stack: boolean }) {
  const t = props.nav.t;
  return (
    <View role="region" accessibilityLabel={t("resources.title")}>
      <PageHeading>{t("resources.title")}</PageHeading>
      <View role="region" accessibilityLabel={t("resources.libraryLabel")} style={{ gap: space(3) }}>
        <Each of={resourcePairs}>{row =>
          <View style={{ flexDirection: props.stack ? "column" : "row", gap: space(3) }}>
            <Each of={row()}>{item =>
              <Link href={item().href}
                style={{
                  flexGrow: 1, flexBasis: 0, minWidth: 0, minHeight: 112, flexDirection: "row", alignItems: "center",
                  gap: space(4), padding: space(4), borderRadius: size("radius.lg"), backgroundColor: token("color.surface.subtle"),
                }}
                hoverStyle={{ backgroundColor: token("color.action.neutral.surfaceHover") }}>
                <TileIcon icon={item().icon} size={20} />
                <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
                  <LabText role="body.md" strong>{t(item().title)}</LabText>
                  <LabText role="support" tone="secondary">{t(item().description)}</LabText>
                </View>
                <Glyph paths={icons.external} size={16} />
              </Link>
            }</Each>
          </View>
        }</Each>
      </View>
    </View>
  );
}
