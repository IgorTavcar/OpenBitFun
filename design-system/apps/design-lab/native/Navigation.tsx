import { View } from "nsh";
import { Link, token } from "@openbitfun/nsh-ui";
import { foundationSections } from "../src/foundationChapters";
import { ComponentIndex } from "./ComponentIndex";
import { LabText, size, space, type LabNavigationProps } from "./chrome";

function NavLink(props: { nav: LabNavigationProps; hash: string; label: string; active?: boolean; chapter?: boolean; branch?: boolean }) {
  return (
    <Link href={props.nav.url + props.hash} onOpen={() => props.nav.navigate(props.hash)}
      current={props.active} style={{
        justifyContent: "center", minHeight: size(props.chapter ? "control.height.sm" : "control.tabGroup.itemHeight"),
        paddingHorizontal: props.chapter ? space(6) : size("control.tabGroup.itemPaddingInline"),
        borderRadius: size("radius.md"), backgroundColor: props.active ? token("color.selection.surface") : "transparent",
      }}>
      <LabText chrome role={props.chapter ? "label.sm" : props.active ? "label.selected" : "label.md"}
        tone={props.chapter ? "muted" : props.active || props.branch ? undefined : "secondary"}>{props.label}</LabText>
    </Link>
  );
}

export function PrimaryNav(props: { nav: LabNavigationProps; stack?: boolean }) {
  return (
    <View role="navigation" accessibilityLabel={props.nav.t("app.pagesLabel")}
      style={{ flexDirection: props.stack ? "column" : "row", gap: size("control.tabGroup.gap") }}>
      <NavLink nav={props.nav} hash="#components" label="Components" active={isComponentPage(props.nav.page)} />
      <NavLink nav={props.nav} hash="#foundations" label="Foundations" active={isFoundationPage(props.nav.page)} />
      <NavLink nav={props.nav} hash="#brand" label="Brand resources" active={isBrandPage(props.nav.page)} />
    </View>
  );
}

const isBrandPage = (page: string) => page === "brand" || page === "subagent-ip";
const isFoundationPage = (page: string) => ["foundations", "tokens", "colors", "getting-started", "resources"].includes(page);
const isComponentPage = (page: string) => ["components", "component", "patterns", "flow-chat", "flow-chat-mock", "mobile"].includes(page);

export function SectionNav(props: { nav: LabNavigationProps }) {
  return <If when={isBrandPage(props.nav.page)} else={<>
    <If when={isFoundationPage(props.nav.page)}><FoundationNav nav={props.nav} /></If>
    <If when={isComponentPage(props.nav.page)}>
      <View role="navigation" accessibilityLabel={props.nav.t("design.components")}>
        <NavLink nav={props.nav} hash="#components" label={props.nav.t("design.all")} active={props.nav.page === "components" || props.nav.page === "component"} branch />
        <ComponentIndex nav={props.nav} />
        <NavLink nav={props.nav} hash="#patterns" label={props.nav.t("design.contexts")} active={props.nav.page === "patterns"} />
        <NavLink nav={props.nav} hash="#flow-chat-mock" label={props.nav.t("design.conversation")} active={props.nav.page === "flow-chat-mock"} />
      </View>
    </If>
  </>}>
    <View role="navigation" accessibilityLabel={props.nav.t("design.brand")}>
      <NavLink nav={props.nav} hash="#brand" label={props.nav.t("design.identity")} active={props.nav.page === "brand"} />
      <NavLink nav={props.nav} hash="#subagent-ip" label={props.nav.t("design.characters")} active={props.nav.page === "subagent-ip"} />
    </View>
  </If>;
}

function FoundationNav(props: { nav: LabNavigationProps }) {
  const nav = props.nav;
  return (
    <View role="navigation" accessibilityLabel={nav.t("design.foundations")}>
      <NavLink nav={nav} hash="#foundations" label={nav.t("design.foundations")} branch />
      <View style={{ paddingBottom: space(2) }} accessibilityLabel={nav.t("foundations.contents")}>
        <Each of={foundationSections}>{chapter =>
          <NavLink nav={nav} chapter hash={`#foundations/${chapter().id}`} label={nav.t(chapter().label)}
            active={nav.page === "foundations" && nav.chapter === chapter().id} />
        }</Each>
      </View>
      <NavLink nav={nav} hash="#colors" label={nav.t("nav.colors")} active={nav.page === "colors"} />
      <NavLink nav={nav} hash="#tokens" label={nav.t("design.tokens")} active={nav.page === "tokens"} />
      <NavLink nav={nav} hash="#getting-started" label={nav.t("nav.gettingStarted")} active={nav.page === "getting-started"} />
      <NavLink nav={nav} hash="#resources" label={nav.t("nav.resources")} active={nav.page === "resources"} />
    </View>
  );
}
