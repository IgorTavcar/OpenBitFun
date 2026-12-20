import { Scroll, signal, View } from "nsh";
import { Button, Field, Glyph, Icon, Select, TabGroup, iconNames, token, type ButtonSize, type ButtonVariant } from "@openbitfun/nsh-ui";
import type { ComponentMeta } from "@openbitfun/nsh-ui/catalog";
import type { LabAppearance, LabTranslate } from "../src/nativeLabContract";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";
import { Code } from "./SpecimenTools";
import { ReferenceWorkbench } from "./ReferenceWorkbench";

const iconSizes = { "2xs": "size2xs", xs: "sizeXs", sm: "sizeSm", md: "sizeMd", lg: "sizeLg" } as const;
const tones = ["inherit", "primary", "secondary", "muted", "disabled", "info", "success", "warning", "danger"] as const;
const sizes: readonly ButtonSize[] = ["xs", "sm", "md", "lg"];
const stateNames = ["default", "hover", "active", "disabled"] as const;
const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: space(2), minWidth: 0 });

export function CatalogIcon(props: { name: string; size?: number; tint?: string }) {
  return <Icon name={props.name} size={props.size ?? 16} tint={props.tint} />;
}

export function IconReference(props: { meta: ComponentMeta; nav: LabNavigationProps; appearance: LabAppearance }) {
  const query = signal("");
  const selected = signal("search");
  const tone = signal<typeof tones[number]>("inherit");
  const scale = signal<keyof typeof iconSizes>("lg");
  const t = props.nav.t;
  const filtered = () => iconNames.filter(name => name.includes(query().trim().toLowerCase()));
  const tint = () => {
    const chosen = tone();
    if (chosen === "inherit") return token("color.content.primary");
    if (chosen === "primary" || chosen === "secondary" || chosen === "muted" || chosen === "disabled") return token(`color.content.${chosen}`);
    return token(`color.status.${chosen}.content`);
  };
  return <ReferenceWorkbench meta={props.meta} nav={props.nav} appearance={props.appearance}
    code={'import { Icon } from "@openbitfun/nsh-ui";\n\n<Icon name="search" size="lg" />'}
    render={() => <View style={{ alignItems: "center", gap: space(3) }}>
      <CatalogIcon name={selected()} tint={tint()} size={size(`control.icon.${iconSizes[scale()]}`)} /><LabText role="code.sm">{selected()}</LabText>
    </View>}
    controls={<View style={{ gap: space(2) }}>
      <Select label={t("detail.name")} value={selected()} onChange={selected.set} items={iconNames.map(name => ({ value: name, title: name }))} />
      <Select label={t("detail.size")} value={scale()} onChange={scale.set}
        items={(Object.keys(iconSizes) as Array<keyof typeof iconSizes>).map(value => ({ value, title: value }))} />
      <Select label={t("detail.variant")} value={tone()} onChange={tone.set}
        items={tones.map(value => ({ value, title: value }))} />
    </View>}
    extra={<IconCompositions t={t} />}
    overviewContent={<View style={{ padding: space(6), gap: space(4), minWidth: 0 }}>
      <Field label={t("preview.searchIcons")} placeholder={t("preview.searchIcons")} value={query()} onChange={query.set}
        prefix={<Glyph paths={icons.search} size={16} tone="secondary" />} />
      <If when={filtered().length > 0} else={<LabText role="body.sm" tone="muted">{t("search.noResults", { query: query() })}</LabText>}>
        <Scroll scrollbar style={{ maxHeight: 480, minWidth: 0 }} contentStyle={{ flexDirection: "row", flexWrap: "wrap", gap: space(2) }}>
          <Each of={filtered()} key={name => name}>{name => <Button label={name()} size="sm" variant="quiet"
            selected={selected() === name()} onPress={() => selected.set(name())}
            style={{ width: 112, minHeight: 72, flexDirection: "column", gap: space(2), padding: space(2) }}>
            <CatalogIcon name={name()} size={24} tint={token("color.content.secondary")} />
            <LabText role="code.sm" tone="secondary" lines={1}>{name()}</LabText>
          </Button>}</Each>
        </Scroll>
      </If>
    </View>} />;
}

function IconCompositions(props: { t: LabTranslate }) {
  const t = props.t;
  const session = () => t("components.preview.session");
  const tab = signal("session");
  const imageInput = signal(session());
  const pathInput = signal(session());
  const base = () => token("color.content.primary");
  const ink = (variant: ButtonVariant) => variant === "primary" ? token("color.action.primary.content") : base();
  const sessionIcon = (path: boolean, color = base(), extent = 16) => path
    ? <Glyph paths={icons.chat} color={color} size={extent} width={size("control.icon.strokeWidth")} />
    : <CatalogIcon name="session" tint={color} size={extent} />;
  const action = (path: boolean, variant: ButtonVariant, extent: ButtonSize, disabled = false) => <Button label={session()}
    variant={variant} size={extent} disabled={disabled} onPress={() => {}} leading={sessionIcon(path, ink(variant))}
    trailing={<CatalogIcon name={path ? "chevron-right" : "chevron-down"} tint={ink(variant)} />} />;

  return <View role="region" accessibilityLabel={t("detail.iconComposition")} style={{ gap: space(4) }}>
    <LabText role="heading.section" heading={2}>{t("design.contexts")}</LabText>
    <LabText role="heading.panel" heading={3}>{t("detail.iconComposition")}</LabText>
    <LabText role="body.sm" tone="secondary">{t("detail.iconCompositionHint")}</LabText>
    <Each of={["panel", "tertiary"] as const}>{surface => <View style={{ gap: space(2), padding: space(4),
      backgroundColor: token(`color.surface.${surface()}`), borderColor: token("color.border.subtle"), borderWidth: 1, borderRadius: size("radius.md") }}>
      <Each of={["outline", "primary"] as const}>{variant => <Each of={[false, true]}>{disabled => <View style={row()}>
        <View style={{ minWidth: 128 }}><Code>{variant()} / {disabled() ? "disabled" : "default"}</Code></View>
        {action(false, variant(), "sm", disabled())}{action(true, variant(), "sm", disabled())}
      </View>}</Each>}</Each>
      <Each of={stateNames}>{state => <View style={row()}>
        <View style={{ minWidth: 128 }}><Code>IconButton / {state()}</Code></View>
        <Each of={[22, 30]}>{extent => <Button size="xs" variant={extent() === 22 ? "quiet" : "outline"} label={`${extent()}px / ${state()}`}
          style={{ width: extent(), height: extent(), minHeight: extent(), paddingHorizontal: 0,
            borderRadius: size(extent() === 22 ? "radius.sm" : "radius.pill"), backgroundColor: state() === "hover"
              ? token("color.action.neutral.surfaceHover") : state() === "active" ? token("color.action.neutral.surfacePressed") : undefined }}
          disabled={state() === "disabled"} onPress={() => {}}>{sessionIcon(false, base(), 14)}</Button>}</Each>
      </View>}</Each>
    </View>}</Each>
    <Each of={sizes}>{extent => <View style={row()}>
      <View style={{ minWidth: 128 }}><Code>Button / {extent()}</Code></View>
      {action(false, "outline", extent())}{action(true, "outline", extent())}
      <Each of={[false, true]}>{path => <Button size={extent()} variant="quiet" label={`${path() ? "Vector" : "Icon"} / ${extent()}`}
        onPress={() => {}}>{sessionIcon(path())}</Button>}</Each>
    </View>}</Each>
    <TabGroup label={t("components.preview.tabGroupLabel")} value={tab()} onChange={tab.set} items={[
      { value: "session", label: session(), icon: sessionIcon(true) },
      { value: "settings", label: t("components.preview.settings"), icon: <CatalogIcon name="settings" /> },
      { value: "assistant", label: t("components.preview.assistant"), icon: <CatalogIcon name="user" /> },
    ]} />
    <View style={row()}>
      <Field label="Icon" prefix={sessionIcon(false)} suffix={<CatalogIcon name="chevron-right" />} style={{ flexBasis: 200 }}
        value={imageInput()} onChange={imageInput.set} />
      <Field label="SVG" prefix={sessionIcon(true)} suffix={<CatalogIcon name="chevron-right" />} style={{ flexBasis: 200 }}
        value={pathInput()} onChange={pathInput.set} />
    </View>
  </View>;
}
