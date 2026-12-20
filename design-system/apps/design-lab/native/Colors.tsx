import { computed, List, Scroll, signal, View, windowSize, type JSX } from "nsh";
import { Button, Field, Glyph, Select, TabGroup, TextLabel, token } from "@openbitfun/nsh-ui";
import { themeContractVersion, type ThemeDataName } from "@openbitfun/theme-openbitfun";
import { referenceColorScales, type ReferenceColorScaleName } from "@openbitfun/theme-openbitfun/authoring";
import type { TranslateParams } from "../src/i18n/core.mjs";
import type { MessageKey } from "../src/i18n/messages";
import { themeDataName, type LabAppearance } from "../src/nativeLabContract";
import {
  coreDescriptionKeys, formatColorValue, getSemanticGroup, getVisibleColors, groupEnglishLabels, groupLabelKeys,
  modeLabelKeys, referenceNameByValue, referenceScaleNames, sectionTabs, semanticColorTokens, semanticGroupOrder,
  type ColorSection, type SemanticColorGroup,
} from "../src/colorReference";
import { icons, LabText, size, space } from "./chrome";

type Translate = (key: MessageKey, params?: TranslateParams) => string;
type Color = typeof semanticColorTokens[number];
const modes = ["light", "dark", "highContrastLight", "highContrastDark"] as const;
const densities = ["compact", "comfortable", "touch"] as const;
const short = () => windowSize().width <= 600;
const colorGroups: Record<SemanticColorGroup, string> = {
  surface: "color.surface.panel", content: "color.content.primary", action: "color.action.primary.background",
  accent: "color.accent.default", border: "color.border.default", field: "color.field.background",
  control: "color.control.switch.trackChecked", focus: "color.focus.ring", status: "color.status.warning.content",
};

function ColorTile(props: { value: string; size?: number }) {
  return (
    <View accessibilityElementsHidden style={{
      width: props.size, height: props.size ?? 38, flexShrink: 0, borderWidth: 1,
      borderRadius: size(props.size ? "radius.xs" : "radius.sm"), borderColor: token("color.border.subtle"), backgroundColor: props.value,
    }} />
  );
}

function ColorCode(props: { children: JSX.Element; lines?: number }) {
  return (
    <TextLabel size={size("type.micro.fontSize")} tone="secondary" mono style={{
      minWidth: 0, flexShrink: 1, numberOfLines: props.lines, textOverflow: props.lines ? "ellipsis" : undefined,
    }}>{props.children}</TextLabel>
  );
}

function ColorValue(props: { value: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space(3), minWidth: 0 }}>
      <ColorTile value={props.value} size={19} />
      <ColorCode lines={1}>{formatColorValue(props.value)}</ColorCode>
    </View>
  );
}

function ContextControl(props: { label: string; children: JSX.Element }) {
  return (
    <View style={{ flexDirection: short() ? "column" : "row", gap: 9, alignItems: short() ? "stretch" : "center" }}>
      <LabText role="body.xs" strong>{props.label}</LabText>
      {props.children}
    </View>
  );
}

function ColorPanel(props: { section: ColorSection; heading: string; text?: string; tools?: JSX.Element; children: JSX.Element }) {
  return (
    <View role="tabpanel" nativeID={`colors-${props.section}`} accessibilityLabel={props.heading} style={{
      backgroundColor: token("color.surface.panel"), borderRadius: size("radius.lg"), overflow: "hidden",
    }}>
      <View style={{
        flexDirection: short() ? "column" : "row", minHeight: 66, alignItems: short() ? "stretch" : "center",
        justifyContent: "space-between", paddingHorizontal: space(4), paddingLeft: space(6), paddingVertical: space(3), gap: space(6),
      }}>
        <View style={{ gap: space(1), minWidth: 0, flexShrink: 1 }}>
          <LabText heading={2} role="heading.section">{props.heading}</LabText>
          <If when={props.text}>{text => <LabText role="support" tone="secondary">{text()}</LabText>}</If>
        </View>
        {props.tools}
      </View>
      {props.children}
    </View>
  );
}

function Row(props: { tracks: string; header?: boolean; height: number; children: JSX.Element }) {
  return (
    <View role="row" style={{
      display: "grid", gridTemplateColumns: props.tracks, alignItems: "center", minHeight: props.height,
      borderBottomWidth: 1, borderColor: token("color.border.subtle"),
      backgroundColor: props.header ? token("color.surface.subtle") : undefined,
    }}>{props.children}</View>
  );
}

function Cell(props: { header?: boolean; children: JSX.Element }) {
  return <View role={props.header ? "columnheader" : "cell"}
    style={{ paddingHorizontal: space(4), paddingVertical: 9, minWidth: 0 }}>{props.children}</View>;
}

function ColorTable<RowData>(props: {
  columns: readonly string[]; rows: readonly RowData[]; tracks: string; minWidth: number; rowHeight: number; label: string;
  keyOf: (row: RowData) => string; empty?: string; children: (row: () => RowData, index: () => number) => JSX.Element;
}) {
  const width = signal(0);
  return (
    <Scroll horizontal scrollbar={true} onLayout={event => width.set(event.bounds.size.width)}>
      <List viewport="parent" role="table" accessibilityLabel={props.label}
        keyExtractor={props.keyOf} each={props.rows} estimatedItemSize={props.rowHeight}
        style={{ width: Math.max(props.minWidth, width()) }}
        header={<Row tracks={props.tracks} height={46} header>
          <Each of={props.columns} key={(_, index) => index}>{label =>
            <Cell header><LabText role="support" tone="secondary" strong lines={1}>{label()}</LabText></Cell>
          }</Each>
        </Row>}
        empty={<If when={props.empty}><View style={{ alignItems: "center", minHeight: 96, padding: space(6) }}>
          <LabText role="body.xs" tone="muted">{props.empty}</LabText>
        </View></If>}>
        {props.children}
      </List>
    </Scroll>
  );
}

const semanticTracks = "9% 17% repeat(4, 14%) 18%";
type SemanticRow = { color: Color; group: SemanticColorGroup; showGroup: boolean };

function SemanticColors(props: { t: Translate; query: string; expanded: boolean; category: "all" | SemanticColorGroup;
  onFilter: (query: string) => void; onCategory: (category: "all" | SemanticColorGroup) => void; onExpand: () => void }) {
  const t = props.t;
  const items = computed(() => {
    let previous: SemanticColorGroup | undefined;
    return getVisibleColors(props.category, props.query, props.expanded).map((color): SemanticRow => {
      const group = getSemanticGroup(color);
      const showGroup = previous !== group;
      previous = group;
      return { color, group, showGroup };
    });
  });
  return (
    <ColorPanel section="semantic" heading={t("colors.semantic.title")} tools={
      <View style={{ flexDirection: short() ? "column" : "row", gap: space(3), alignItems: short() ? "stretch" : "center" }}>
        <Field label={t("colors.semantic.searchLabel")} placeholder={t("colors.semantic.searchPlaceholder")} value={props.query}
          onChange={props.onFilter} prefix={<Glyph paths={icons.search} size={16} />} style={{ minWidth: 192 }} />
        <Select label={t("colors.semantic.categoryLabel")} value={props.category} onChange={props.onCategory} compact
          items={[{ value: "all" as const, title: t("colors.semantic.allCategories") },
            ...semanticGroupOrder.map(value => ({ value, title: t(groupLabelKeys[value]) }))]} />
      </View>}>
      <ColorTable columns={[t("colors.column.category"), t("colors.column.token"), ...modes.map(mode => t(modeLabelKeys[mode])), t("colors.column.description")]}
        rows={items()} keyOf={row => row.color.name} tracks={semanticTracks} label={t("colors.semantic.title")} minWidth={1180} rowHeight={48} empty={t("colors.empty")}>
        {row => (
          <Row tracks={semanticTracks} height={48}>
            <Cell><If when={row().showGroup}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space(3) }}>
                <ColorTile value={token(colorGroups[row().group])} size={10} />
                <View style={{ gap: space(1) }}>
                  <LabText role="body.xs" strong>{t(groupLabelKeys[row().group])}</LabText>
                  <LabText role="support" tone="secondary">{groupEnglishLabels[row().group]}</LabText>
                </View>
              </View>
            </If></Cell>
            <Cell><ColorCode>{row().color.name}</ColorCode></Cell>
            <Each of={modes}>{mode => <Cell><ColorValue value={row().color.values[mode()]} /></Cell>}</Each>
            <Cell><LabText role="support" tone="secondary">
              {t(coreDescriptionKeys[row().color.name] ?? "colors.description.generic", { group: t(groupLabelKeys[row().group]) })}
            </LabText></Cell>
          </Row>
        )}
      </ColorTable>
      <If when={props.category === "all" && !props.query.trim()}>
        <View style={{ alignItems: "center", padding: space(4) }}>
          <Button variant="text" size="sm" label={t(props.expanded ? "colors.collapse" : "colors.expand")}
            expanded={props.expanded} onPress={props.onExpand}>
            <LabText role="label.sm">{t(props.expanded ? "colors.collapse" : "colors.expand")}</LabText>
            <Glyph paths={props.expanded ? icons.chevronUp : icons.chevronDown} size={14} />
          </Button>
        </View>
      </If>
    </ColorPanel>
  );
}

const scaleName = (scale: string) => scale.charAt(0).toUpperCase() + scale.slice(1);
const scaleItems = referenceScaleNames.map(value => ({ value, title: scaleName(value) }));

function ColorScale(props: { t: Translate; scale: ReferenceColorScaleName; onChange: (scale: ReferenceColorScaleName) => void }) {
  const t = props.t;
  return (
    <ColorPanel section="scale" heading={t("colors.scale.title")} tools={
      <ContextControl label={t("colors.scale.paletteLabel")}>
        <Select label={t("colors.scale.paletteLabel")} items={scaleItems} value={props.scale} onChange={props.onChange} compact />
      </ContextControl>}>
      <Scroll horizontal scrollbar={true} contentStyle={{ flexDirection: "row", gap: space(3), padding: space(4), paddingBottom: space(3) }}>
        <Each of={referenceColorScales[props.scale]} key={entry => entry.name}>{entry =>
          <View style={{ minWidth: 92, flexShrink: 0, gap: 9 }}>
            <View style={{ alignItems: "center" }}><LabText role="support" tone="secondary">{entry().step}</LabText></View>
            <ColorTile value={entry().value} />
            <View style={{ alignItems: "center" }}><ColorCode>{formatColorValue(entry().value)}</ColorCode></View>
          </View>
        }</Each>
      </Scroll>
    </ColorPanel>
  );
}

function ColorPalette(props: { t: Translate }) {
  const t = props.t;
  return (
    <ColorPanel section="palette" heading={t("colors.palette.title")} text={t("colors.palette.description")}>
      <View style={{ display: "grid", gridTemplateColumns: windowSize().width <= 1240 ? "minmax(0, 1fr)" : "repeat(2, minmax(0, 1fr))",
        gap: space(3), padding: space(4) }}>
        <Each of={referenceScaleNames}>{scale =>
          <View style={{ flexDirection: "row", alignItems: "center", padding: 13, gap: space(4) }}>
            <View style={{ width: 92, gap: space(1) }}>
              <LabText role="support" strong>{scaleName(scale())}</LabText>
              <LabText role="overline.sm" tone="muted">{t("tokens.palette.scaleSteps", { count: referenceColorScales[scale()].length })}</LabText>
            </View>
            <View style={{ flex: 1, flexDirection: "row", height: 38, overflow: "hidden", borderWidth: 1,
              borderColor: token("color.border.subtle"), borderRadius: size("radius.sm") }}>
              <Each of={referenceColorScales[scale()]} key={entry => entry.name}>{entry =>
                <View role="image" accessibilityLabel={`${entry().name} · ${entry().value}`}
                  style={{ flex: 1, minWidth: 8, backgroundColor: entry().value }} />
              }</Each>
            </View>
          </View>
        }</Each>
      </View>
    </ColorPanel>
  );
}

const mappingTracks = "40% 32% 28%";

function ColorMapping(props: { t: Translate; mode: ThemeDataName }) {
  const t = props.t;
  return (
    <ColorPanel section="mapping" heading={t("colors.mapping.title")} text={t("colors.mapping.description")}>
      <ColorTable columns={[t("colors.column.token"), t("colors.mapping.reference"), t("colors.mapping.resolved", { mode: t(modeLabelKeys[props.mode]) })]}
        rows={semanticColorTokens} keyOf={row => row.name} tracks={mappingTracks} label={t("colors.mapping.title")} minWidth={760} rowHeight={46}>
        {row => (
          <Row tracks={mappingTracks} height={46}>
            <Cell><ColorCode>{row().name}</ColorCode></Cell>
            <Cell><ColorCode>{referenceNameByValue.get(row().values[props.mode].toLowerCase()) ?? t("colors.mapping.unmapped")}</ColorCode></Cell>
            <Cell><ColorValue value={row().values[props.mode]} /></Cell>
          </Row>
        )}
      </ColorTable>
    </ColorPanel>
  );
}

export function Colors(props: { t: Translate; appearance: LabAppearance; onAppearance: (appearance: Partial<LabAppearance>) => void }) {
  const t = props.t;
  const active = signal<ColorSection>("semantic");
  const category = signal<"all" | SemanticColorGroup>("all");
  const query = signal("");
  const expanded = signal(false);
  const scale = signal<ReferenceColorScaleName>("blue");
  const mode = () => themeDataName(props.appearance);
  const setMode = (value: ThemeDataName) => props.onAppearance({
    colorScheme: value === "dark" || value === "highContrastDark" ? "dark" : "light",
    contrast: value === "dark" || value === "light" ? "standard" : "high",
  });
  return (
    <View role="region" accessibilityLabel={t("nav.colors")} style={{ gap: space(6) }}>
      <View style={{ flexDirection: windowSize().width <= 1240 ? "column" : "row", justifyContent: "space-between", gap: space(6) }}>
        <LabText role="heading.page" heading={1}>{t("nav.colors")}</LabText>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(4) }}>
          <ContextControl label={t("colors.theme")}><LabText role="body.sm" tone="secondary">
            {t("colors.themeName", { version: themeContractVersion })}
          </LabText></ContextControl>
          <ContextControl label={t("colors.mode")}>
            <Select label={t("colors.mode")} value={mode()} onChange={setMode} compact
              prefix={<Glyph paths={mode() === "light" ? icons.sun : mode() === "dark" ? icons.moon : icons.contrast} size={16} />}
              items={modes.map(value => ({ value, title: t(modeLabelKeys[value]) }))} />
          </ContextControl>
          <ContextControl label={t("colors.density")}>
            <Select label={t("colors.density")} value={props.appearance.density}
              onChange={density => props.onAppearance({ density })} compact prefix={<Glyph paths={icons.grid} size={16} />}
              items={densities.map(value => ({ value, title: t(`settings.${value}`) }))} />
          </ContextControl>
        </View>
      </View>
      <Scroll horizontal scrollbar={false} contentStyle={{ paddingTop: space(1), paddingBottom: space(short() ? 3 : 2) }}>
        <TabGroup variant="surface" label={t("colors.tabsLabel")} items={sectionTabs.map(tab => ({ value: tab.id, label: t(tab.label) }))}
          value={active()} onChange={active.set} />
      </Scroll>
      <If when={active() === "semantic"}>
        <SemanticColors t={t} category={category()} query={query()} expanded={expanded()}
          onFilter={query.set} onCategory={category.set} onExpand={() => expanded.update(current => !current)} />
      </If>
      <If when={active() === "scale"}><ColorScale t={t} scale={scale()} onChange={scale.set} /></If>
      <If when={active() === "palette"}><ColorPalette t={t} /></If>
      <If when={active() === "mapping"}><ColorMapping t={t} mode={mode()} /></If>
    </View>
  );
}
