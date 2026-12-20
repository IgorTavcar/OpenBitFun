import { Scroll, View, windowSize, type InputRef, type JSX } from "nsh";
import { Button, Field, Icon, Link, TabGroup, TextLabel, token } from "@openbitfun/nsh-ui";
import { condensed, corner, KeyHint, KindMark, mobile, QuickChip, SearchSymbol, wideHero } from "./Frame";
import { guideUrl, normal, openGuide, type Entry, type Filter, type Playbook } from "./model";

export function Heading(props: { eyebrow?: string; title: string; size?: number; children?: JSX.Element }) {
  const size = () => props.size ?? Math.max(20, Math.min(26, windowSize().width * 0.022));
  return (
    <View style={{ minWidth: 0, gap: 10 }}>
      <If when={props.eyebrow}><TextLabel size={12} weight="600" tone="accent" style={{ letterSpacing: 0.75 }}>{props.eyebrow}</TextLabel></If>
      <TextLabel size={size()} weight="700" heading={2} lineHeight={size() * 1.3}
        style={{ letterSpacing: size() * -0.01 }}>{props.title}</TextLabel>
      {props.children}
    </View>
  );
}

export function Grid(props: { columns: number; gap?: number; children: JSX.Element }) {
  return (
    <View style={{ display: "grid", gridTemplateColumns: `repeat(${props.columns}, minmax(0, 1fr))`,
      gap: props.gap ?? 14, minWidth: 0 }}>
      {props.children}
    </View>
  );
}

function Coverage(props: { ui: Playbook }) {
  const ui = props.ui, t = ui.translate;
  const stats = () => [
    { label: t("项功能指南", "feature guides"), count: ui.catalog.counts.features },
    { label: t("个设置页面", "settings pages"), count: ui.catalog.counts.settings },
    { label: t("项细项说明", "documented capabilities"), count: ui.catalog.counts.documentedItems },
  ];
  return (
    <View role="group" accessibilityLabel={t("指南收录统计", "Playbook coverage")}
      style={{ ...corner(16), borderColor: token("color.border.subtle"), alignSelf: mobile() ? "stretch" : "flex-start", flexShrink: 0,
        flexDirection: "row", alignItems: "center", justifyContent: mobile() ? "space-between" : "flex-start",
        gap: mobile() ? 8 : 14, paddingHorizontal: mobile() ? 12 : 16, paddingVertical: 10 }}>
      <Each of={stats()} key={item => item.label}>
        {(item, index) => (
          <>
            <If when={index() > 0}>
              <View accessibilityElementsHidden style={{ width: 1, height: 26, backgroundColor: token("color.border.subtle") }} />
            </If>
            <View style={{ gap: 2 }}>
              <TextLabel tone="accent" mono size={20} lineHeight={22} weight="700">{ui.count(item().count)}</TextLabel>
              <TextLabel tone="muted" size={11} lineHeight={15}>{item().label}</TextLabel>
            </View>
          </>
        )}
      </Each>
    </View>
  );
}

function Hero(props: { ui: Playbook }) {
  const ui = props.ui, t = ui.translate;
  const hero = ui.catalog.playbook.hero;
  const titleSize = () => Math.max(28, Math.min(44, windowSize().width * 0.034));
  const subtitleSize = () => Math.max(19, Math.min(26, windowSize().width * 0.021));
  let input: InputRef | null = null;
  return (
    <View style={{ paddingTop: mobile() ? 32 : 48, paddingBottom: mobile() ? 28 : 40 }}>
      <TextLabel size={12} lineHeight={21} weight="600" tone="accent" style={{ letterSpacing: 0.24, marginBottom: 10 }}>
        {ui.local(hero, "kicker")}
      </TextLabel>
      <View role="header" accessibilityLevel={1} style={{ gap: 8, maxWidth: 880 }}>
        <TextLabel size={titleSize()} weight="700" lineHeight={titleSize() * 1.25}
          style={{ letterSpacing: titleSize() * -0.02 }}>{ui.local(hero, "title")}</TextLabel>
        <TextLabel size={subtitleSize()} tone="accent" weight="600" lineHeight={subtitleSize() * 1.35}
          style={{ letterSpacing: subtitleSize() * -0.02 }}>
          {t("既能亲手掌控，也能一句话交给智能体。", "Clear steps for you—or one sentence for your agent.")}
        </TextLabel>
      </View>
      <TextLabel tone="secondary" size={mobile() ? 15 : 16} lineHeight={mobile() ? 26.25 : 28}
        style={{ marginTop: 18, marginBottom: 28, maxWidth: 680 }}>
        {ui.local(hero, "subtitle")}
      </TextLabel>
      <View style={{ flexDirection: wideHero() ? "row" : "column", alignItems: wideHero() ? "center" : "stretch",
        gap: Math.max(20, Math.min(32, windowSize().width * 0.025)) }}>
        <Field testID="capability-search" label={t("搜索功能与设置", "Search features and settings")}
          placeholder={t("搜索你想做的事，例如：连接模型、远程 SSH、手机遥控、MCP…", "Search what you want to do: connect model, remote SSH, MCP, dark mode…")}
          value={ui.query()} onChange={query => ui.setFilter({ query }, false)} inputRef={ref => { input = ref; }}
          prefix={<SearchSymbol size={20} />}
          suffix={<View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <If when={!!ui.query()}>
              <Button label="×" accessibilityLabel={t("清空搜索", "Clear search")} size="sm" variant="quiet"
                onPress={() => { ui.setFilter({ query: "" }); input?.focus(); }} />
            </If>
            <If when={!mobile()}><KeyHint label="⌘ K" roomy /></If>
          </View>}
          style={{ ...corner(16), minHeight: mobile() ? 50 : 56, maxWidth: 820, paddingHorizontal: mobile() ? 14 : 17, gap: 12,
            borderColor: token("color.border.strong"), boxShadow: token("shadow.base"), flexGrow: wideHero() ? 1 : 0 }}
          inputStyle={{ fontSize: 15 }} />
        <Coverage ui={ui} />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 16 }}>
        <TextLabel tone="muted" size={12}>{t("热门直达：", "Try searching:")}</TextLabel>
        <Each of={ui.lines(hero, "quickQueries")}>
          {label => (
            <QuickChip label={label()} active={normal(ui.query()) === normal(label())}
              onPress={() => ui.setFilter({ query: normal(ui.query()) === normal(label()) ? "" : label() })} />
          )}
        </Each>
      </View>
    </View>
  );
}

function Onboarding(props: { ui: Playbook }) {
  const ui = props.ui, t = ui.translate;
  const data = ui.catalog.playbook;
  const steps = data.gettingStarted;
  const width = () => windowSize().width;
  const cards = () => mobile() ? 1 : width() <= 1070 ? 2 : width() <= 1360 ? 3 : Math.min(steps.length, 5);
  const zhCount = ["零", "一", "两", "三", "四", "五", "六"][steps.length] ?? ui.count(steps.length);
  const enCount = ["zero", "one", "two", "three", "four", "five", "six"][steps.length] ?? ui.count(steps.length);
  const panel = () => ({ borderColor: token("color.accent.border"), backgroundColor: token("color.accent.surfaceSubtle") });
  return (
    <View style={{ gap: 40, paddingTop: 8, paddingBottom: 44 }}>
      <If when={steps.length > 0}>
        <View style={{ borderTopWidth: 1, borderColor: token("color.border.subtle"), paddingTop: 32, gap: 20 }}>
          <Heading eyebrow={t(`新手起步 · ${ui.count(steps.length)} 步跑通`, `Getting Started · ${ui.count(steps.length)} Steps`)}
            title={t(`第一次打开 OpenBitFun？从这${zhCount}步开始最省心`, `New to OpenBitFun? Start with these ${enCount} steps`)} />
          <Grid columns={cards()}>
            <Each of={steps} key={step => step.id}>
              {step => (
                <Link href={guideUrl({ id: step().capabilityId })} onOpen={openGuide}
                  style={{ ...corner(16), padding: 20 }} hoverStyle={panel()}>
                  <TextLabel tone="accent" size={11} weight="700" style={{ alignSelf: "flex-start", paddingHorizontal: 8,
                    paddingVertical: 3, borderRadius: 20, backgroundColor: token("color.accent.surface") }}>
                    {t(`第 ${ui.count(step().step)} 步`, `Step ${ui.count(step().step)}`)}
                  </TextLabel>
                  <TextLabel size={16} weight="700" heading={3} lineHeight={21.6}
                    style={{ marginTop: 14, marginBottom: 8 }}>{ui.local(step(), "title")}</TextLabel>
                  <TextLabel tone="secondary" size={13} lineHeight={21.45} style={{ flexGrow: 1, marginBottom: 18 }}>
                    {ui.local(step(), "description")}
                  </TextLabel>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <TextLabel tone="accent" size={12} weight="700">
                      {ui.local(step(), "actionLabel") || t("查看步骤", "Open guide")}
                    </TextLabel>
                    <Icon name="arrow-right" tone="accent" size={12} />
                  </View>
                </Link>
              )}
            </Each>
          </Grid>
        </View>
      </If>
      <If when={data.scenarios.length > 0}>
        <View style={{ borderTopWidth: 1, borderColor: token("color.border.subtle"), paddingTop: 32, gap: 20 }}>
          <Heading eyebrow={t("按场景找功能", "Real-World Workflows")}
            title={t("看看大家平时怎么用它解决实际问题", "Common ways people use OpenBitFun every day")} />
          <Grid columns={mobile() ? 1 : condensed() ? 2 : 3}>
            <Each of={data.scenarios} key={scenario => scenario.id}>
              {scenario => (
                <View style={{ ...corner(15), padding: 20, gap: 9 }}>
                  <TextLabel size={16} weight="700" heading={3}>{ui.local(scenario(), "title")}</TextLabel>
                  <TextLabel tone="secondary" size={13} lineHeight={21}>{ui.local(scenario(), "description")}</TextLabel>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7, marginTop: 2 }}>
                    <Each of={scenario().capabilityIds.flatMap(id => ui.byId.get(id) ?? [])} key={entry => entry.id}>
                      {entry => (
                        <Link href={guideUrl(entry())} onOpen={openGuide} hoverStyle={panel()}
                          style={{ ...corner(100), flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 3 }}>
                          <TextLabel tone="secondary" size={11}>{ui.local(entry(), "title")}</TextLabel>
                          <Icon name="arrow-up-right" tone="accent" size={10} />
                        </Link>
                      )}
                    </Each>
                  </View>
                </View>
              )}
            </Each>
          </Grid>
        </View>
      </If>
    </View>
  );
}

function EntryCard(props: { ui: Playbook; entry: Entry }) {
  const ui = props.ui, t = ui.translate;
  const match = () => ui.matchItems(props.entry, ui.query())[0];
  return (
    <Link href={guideUrl(props.entry, match()?.id)} onOpen={openGuide}
      style={{ ...corner(14), paddingHorizontal: 17, paddingVertical: 15, minWidth: 0, gap: 8 }}
      hoverStyle={{ borderColor: token("color.accent.border"), backgroundColor: token("color.accent.surfaceSubtle") }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        <KindMark kind={props.entry.kind} label={ui.kindLabel(props.entry.kind)} />
        <TextLabel tone="muted" size={11} style={{ flexGrow: 1 }}>{ui.local(ui.groupOf(props.entry), "title")}</TextLabel>
        <If when={props.entry.shortcut}>{shortcut => <KeyHint label={shortcut()} />}</If>
      </View>
      <TextLabel size={16} weight="700">{ui.local(props.entry, "title")}</TextLabel>
      <TextLabel tone="secondary" size={13} lineHeight={21}>{ui.local(props.entry, "summary")}</TextLabel>
      <If when={match()} else={
        <Each of={ui.lines(props.entry, "highlights").slice(0, 2)}>
          {line => <TextLabel tone="muted" size={12} lineHeight={19}>• {line()}</TextLabel>}
        </Each>
      }>
        {item => (
          <View style={{ backgroundColor: token("color.accent.surface"), padding: 7, borderRadius: 7, gap: 1 }}>
            <TextLabel tone="accent" size={10} weight="700">{t("命中细项", "Matched")}</TextLabel>
            <TextLabel tone="secondary" size={12}>{ui.local(item(), "title")}</TextLabel>
          </View>
        )}
      </If>
    </Link>
  );
}

function Entries(props: { ui: Playbook; entries: Entry[] }) {
  return (
    <Grid columns={mobile() ? 1 : condensed() ? 2 : 3}>
      <Each of={props.entries} key={entry => entry.id}>
        {entry => <EntryCard entry={entry()} ui={props.ui} />}
      </Each>
    </Grid>
  );
}

function Results(props: { ui: Playbook }) {
  const ui = props.ui, t = ui.translate;
  const results = ui.visible;
  return (
    <If when={results().length > 0} else={
      <View style={{ ...corner(14), alignItems: "center", padding: 28, gap: 9 }}>
        <SearchSymbol size={38} />
        <TextLabel heading={3} size={17} weight="700">{t("没有找到匹配的功能或设置", "No matching feature or setting found")}</TextLabel>
        <TextLabel tone="secondary" size={13} style={{ textAlign: "center" }}>
          {t("试试搜日常说法，比如“远程工作区”“配置模型”“终端”“深色模式”或“MCP”。",
            "Try everyday words such as “remote SSH”, “models”, “terminal”, “dark mode”, or “MCP”.")}
        </TextLabel>
        <Button label={t("清空筛选条件", "Clear search & filters")} style={{ alignSelf: "center" }}
          onPress={() => ui.setFilter({ query: "", kind: "all" })} />
      </View>
    }>
      <If when={!!normal(ui.query())} else={
        <View style={{ gap: 29 }}>
          <Each of={ui.groups()} key={group => group.id}>
            {group => {
              const entries = () => ui.groupEntries(group().id, results());
              return (
                <If when={entries().length > 0}>
                  <View style={{ gap: 14, borderTopWidth: 1, borderColor: token("color.border.subtle"), paddingTop: 19 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 9 }}>
                      <KindMark kind={group().kind} label={ui.kindLabel(group().kind)} />
                      <TextLabel tone="muted" size={11}>
                        {t(`${ui.count(entries().length)} 篇指南`, `${ui.count(entries().length)} guides`)}
                      </TextLabel>
                    </View>
                    <TextLabel heading={3} size={20} weight="700">{ui.local(group(), "title")}</TextLabel>
                    <If when={ui.local(group(), "description")}>
                      {description => <TextLabel tone="secondary" size={13}>{description()}</TextLabel>}
                    </If>
                    <Entries ui={ui} entries={entries()} />
                  </View>
                </If>
              );
            }}
          </Each>
        </View>
      }>
        <Entries ui={ui} entries={results()} />
      </If>
    </If>
  );
}

export function Directory(props: { ui: Playbook }) {
  const ui = props.ui, t = ui.translate, counts = ui.catalog.counts;
  const filters = () => [
    { value: "all" as const, label: t("全部目录", "All guides"), badge: counts.userFacing },
    { value: "feature" as const, label: t("功能指南", "Features"), badge: counts.features },
    { value: "setting" as const, label: t("设置参考", "Settings"), badge: counts.settings },
  ];
  const groupFilters = () => [
    { value: "all", label: t("全部分组", "All groups") },
    ...ui.groups().map(group => ({ value: group.id, label: ui.local(group, "title"), badge: ui.groupEntries(group.id).length })),
  ];
  return (
    <View>
      <Hero ui={ui} />
      <If when={!ui.filtered()}><Onboarding ui={ui} /></If>
      <View style={{ gap: 18, paddingBottom: 16 }} testID="directory-results">
        <View style={{ flexDirection: mobile() ? "column" : "row", justifyContent: "space-between",
          alignItems: mobile() ? "flex-start" : "flex-end", gap: 10 }}>
          <Heading eyebrow={t("功能与设置目录", "Complete Directory")}
            title={t("按任务领域浏览全部功能与设置", "Browse features & settings by what you want to get done")} />
          <View accessibilityLiveRegion="polite" style={{ flexShrink: 0 }} testID="result-count">
            <TextLabel tone="muted" size={13}>{normal(ui.query())
              ? t(`找到 ${ui.count(ui.visible().length)} 篇相关指南`, `${ui.count(ui.visible().length)} matching guides`)
              : t(`共收录 ${ui.count(ui.visible().length)} 篇指南`, `Showing ${ui.count(ui.visible().length)} guides`)}</TextLabel>
          </View>
        </View>
        <TabGroup<Filter> items={filters()} label={t("目录类型", "Guide type")} value={ui.filter()} onChange={kind => ui.setFilter({ kind })} />
        <Scroll horizontal scrollbar={true} style={{ alignSelf: "stretch", flexShrink: 0, height: 43 }}
          contentStyle={{ alignItems: "flex-start", paddingVertical: 2 }}>
          <TabGroup<string> items={groupFilters()} label={t("功能领域分组", "Functional directory groups")} variant="pill"
            value={ui.activeGroup()} onChange={group => ui.setFilter({ group })} style={{ flexWrap: "nowrap" }} />
        </Scroll>
        <Results ui={ui} />
      </View>
    </View>
  );
}
