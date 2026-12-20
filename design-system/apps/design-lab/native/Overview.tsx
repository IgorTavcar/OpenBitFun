import { lifecycle, signal, View, windowSize } from "nsh";
import { Button, Glyph, Link, TextLabel, token, UiTheme, useAppearance } from "@openbitfun/nsh-ui";
import themes from "@openbitfun/theme-openbitfun/theme-data.json";
import { SubagentHatch } from "./BrandArtwork";
import { useHatchLoop } from "./BrandGallery";
import { GuideBody } from "./Documentation";
import { icons, labFont, LabText, size, space, type LabNavigationProps } from "./chrome";
import { SurfaceMorph } from "./SurfaceMorph";

const compact = () => windowSize().width <= 600;
const stacked = () => windowSize().width <= 860;
const inset = () => Math.max(0, (windowSize().width - 1296) / 2) + space(compact() ? 4 : 6);
const rhythm = () => space(compact() ? 10 : stacked() ? 12 : 16) * 2;
const sections = [
  { id: "components", paths: icons.layers }, { id: "foundations", paths: icons.palette }, { id: "brand", paths: icons.spark },
] as const;

export function Overview(props: { nav: LabNavigationProps; scrollTop: number }) {
  const t = props.nav.t;
  const heroWidth = signal(0);
  const hatch = useHatchLoop(() => props.scrollTop < 400 && lifecycle() !== "background");
  const headline = () => {
    const [min, fluid, max] = token("type.display.fluidTitle.fontSize").match(/[\d.]+/gu)?.map(Number) ?? [32, 3.2, 48];
    return Math.max(min, Math.min(max, fluid * windowSize().width / 100));
  };
  const heroArt = () => stacked() ? Math.min(space(16) * (compact() ? 2 : 3), heroWidth() * (compact() ? 0.35 : 0.4)) * 0.64
    : Math.min(256, Math.max(0, heroWidth() - space(12)) * 0.4 / 1.4 * 0.64);
  const heroTextWidth = () => {
    const available = Math.min(heroWidth() || Infinity, Math.max(0, windowSize().width - 2 * inset()));
    return stacked() ? available : Math.max(0, (available - space(12)) / 1.4);
  };
  const action = () => ({ minHeight: size("control.height.md"), borderRadius: size("radius.pill"), paddingHorizontal: space(4) });
  return <View style={{ paddingTop: space(compact() ? 8 : 16) * 2, gap: rhythm() }}>
    <View style={{ paddingHorizontal: inset(), gap: rhythm() }}>
      <View onLayout={event => heroWidth.set(event.bounds.size.width)} style={{
        display: "grid", gridTemplateColumns: stacked() ? "minmax(0,1fr)" : "minmax(0,1fr) minmax(0,.4fr)",
        alignItems: "center", gap: space(stacked() ? 6 : 12), paddingBottom: stacked() ? space(compact() ? 10 : 12) * 2 : 0,
      }}>
        <View style={{ gridRow: 1, minWidth: 0, maxWidth: heroTextWidth() }}>
          <TextLabel heading={1} size={headline()} lineHeight={headline() * size("type.display.fluidTitle.lineHeight")}
            weight={size("type.display.sm.fontWeight")} style={{ fontFamily: labFont, maxWidth: Math.min(headline() * 17, heroTextWidth()),
              letterSpacing: headline() * size("type.display.fluidTitle.letterSpacing") / 16 }}>
            {t("design.slogan")}
          </TextLabel>
          <View style={{ marginTop: space(4) * 2 }}>
            <LabText role="body.lg" tone="secondary" chrome
              style={{ width: "100%", maxWidth: Math.min(stacked() ? 620 : 728, heroTextWidth()), flexShrink: 1 }}>
              {t("design.sloganSupport")}
            </LabText>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(3), marginTop: space(8) * 2 }}>
            <Button label={t("design.components")} onPress={() => props.nav.navigate("#components")} variant="primary" style={action()}>
              <TextLabel size={size("type.label.md.fontSize")} style={{ color: token("color.action.primary.content") }}>{t("design.components")}</TextLabel>
              <Glyph paths={icons.arrow} size={16} color={token("color.action.primary.content")} />
            </Button>
            <Button label={t("nav.gettingStarted")} onPress={() => props.nav.navigate("#getting-started")} variant="soft" style={action()}>
              <LabText role="label.md">{t("nav.gettingStarted")}</LabText>
            </Button>
          </View>
        </View>
        <View accessibilityElementsHidden style={{ gridRow: stacked() ? 2 : 1, gridColumn: stacked() ? 1 : 2, justifySelf: stacked() ? "start" : "center",
          transform: [{ translateY: stacked() ? 0 : -(size("control.height.md") + space(8) * 2) / 2 }] }}>
          <SubagentHatch id="robot-03" size={heroArt()} phase={hatch()} />
        </View>
      </View>
      <SurfaceMorph t={t} scrollTop={props.scrollTop} />
      <View style={{ gap: space(8) }}>
        <LabText role="heading.page" heading={2} chrome>{t("gettingStarted.title")}</LabText>
        <GuideBody nav={props.nav} stack={stacked()} headingLevel={3} />
      </View>
    </View>
    <OverviewFooter nav={props.nav} />
  </View>;
}

function OverviewFooter(props: { nav: LabNavigationProps }) {
  const t = props.nav.t;
  const appearance = useAppearance;
  const dark = () => ({ ...appearance(), tokens: { ...appearance().tokens, ...themes.dark } });
  return <UiTheme.Provider value={dark()}>
    <View style={{ backgroundColor: token("color.content.onLight"), paddingHorizontal: inset(), paddingTop: space(12) * 2,
      paddingBottom: space(6) * 2, gap: space(stacked() ? 8 : 12) * 2 }}>
      <View style={{ display: "grid", gridTemplateColumns: stacked() ? "minmax(0,1fr)" : "minmax(0,1.1fr) minmax(0,3fr)", gap: space(12) }}>
        <View style={{ minWidth: 0, gap: space(3) * 2, paddingRight: stacked() ? 0 : space(6), borderRightWidth: stacked() ? 0 : 1,
          borderColor: token("color.border.subtle") }}>
          <Link href="https://openbitfun.com/" label={t("design.homeFooter.siteLabel")}
            style={{ flexDirection: "row", alignItems: "center", gap: space(2), alignSelf: "flex-start" }}>
            <TextLabel size={25} lineHeight={25} weight="500" style={{ fontFamily: labFont, letterSpacing: -1.25 }}>&gt;_ OpenBitFun</TextLabel>
            <Glyph paths={icons.external} size={14} tone="muted" />
          </Link>
          <LabText role="label.md" chrome tone="secondary">{t("design.homeFooter.tagline")}{"\n"}{t("design.homeFooter.taglineAccent")}</LabText>
          <View accessibilityElementsHidden style={{ flexDirection: "row", alignItems: "center", gap: space(2), marginTop: "auto" }}>
            <Each of={Array.from({ length: 8 }, (_, index) => index)}>{index => <View style={{ width: space(1), height: space(1),
              backgroundColor: token(index() === 0 ? "color.accent.default" : "color.content.muted") }} />}</Each>
          </View>
        </View>
        <View role="navigation" accessibilityLabel={t("design.homeFooter.pathsLabel")} style={{ display: "grid",
          gridTemplateColumns: compact() ? "minmax(0,1fr)" : "repeat(3,minmax(0,1fr))", gap: space(compact() ? 8 : 10) }}>
          <Each of={sections}>{section => <Link href={props.nav.url + "#" + section().id} onOpen={() => props.nav.navigate("#" + section().id)}
            style={{ minWidth: 0, gap: space(4) * 2 }}>
            <Glyph paths={section().paths} size={20} />
            <LabText role="heading.section" heading={2} chrome>{t(`design.${section().id}`)}</LabText>
            <LabText role="label.md" tone="secondary" chrome>{t(`design.${section().id}Intro`)}</LabText>
            <Glyph paths={icons.arrow} size={16} tone="secondary" />
          </Link>}</Each>
        </View>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: space(3),
        paddingTop: space(6), borderTopWidth: 1, borderColor: token("color.border.subtle") }}>
        <LabText role="body.xs" tone="muted" chrome>{t("design.homeFooter.copyright", { year: new Date().getFullYear() })}</LabText>
        <Link href="mailto:hello@openbitfun.com" label={t("design.homeFooter.contactLabel")}><LabText role="body.xs" tone="secondary" chrome>{t("design.homeFooter.contact")}</LabText></Link>
        <LabText role="body.xs" tone="muted" chrome>{t("design.homeFooter.openSource")} · {t("design.homeFooter.license")}</LabText>
      </View>
    </View>
  </UiTheme.Provider>;
}
