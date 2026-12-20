import { cleanup, computed, createAnimatedValue, effect, reduceMotion, Scroll, signal, View, type JSX, type ScrollEvent, type ScrollRef,
  type StyleProp, type ViewRef, type ViewStyle } from "nsh";
import { Button, Disclosure, Field, Glyph, KeyHint, Select, StatusPill, token } from "@openbitfun/nsh-ui";
import type { ThemeDataName } from "@openbitfun/theme-openbitfun";
import { foundationSections, getFoundationChapter, type FoundationSectionId } from "../src/foundationChapters";
import { themeDataName, type LabAppearance, type LabTranslate } from "../src/nativeLabContract";
import { editableTokenCatalog, nonColorTokenCatalog } from "../src/token-editor/catalog";
import { icons, LabText, size, space } from "./chrome";
import { ColorRelationships, ShapeExplorer, SpacingExplorer } from "./FoundationSpecimens";
import { checkGlyph, Code, compact, CopyAction, cssToken, LabSwitch, replayGlyph, rule, TokenCopy } from "./SpecimenTools";

const modes = ["light", "dark", "highContrastLight", "highContrastDark"] as const;
const densities = ["compact", "comfortable", "touch"] as const;
const typeRows = [
  { role: "heading.page", message: "design.foundations", heading: 3 },
  { role: "body.lg", message: "design.foundationsIntro" },
  { role: "heading.section", message: "design.space", heading: 4 },
  { role: "body.md", message: "design.spaceNote" },
  { role: "label.md", message: "foundations.spacingScale" },
  { role: "code.sm" },
] as const;
const roles = ["heading.page", "heading.section", "body.lg", "body.md", "label.md", "code.sm"] as const;
const metrics = [
  { field: "fontSize", label: "foundations.fontSize" },
  { field: "lineHeight", label: "foundations.lineHeight" },
  { field: "fontWeight", label: "foundations.weight" },
] as const;

function milliseconds(value: string) {
  return Number.parseFloat(value) * (value.endsWith("ms") ? 1 : 1000);
}

const durations = nonColorTokenCatalog.filter(item => item.name.startsWith("motion.duration."))
  .sort((a, b) => milliseconds(a.values.compact ?? "0ms") - milliseconds(b.values.compact ?? "0ms"));
const tokensByName = new Map(editableTokenCatalog.map(item => [item.name, item]));

function typeDeclaration(role: string) {
  return [
    ["font-family", "fontFamily"], ["font-size", "fontSize"], ["font-weight", "fontWeight"],
    ["line-height", "lineHeight"], ["letter-spacing", "letterSpacing"],
  ].map(([property, key]) => property + ": " + cssToken("type." + role + "." + key) + ";").join("\n");
}

function Typography(props: { t: LabTranslate; value: (name: string) => string }) {
  const expanded = signal(false);
  const text = signal("");
  const defaultSample = () => "OpenBitFun — " + props.t("design.foundations");
  return (
    <View style={{ gap: space(5) }}>
      <View accessibilityLabel={props.t("foundations.type.composition")} style={{
        padding: space(compact() ? 5 : 8), borderLeftWidth: size("border.width.strong"), borderColor: token("color.border.default"),
        backgroundColor: token("color.surface.panel"), gap: space(4),
      }}>
        <Each of={typeRows}>{row => (
          <View style={{ flexDirection: compact() ? "column" : "row", alignItems: compact() ? "stretch" : "baseline",
            justifyContent: "space-between", gap: space(compact() ? 2 : 5) }}>
            <View style={{ flex: compact() ? undefined : 1, minWidth: 0 }}>
              <LabText role={row().role} heading={"heading" in row() ? (row() as { heading: number }).heading : undefined}>
                {"message" in row() ? props.t((row() as typeof typeRows[0 | 1 | 2 | 3 | 4]).message) : "gap: " + cssToken("space.4") + ";"}
              </LabText>
            </View>
            <View style={{ width: compact() ? undefined : 116, alignItems: compact() ? "flex-start" : "flex-end" }}>
              <Code tone="muted">{row().role}</Code>
            </View>
          </View>
        )}</Each>
      </View>
      <Disclosure label={props.t("foundations.type.inspect")} open={expanded()} onChange={expanded.set}
        triggerStyle={{ minHeight: size("control.height.sm") }}>
        <View style={{ gap: space(5), paddingTop: space(3) }}>
          <View style={{ flexDirection: compact() ? "column" : "row", alignItems: compact() ? "stretch" : "center", gap: space(3),
            paddingHorizontal: space(4), paddingVertical: space(3), backgroundColor: token("color.surface.subtle"), borderRadius: size("radius.lg") }}>
            <LabText role="label.sm" tone="secondary">{props.t("foundations.tryType")}</LabText>
            <Field label={props.t("foundations.tryType")} value={text()} onChange={text.set} placeholder={defaultSample()}
              maxLength={160} style={{ flex: compact() ? undefined : 1, minWidth: 0 }} />
            <Button label={props.t("foundations.reset")} size="sm" variant="text" disabled={!text()} onPress={() => text.set("")} />
          </View>
          <Each of={roles}>{role => (
            <View style={{ flexDirection: compact() ? "column" : "row", alignItems: compact() ? "stretch" : "center",
              minWidth: 0, paddingVertical: space(3), gap: space(6) }}>
              <View style={{ width: compact() ? "100%" : 210, gap: space(2) }}>
                <LabText role="label.md">{props.t(("foundations.type." + role()) as
                  "foundations.type.heading.page" | "foundations.type.heading.section" | "foundations.type.body.lg" |
                  "foundations.type.body.md" | "foundations.type.label.md" | "foundations.type.code.sm")}</LabText>
                <CopyAction t={props.t} label={"type." + role()} value={typeDeclaration(role())} />
                <View style={{ flexDirection: "row", gap: space(4) }}>
                  <Each of={metrics}>{metric => (
                    <View style={{ gap: space(1) }}><LabText role="label.xs" tone="muted">{props.t(metric().label)}</LabText>
                      <Code>{props.value("type." + role() + "." + metric().field)}</Code></View>
                  )}</Each>
                </View>
              </View>
              <View style={{ flex: compact() ? undefined : 1, minWidth: 0 }}>
                <LabText role={role()}>{text() || defaultSample()}</LabText>
              </View>
            </View>
          )}</Each>
        </View>
      </Disclosure>
    </View>
  );
}

function DurationSample(props: { t: LabTranslate; name: string; value: string; replay: number }) {
  const distance = signal(0);
  const trackInset = computed(() => space(5) + space(1) * 2);
  const travel = createAnimatedValue(0);
  const easing = computed(() => token("motion.easing.standard").match(/-?\d*\.?\d+/g)?.map(Number));
  function play() {
    const requested = easing();
    const ease = requested?.length === 4 ? requested as [number, number, number, number] : "easeInOut";
    travel.set(0);
    if (reduceMotion()) travel.set(distance());
    else void travel.timing(distance(), { duration: milliseconds(props.value), easing: ease });
  }
  effect(() => {
    if (props.replay > 0) play();
  });
  cleanup(() => { void travel.stop(); });
  return (
    <View style={{ display: "grid", gridTemplateColumns: compact() ? "minmax(0,1fr) 48px" : "230px minmax(0,1fr) 48px",
      alignItems: "center", gap: space(compact() ? 2 : 6), minHeight: 52 }}
      onMouseEnter={play} onFocusIn={play}>
      <TokenCopy t={props.t} name={props.name} />
      <View accessibilityElementsHidden style={{ gridRow: compact() ? 2 : undefined, gridColumn: compact() ? "1 / -1" : undefined,
        padding: space(1), borderRadius: size("radius.pill"), backgroundColor: token("color.surface.subtle"), minWidth: 0 }}
        onLayout={event => distance.set(Math.max(0, event.bounds.size.width - trackInset()))}>
        <View style={{ width: space(5), height: space(5), borderRadius: size("radius.pill"), backgroundColor: token("color.content.secondary"),
          transform: [{ translateX: travel }] }} />
      </View>
      <Code tone="muted">{props.value}</Code>
    </View>
  );
}

function AccessibilitySample(props: { t: LabTranslate }) {
  const enabled = signal(false);
  return (
    <View style={[rule(), { flexDirection: compact() ? "column" : "row", justifyContent: "space-between", alignItems: compact() ? "stretch" : "center",
      padding: space(6), gap: space(8), borderRadius: size("radius.lg") }]}>
      <View style={{ gap: space(3), maxWidth: 448, minWidth: 0, flexShrink: 1 }}>
        <LabText role="label.md" heading={3} tone="secondary">{props.t("foundations.keyboard")}</LabText>
        <LabText role="body.sm" tone="secondary">{props.t("foundations.keyboardHint")}</LabText>
        <View accessibilityElementsHidden style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
          <KeyHint label="Tab" /><Glyph paths={icons.arrow} size={14} tone="muted" /><KeyHint label="Space" />
        </View>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(3) }}>
        <LabText role="label.sm">{props.t("foundations.exampleControl")}</LabText>
        <LabSwitch label={props.t("foundations.exampleControl")} value={enabled()} onChange={enabled.set} />
        <StatusPill live label={props.t(enabled() ? "foundations.enabled" : "foundations.disabled")} tone={enabled() ? "success" : "neutral"}
          leading={<Glyph paths={enabled() ? checkGlyph : replayGlyph} size={12} tone={enabled() ? "success" : "muted"} />} />
      </View>
    </View>
  );
}

export function Foundations(props: {
  t: LabTranslate;
  appearance: LabAppearance;
  hash: string;
  navigationRevision: number;
  contentStyle: StyleProp<ViewStyle>;
  onAppearance: (appearance: Partial<LabAppearance>) => void;
  onChapter: (id: FoundationSectionId) => void;
  navigate: (hash: string) => void;
}) {
  const mode = () => themeDataName(props.appearance);
  const replay = signal(0);
  const chapterLead = computed(() => space(4) + space(6));
  const anchors = new Map<FoundationSectionId, ViewRef>();
  const headings = new Map<FoundationSectionId, ViewRef>();
  const offsets = new Map<FoundationSectionId, number>();
  let scroll: ScrollRef | undefined;
  let nextFrame: number | undefined;
  let lastAnchor: string | undefined;
  const value = (name: string) => {
    const item = tokensByName.get(name);
    return item?.values[item.collection === "system" ? props.appearance.density : mode()] ?? token(name);
  };
  const t = props.t;

  function setMode(value: ThemeDataName) {
    props.onAppearance({ colorScheme: value === "dark" || value === "highContrastDark" ? "dark" : "light",
      contrast: value === "dark" || value === "light" ? "standard" : "high" });
  }

  function updateChapter(event: ScrollEvent) {
    if (event.offset.y > 0 && event.offset.y + event.size.height >= event.contentSize.height - 2) {
      props.onChapter("accessibility");
      return;
    }
    let current: FoundationSectionId = "colors";
    for (const section of foundationSections) {
      const y = offsets.get(section.id);
      if (y !== undefined && y <= event.offset.y + chapterLead()) current = section.id;
    }
    props.onChapter(current);
  }

  effect(() => {
    void props.navigationRevision;
    const hash = props.hash;
    const anchor = getFoundationChapter(hash);
    if (nextFrame !== undefined) cancelAnimationFrame(nextFrame);
    nextFrame = requestAnimationFrame(() => {
      const animate = lastAnchor !== undefined && !reduceMotion();
      lastAnchor = hash;
      if (anchor) {
        headings.get(anchor)?.focus();
        anchors.get(anchor)?.reveal({ vertical: "start", animated: animate });
      } else scroll?.scrollTo({ y: 0, animated: animate });
      props.onChapter(anchor ?? "colors");
    });
  });
  cleanup(() => { if (nextFrame !== undefined) cancelAnimationFrame(nextFrame); });

  function chapter(id: FoundationSectionId, exhibit: JSX.Element, action?: JSX.Element) {
    const section = foundationSections.find(section => section.id === id)!;
    return (
      <View role="region" accessibilityLabel={t(section.label)} testID={"foundation-" + id}
        focusable={getFoundationChapter(props.hash) === id}
        ref={ref => { if (ref) headings.set(id, ref); else headings.delete(id); }}
        onLayout={event => offsets.set(id, event.bounds.origin.y)}
        style={{ paddingTop: space(compact() ? 6 : 8), paddingBottom: space(compact() ? 8 : 10), gap: space(6) }}>
        <View ref={ref => { if (ref) anchors.set(id, ref); else anchors.delete(id); }} accessibilityElementsHidden
          style={{ position: "absolute", top: -space(4), left: 0, width: 1, height: 1, pointerEvents: "none" }} />
        <View style={{ flexDirection: compact() ? "column" : "row", alignItems: compact() ? "stretch" : "flex-start", gap: space(4) }}>
          <View style={{ flex: compact() ? undefined : 1, minWidth: 0, gap: space(3) }}>
            <LabText role="heading.section" heading={2}>{t(section.label)}</LabText>
            <LabText role="body.sm" tone="secondary">{t(section.note)}</LabText>
          </View>
          {action}
        </View>
        {exhibit}
      </View>
    );
  }

  return (
    <Scroll ref={ref => { scroll = ref ?? undefined; }} onScroll={updateChapter}
      scrollbar={true} testID="foundations-scroll" style={{ flex: 1, minWidth: 0 }} contentStyle={props.contentStyle}>
      <View style={{ flexDirection: compact() ? "column" : "row", justifyContent: "space-between", alignItems: compact() ? "stretch" : "flex-end",
        gap: space(6), paddingBottom: space(6) }}>
        <View style={{ marginBottom: compact() ? undefined : space(2) }}>
          <LabText role="heading.page" heading={1}>{t("design.foundations")}</LabText>
        </View>
        <View role="group" accessibilityLabel={t("foundations.environment")} style={{ flexDirection: "row", flexWrap: "wrap", gap: space(3) }}>
          <View style={{ gap: space(2) }}>
            <LabText role="body.xs" tone="secondary">{t("colors.mode")}</LabText>
            <Select compact value={mode()} label={t("colors.mode")} onChange={setMode} items={modes.map(value => ({ value, title: t(
              ("colors.mode." + value) as "colors.mode.light" | "colors.mode.dark" | "colors.mode.highContrastLight" | "colors.mode.highContrastDark") }))} />
          </View>
          <View style={{ gap: space(2) }}>
            <LabText role="body.xs" tone="secondary">{t("settings.density")}</LabText>
            <Select compact value={props.appearance.density} label={t("settings.density")} onChange={value => props.onAppearance({ density: value })}
              items={densities.map(value => ({ value, title: t(("settings." + value) as "settings.compact" | "settings.comfortable" | "settings.touch") }))} />
          </View>
        </View>
      </View>
      {chapter("colors", <ColorRelationships t={t} value={value} />,
        <Button size="sm" variant="text" label={t("foundations.allColors")} onPress={() => props.navigate("#colors")}>
          <LabText role="label.sm">{t("foundations.allColors")}</LabText><Glyph paths={icons.arrow} size={14} />
        </Button>)}
      {chapter("type", <Typography t={t} value={value} />)}
      {chapter("space", <SpacingExplorer t={t} value={value} />)}
      {chapter("shape", <ShapeExplorer t={t} value={value} />)}
      {chapter("motion", <View style={{ gap: space(3) }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <LabText role="body.xs" tone="muted">{t("foundations.duration")}</LabText>
          <TokenCopy t={t} name="motion.easing.standard" />
        </View>
        <View style={{ borderTopWidth: 1, borderBottomWidth: 1, borderColor: token("color.border.subtle"), gap: space(3) }}>
          <Each of={durations} key={item => item.name}>
            {item => <DurationSample t={t} name={item().name} value={value(item().name)} replay={replay()} />}
          </Each>
        </View>
        <LabText role="body.sm" tone="muted">{t("foundations.motion.compareHint")}</LabText>
      </View>, <Button label={t("foundations.replay")} size="sm" onPress={() => replay.update(count => count + 1)}>
        <Glyph paths={replayGlyph} size={14} /><LabText role="label.sm">{t("foundations.replay")}</LabText>
      </Button>)}
      {chapter("accessibility", <AccessibilitySample t={t} />)}
      <View style={{ alignItems: "flex-end", paddingTop: space(4) }}>
        <Button label={t("foundations.openTokens")} onPress={() => props.navigate("#tokens")}>
          <LabText role="label.md">{t("foundations.openTokens")}</LabText><Glyph paths={icons.arrow} size={16} />
        </Button>
      </View>
    </Scroll>
  );
}
