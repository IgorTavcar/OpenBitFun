import { computed, effect, List, signal, View, windowSize, type ListRef } from "nsh";
import { componentRegistry, type ComponentMeta } from "@openbitfun/nsh-ui/catalog";
import { Button, Field, Glyph, IconButton, Link, token } from "@openbitfun/nsh-ui";
import { getComponentCategoryLabel, getComponentDescription } from "../src/i18n/componentMetadata";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";

const groups = [...new Set(componentRegistry.map(item => item.category))];
const grouped = groups.map(category => ({ category, entries: componentRegistry.filter(item => item.category === category)
  .sort((a, b) => a.name.localeCompare(b.name)) }));
type CatalogRow = { id: string; category: ComponentMeta["category"]; item?: ComponentMeta };

export function ComponentIndex(props: { nav: LabNavigationProps }) {
  const t = props.nav.t;
  const query = signal("");
  let list: ListRef | undefined;
  const rows = computed<CatalogRow[]>(() => {
    const keywords = query().trim().toLowerCase();
    const entries: CatalogRow[] = [];
    for (const { category, entries: group } of grouped) {
      const label = getComponentCategoryLabel(category, t);
      const matched = keywords ? group.filter(item => [item.name, item.description, item.category, label,
        getComponentDescription(item.name, item.description, t)].join(" ").toLowerCase().includes(keywords)) : group;
      if (!matched.length) continue;
      entries.push({ id: "category-" + category, category }, ...matched.map(item => ({ id: item.name, category, item })));
    }
    return entries;
  });

  effect(() => {
    const index = rows().findIndex(item => item.item?.name === props.nav.component);
    if (index >= 0) list?.scrollToIndex({ index, animated: false, viewPosition: 0.5 });
    else list?.scrollToOffset({ offset: 0, animated: false });
  });

  return <View style={{ gap: space(2), paddingBottom: space(2) }}>
    <Field label={t("design.search")} placeholder={t("design.search")} value={query()} onChange={query.set}
      prefix={<Glyph paths={icons.search} size={14} tone="muted" />} style={{ minHeight: size("control.height.md"), paddingHorizontal: space(2) }}
      suffix={query() ? <IconButton label={t("design.clear")} paths={icons.close} size={24} onPress={() => query.set("")} /> : undefined} />
    <View accessibilityLabel={t("design.results", { count: rows().filter(row => row.item).length })} accessibilityLiveRegion="polite" />
    <If when={rows().length > 0} else={<View style={{ gap: space(2), padding: space(2) }}>
      <LabText role="body.xs" tone="muted">{t("design.noResults")}</LabText>
      <Button label={t("design.clear")} onPress={() => query.set("")} variant="text" size="sm" />
    </View>}>
      <List each={rows()} keyExtractor={entry => entry.id} ref={node => { list = node; }} role="list" accessibilityLabel={t("design.all")}
        estimatedItemSize={29} style={{ height: Math.min(rows().length * 29, Math.floor(windowSize().height * 0.58)), minWidth: 0 }}>
        {entry => <If when={entry().item} else={
          <View style={{ justifyContent: "flex-end", minHeight: 29, paddingHorizontal: space(2), paddingBottom: space(1) }}>
            <LabText role="body.xs" heading={3} chrome tone="muted">{getComponentCategoryLabel(entry().category, t)}</LabText>
          </View>}>
          {item => <Link href={props.nav.url + "#component/" + item().name.toLowerCase()} current={props.nav.component === item().name}
            onOpen={() => props.nav.navigate("#component/" + item().name.toLowerCase())} style={{ minHeight: 29, minWidth: 0,
              paddingHorizontal: space(2), justifyContent: "center", borderRadius: size("radius.md"), backgroundColor: token(
                props.nav.component === item().name ? "color.selection.surface" : "color.surface.canvas") }}
            hoverStyle={{ backgroundColor: token("color.action.quiet.hover") }}>
            <LabText role="label.sm" tone={props.nav.component === item().name ? undefined : "secondary"} chrome lines={1}>{item().name}</LabText>
          </Link>}
        </If>}
      </List>
    </If>
  </View>;
}
