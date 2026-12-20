import { cleanup, computed, effect, host, keymap, signal, View, Image, windowSize, type InputRef, type ScrollRef, type ViewRef } from "nsh";
import { Button, cardFrameStyle, Field, Icon, KeyHint as LibraryKeyHint, Link, Modal, NavigationPanel, ScrollArea, StatusPill, TabGroup, TextLabel, token } from "@openbitfun/nsh-ui";
import brandLogo from "./.nsh/playbook-logo.png";
import { guideUrl, normal, openGuide, type Boot, type Kind, type Playbook, type Scheme } from "./model";

const projectUrl = "https://github.com/openBitFun/OpenBitFun";
const homepageUrl = "https://openbitfun.com";
const widths = { mobile: 640, compactHeader: 820, drawer: 980, condensed: 1180, splitHero: 1360 };

export const mobile = () => windowSize().width <= widths.mobile;
export const drawer = () => windowSize().width <= widths.drawer;
export const condensed = () => windowSize().width <= widths.condensed;
export const wideHero = () => windowSize().width > widths.splitHero;
export const frameWidth = () => Math.max(0, Math.min(drawer() ? 1140 : 1480, windowSize().width - (mobile() ? 28 : drawer() ? 32 : 48)));
export const corner = (radius = 12) => cardFrameStyle({ radius, surface: "panel", border: "default" });

export function KindMark(props: { kind: Kind; label: string }) {
  const feature = () => props.kind === "feature";
  return <StatusPill label={props.label} tone="accent" shape="rounded"
    style={{ backgroundColor: token(feature() ? "color.accent.surface" : "color.accent.secondarySurface") }}
    labelStyle={{ color: token(feature() ? "color.accent.default" : "color.accent.secondary") }} />;
}

export function KeyHint(props: { label: string; roomy?: boolean; outline?: boolean }) {
  return <LibraryKeyHint label={props.label} style={{ alignSelf: props.outline ? "flex-start" : "center",
    paddingHorizontal: props.roomy || props.outline ? 7 : 5, paddingVertical: props.roomy ? 4 : 2,
    ...(props.outline ? { minHeight: 23, borderWidth: 1, borderColor: token("color.border.default"),
      backgroundColor: token("color.surface.panel") } : {}) }} />;
}

export function SearchSymbol(props: { size: number }) {
  return <View accessibilityElementsHidden>
    <TextLabel size={props.size} tone="accent">⌕</TextLabel>
  </View>;
}

function Header(props: { ui: Playbook }) {
  const ui = props.ui, t = ui.translate;
  const compactActions = () => windowSize().width <= widths.compactHeader;
  const themes = () => [
    { value: "system" as const, label: t("跟随系统", "System"), glyph: "◐" },
    { value: "light" as const, label: t("浅色", "Light"), glyph: "☀" },
    { value: "dark" as const, label: t("深色", "Dark"), glyph: "☾" },
  ];
  return (
    <View style={{ flexShrink: 0, backgroundColor: `color-mix(in srgb, ${token("color.surface.canvas")} 88%, transparent)`, borderBottomWidth: 1,
      borderColor: token("color.border.subtle"), alignItems: "center" }}>
      <View style={{
        width: frameWidth(), height: mobile() ? 60 : 68, flexDirection: "row", alignItems: "center",
        justifyContent: "space-between", gap: mobile() ? 6 : 16,
      }}>
        <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, flexShrink: 1, gap: mobile() ? 8 : 12 }}>
          <If when={drawer()}>
            <Button testID="sidebar-toggle" label={t("目录", "Contents")} onPress={() => ui.sidebarOpen.set(true)}
              style={{ paddingHorizontal: mobile() ? 0 : 10, width: mobile() ? 34 : undefined,
                minWidth: 34, height: 34, borderRadius: 100, alignSelf: "center" }}>
              <Icon name="menu" size={14} />
              <If when={!mobile()}><TextLabel size={13} weight="700">{t("目录", "Contents")}</TextLabel></If>
            </Button>
          </If>
          <Link href="/" onOpen={openGuide} style={{ flexDirection: "row", alignItems: "center", minWidth: 0, flexShrink: 1, gap: mobile() ? 8 : 11 }}
            label={t("OpenBitFun 使用指南首页", "OpenBitFun Playbook home")}>
            <Image src={brandLogo} style={{ width: mobile() ? 30 : 34, height: mobile() ? 30 : 34, borderRadius: 9, flexShrink: 0 }} />
            <If when={windowSize().width > 340}>
              <View style={{ minWidth: 0, flexShrink: 1 }}>
                <TextLabel size={mobile() ? 15 : 16} lineHeight={20} weight="700"
                  style={{ numberOfLines: 1, textOverflow: "ellipsis", letterSpacing: -0.25,
                    minWidth: mobile() && windowSize().width >= 390 ? 88 : undefined }}>OpenBitFun</TextLabel>
                <If when={!mobile()}><TextLabel tone="muted" size={11} lineHeight={14}
                  style={{ numberOfLines: 1, textOverflow: "ellipsis" }}>{t("使用指南 · Playbook", "User Playbook")}</TextLabel></If>
              </View>
            </If>
          </Link>
        </View>
        <View role="navigation" accessibilityLabel={t("全局操作", "Global actions")}
          style={{ flexDirection: "row", alignItems: "center", gap: mobile() ? 6 : 12, flexShrink: 0 }}>
          <Button testID="quick-jump-trigger" label={t("快速搜索功能或设置", "Quick search features and settings")}
            style={{ minWidth: compactActions() ? 34 : 151, width: compactActions() ? 34 : undefined, height: 34,
              borderRadius: 100, paddingHorizontal: compactActions() ? 0 : 10, alignSelf: "center" }}
            onPress={() => ui.jumpOpen.set(true)}>
            <SearchSymbol size={compactActions() ? 18 : 14} />
            <If when={!compactActions()}>
              <TextLabel tone="secondary" size={12}>{t("快速跳转…", "Quick jump…")}</TextLabel>
              <KeyHint label="⌘K" />
            </If>
          </Button>
          <TabGroup<Scheme> items={themes()} value={ui.scheme()} onChange={ui.scheme.set}
            label={t("颜色主题", "Color theme")} variant="compact" iconOnly={compactActions()} style={{ alignSelf: "center" }} />
          <If when={!compactActions()}>
            <Link href={homepageUrl} style={{ paddingHorizontal: 8 }}><TextLabel tone="secondary" size={13}>{t("官网", "Website")}</TextLabel></Link>
            <Link href={projectUrl} style={{ paddingHorizontal: 8 }}><TextLabel tone="secondary" size={13}>GitHub</TextLabel></Link>
          </If>
          <Button testID="language-toggle" label={ui.language() === "zh" ? "EN" : "中文"} size="sm"
            accessibilityLabel={t("Switch to English", "切换到中文")} onPress={() => ui.language.set(ui.language() === "zh" ? "en" : "zh")}
            style={{ minHeight: 34, borderRadius: 100, alignSelf: "center", paddingHorizontal: mobile() ? 10 : 12 }} />
        </View>
      </View>
    </View>
  );
}

function Sidebar(props: { ui: Playbook; initialOffset: number; floating?: boolean }) {
  const ui = props.ui, t = ui.translate;
  const text = signal("");
  let offset = props.initialOffset;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const buckets = computed(() => {
    const match = normal(text());
    return ui.catalog.playbook.directoryGroups
      .map(group => ({
        group,
        entries: ui.groupEntries(group.id).filter(entry => !match || normal([
          entry.titleZh, entry.titleEn, group.titleZh, group.titleEn,
          ...entry.items.flatMap(item => [item.titleZh, item.titleEn]),
          ...(Array.isArray(entry.searchTerms) ? entry.searchTerms : []),
        ].join(" ")).includes(match)),
      }))
      .filter(bucket => bucket.entries.length > 0);
  });
  const save = () => void host.call("playbook.sidebar", { offset });
  const goto = (href: string) => { save(); openGuide(href); };
  cleanup(() => clearTimeout(saveTimer));
  function restore(ref: ScrollRef | null) {
    if (ref && offset) queueMicrotask(() => ref.scrollTo({ y: offset, animated: false }));
  }
  return (
    <NavigationPanel label={t("指南目录", "Playbook contents")} scroll={false}
      bodyStyle={{ gap: 13 }}
      style={{ height: "100%", minHeight: 0, flexShrink: 0, padding: 0, backgroundColor: "transparent",
        width: props.floating ? "100%" : condensed() ? 236 : 268, paddingTop: props.floating ? 16 : 32, paddingRight: props.floating ? 0 : 6 }}>
      <If when={props.floating}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <TextLabel size={14} weight="700">{t("指南目录", "Playbook contents")}</TextLabel>
          <Button variant="quiet" size="sm" label="×" accessibilityLabel={t("关闭目录", "Close contents")}
            onPress={() => ui.sidebarOpen.set(false)} />
        </View>
      </If>
      <Field testID="sidebar-search" value={text()} onChange={text.set} label={t("筛选指南目录", "Filter playbook directory")}
        placeholder={t("筛选左侧目录…", "Filter directory…")} prefix={<SearchSymbol size={16} />}
        style={{ minHeight: 42, borderRadius: 12, backgroundColor: token("color.surface.panel") }} inputStyle={{ fontSize: 12 }} />
      <ScrollArea scrollRef={restore} smoothWheel scrollbarVisibility="always" style={{ flex: 1, minHeight: 0 }}
        onScroll={event => {
          offset = event.offset.y;
          clearTimeout(saveTimer);
          saveTimer = setTimeout(save, 100);
        }}
        contentStyle={{ paddingRight: 6, paddingBottom: 24 }}>
        <Link href="/" onOpen={goto} current={!ui.current()} style={{
          minHeight: 39, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, borderRadius: 9,
          backgroundColor: ui.current() ? "transparent" : token("color.accent.surface"),
        }} hoverStyle={{ backgroundColor: token("color.action.neutral.surfaceHover") }}>
          <TextLabel tone="accent" size={15}>⌂</TextLabel>
          <TextLabel tone={!ui.current() ? "accent" : "secondary"} size={13} weight="600">{t("指南首页与总览", "Home & Overview")}</TextLabel>
        </Link>
        <Each of={["feature", "setting"] as const}>
          {kind => {
            const visible = () => buckets().filter(bucket => bucket.group.kind === kind());
            return (
              <If when={visible().length > 0}>
                <View style={{ gap: 14, marginTop: kind() === "feature" ? 17 : 24 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 10,
                    paddingBottom: 8, borderBottomWidth: 1, borderColor: token("color.border.subtle") }}>
                    <TextLabel size={12} weight="700" heading={2}>{ui.kindHeading(kind())}</TextLabel>
                    <TextLabel tone="muted" mono size={10} style={{ paddingHorizontal: 6, paddingVertical: 2,
                      backgroundColor: token("color.surface.workbench"), borderRadius: 50 }}>
                      {ui.count(visible().reduce((sum, bucket) => sum + bucket.entries.length, 0))}
                    </TextLabel>
                  </View>
                  <Each of={visible()} key={bucket => bucket.group.id}>
                    {bucket => (
                      <View style={{ gap: 1 }}>
                        <TextLabel size={11} weight="600" tone="muted" style={{ paddingHorizontal: 10, marginBottom: 5 }}>
                          {ui.local(bucket().group, "title")}
                        </TextLabel>
                        <Each of={bucket().entries} key={entry => entry.id}>
                          {entry => {
                            const active = () => ui.current()?.id === entry().id;
                            return (
                              <Link href={guideUrl(entry())} onOpen={goto} current={active()}
                                linkRef={view => {
                                  if (view && active() && !props.initialOffset) queueMicrotask(async () => {
                                    if (await view.measure()) view.reveal({ vertical: "center", animated: false });
                                  });
                                }} style={{
                                minHeight: 31, justifyContent: "center", paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8,
                                backgroundColor: active() ? token("color.accent.surface") : "transparent",
                              }} hoverStyle={{ backgroundColor: token("color.action.neutral.surfaceHover") }}>
                                <If when={active()}>
                                  <View style={{ position: "absolute", left: 0, top: "50%", marginTop: -8, width: 3, height: 16,
                                    borderRadius: 100, backgroundColor: token("color.accent.default") }} />
                                </If>
                                <TextLabel size={13} lineHeight={18.2} tone={active() ? "accent" : "secondary"} weight={active() ? "600" : "400"}>
                                  {ui.local(entry(), "title")}
                                </TextLabel>
                              </Link>
                            );
                          }}
                        </Each>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            );
          }}
        </Each>
        <If when={!buckets().length}>
          <TextLabel tone="muted" size={13} style={{ marginTop: 16 }}>
            {t("目录中没有匹配项，试试顶部搜索", "No matching entry in sidebar")}
          </TextLabel>
        </If>
      </ScrollArea>
    </NavigationPanel>
  );
}

export function QuickChip(props: { label: string; active?: boolean; onPress: () => void }) {
  return (
    <Button label={props.label} selected={props.active} size="sm" onPress={props.onPress}
      style={{ minHeight: 31, paddingHorizontal: 11, borderRadius: 40, alignSelf: "center",
        borderColor: token(props.active ? "color.accent.border" : "color.border.default"),
        backgroundColor: token(props.active ? "color.accent.surface" : "color.surface.panel") }}>
      <TextLabel size={12} lineHeight={16} tone={props.active ? "accent" : "secondary"}>{props.label}</TextLabel>
    </Button>
  );
}

function QuickJump(props: { ui: Playbook }) {
  const ui = props.ui, t = ui.translate;
  const query = signal("");
  const active = signal(0);
  const composing = signal(false);
  const links = new Map<string, ViewRef>();
  const result = computed(() => ui.jumpResults(query()));
  const change = (text: string) => { query.set(text); active.set(0); };
  function visit(href: string) {
    ui.jumpOpen.set(false);
    openGuide(href);
  }
  const choose = () => {
    const row = result()[active()];
    if (row) visit(guideUrl(row.entry, row.item?.id));
  };
  let input: InputRef | null = null;
  effect(() => {
    if (ui.jumpOpen()) queueMicrotask(() => input?.focus());
  });
  effect(() => {
    if (!ui.jumpOpen()) change("");
  });
  effect(() => {
    const entry = ui.jumpOpen() ? result()[active()] : undefined;
    if (!entry) return;
    queueMicrotask(async () => {
      const link = links.get(entry.entry.id);
      const layout = await link?.measure();
      if (layout && ui.jumpOpen() && result()[active()] === entry) link?.reveal({ vertical: "nearest", animated: false });
    });
  });
  effect(() => {
    const count = result().length;
    if (!ui.jumpOpen() || composing() || !count) return;
    cleanup(keymap.bind({
      down: () => active.update(index => (index + 1) % count),
      up: () => active.update(index => (index + count - 1) % count),
    }, { when: "always", repeat: true }));
  });
  return (
    <Modal open={ui.jumpOpen()} onClose={() => ui.jumpOpen.set(false)} testID="quick-jump-modal"
      label={t("快速搜索功能与设置", "Quick search features and settings")}
      style={{ width: Math.min(680, windowSize().width - 24), maxHeight: Math.min(610, windowSize().height - 30) }}>
      <Field testID="quick-jump-input" prefix={<SearchSymbol size={18} />}
        suffix={<Button label="ESC" size="sm" variant="outline" onPress={() => ui.jumpOpen.set(false)} />}
        label={t("搜功能、设置或你想做的事", "Search features, settings, or tasks")}
        placeholder={t("搜功能、设置或你想做的事…", "Search features, settings, or tasks…")}
        inputRef={ref => { input = ref; }} value={query()} onChange={change} onSubmit={choose} onComposition={composing.set}
        style={{ minHeight: 61, borderRadius: 0, borderWidth: 0, paddingHorizontal: 16, backgroundColor: token("color.surface.raised") }}
        inputStyle={{ fontSize: 16 }} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7, paddingHorizontal: 15,
        paddingVertical: 10, borderTopWidth: 1, borderColor: token("color.border.subtle") }}>
        <TextLabel tone="muted" size={12}>{t("大家常搜：", "Popular:")}</TextLabel>
        <Each of={ui.lines(ui.catalog.playbook.hero, "quickQueries").slice(0, 6)}>
          {label => <QuickChip label={label()} onPress={() => { change(label()); input?.focus(); }} />}
        </Each>
      </View>
      <ScrollArea smoothWheel scrollbarVisibility="always" style={{ flexShrink: 1, minHeight: 0, maxHeight: 475 }}
        contentStyle={{ paddingHorizontal: 10, paddingBottom: 10, gap: 4 }}>
        <If when={!result().length}>
          <TextLabel tone="muted" style={{ textAlign: "center", padding: 26 }}>
            {t("没有找到对应指南，换个日常词试试（如“终端”“SSH”“主题”或“MCP”）。", "No guide matched. Try terms like “terminal”, “SSH”, “theme”, or “MCP”.")}
          </TextLabel>
        </If>
        <Each of={result()} key={row => row.entry.id}>
          {(row, index) => (
            <Link href={guideUrl(row().entry, row().item?.id)} onOpen={visit} current={active() === index()}
              linkRef={view => {
                if (view) links.set(row().entry.id, view);
                else links.delete(row().entry.id);
              }}
              style={{ padding: 10, borderRadius: 9, flexDirection: "row", alignItems: "center", gap: 8,
                backgroundColor: active() === index() ? token("color.accent.surface") : "transparent" }}
              hoverStyle={{ backgroundColor: token("color.accent.surface") }}>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7 }}>
                  <KindMark kind={row().entry.kind} label={ui.kindLabel(row().entry.kind)} />
                  <TextLabel tone="muted" size={11}>{ui.local(ui.groupOf(row().entry), "title")}</TextLabel>
                </View>
                <TextLabel size={15} weight="700">{ui.local(row().entry, "title")}</TextLabel>
                <TextLabel tone="secondary" size={12}>
                  {row().item ? ui.local(row().item, "title") : ui.local(row().entry, "summary")}
                </TextLabel>
              </View>
              <If when={active() === index()}><TextLabel tone="accent">↵</TextLabel></If>
            </Link>
          )}
        </Each>
      </ScrollArea>
    </Modal>
  );
}

function Footer(props: { ui: Playbook }) {
  const t = props.ui.translate;
  return (
    <View style={{ borderTopWidth: 1, borderColor: token("color.border.subtle"), paddingVertical: 24, marginTop: 38,
      flexDirection: mobile() ? "column" : "row", justifyContent: "space-between", gap: 12 }}>
      <View style={{ flexShrink: 1, minWidth: 0, gap: 4 }}>
        <TextLabel weight="800">OpenBitFun Playbook</TextLabel>
        <TextLabel tone="muted" size={13} style={{ maxWidth: 515 }}>
          {t("本手册与 OpenBitFun 桌面端全局搜索（⌘K）及智能体控制能力实时同源更新——既能自己照着做，也能随时交给 AI 代劳。",
            "Built from the same live capability catalog as OpenBitFun Global Search (⌘K) and Agent Control—follow steps yourself or hand them straight to your agent.")}
        </TextLabel>
      </View>
      <View style={{ flexDirection: "row", gap: 14, flexShrink: 0 }}>
        <Link href={homepageUrl}><TextLabel tone="accent" size={13}>{t("下载 OpenBitFun", "Download OpenBitFun")}</TextLabel></Link>
        <Link href={projectUrl}><TextLabel tone="accent" size={13}>GitHub</TextLabel></Link>
      </View>
    </View>
  );
}

export function Frame(props: { ui: Playbook; boot: Boot; children: import("nsh").JSX.Element }) {
  const ui = props.ui;
  keymap.bind("mod+k", () => ui.jumpOpen.update(value => !value), { when: "always" });
  effect(() => {
    if (!ui.jumpOpen() && !ui.sidebarOpen()) return;
    cleanup(keymap.bind("escape", () => {
      if (ui.jumpOpen()) ui.jumpOpen.set(false);
      else ui.sidebarOpen.set(false);
    }, { when: "always" }));
  });
  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: "transparent" }}>
      <Header ui={ui} />
      <View style={{ width: frameWidth(), alignSelf: "center", flex: 1, minHeight: 0, flexDirection: "row",
        gap: drawer() ? 0 : condensed() ? 28 : 40 }}>
        <If when={!drawer()}><Sidebar ui={ui} initialOffset={props.boot.sidebar} /></If>
        <ScrollArea smoothWheel scrollbarVisibility="hidden" style={{ flex: 1, minWidth: 0, minHeight: 0,
          borderLeftWidth: drawer() ? 0 : 1, borderColor: token("color.border.subtle") }}
          contentStyle={{ paddingLeft: drawer() ? 0 : condensed() ? 26 : 36, alignItems: "center" }}>
          <View style={{ width: "100%", maxWidth: 1140, minWidth: 0, paddingBottom: 10 }}>
            {props.children}
            <Footer ui={ui} />
          </View>
        </ScrollArea>
      </View>
      <If when={drawer()}>
        <Modal open={ui.sidebarOpen()} label={ui.translate("指南目录", "Playbook contents")}
          onClose={() => ui.sidebarOpen.set(false)} style={{
            position: "absolute", left: 0, top: 0, height: "100%", width: Math.min(320, windowSize().width - 44),
            borderRadius: 0, backgroundColor: token("color.surface.canvas"), paddingHorizontal: 16,
          }}>
          <Sidebar ui={ui} initialOffset={props.boot.sidebar} floating />
        </Modal>
      </If>
      <QuickJump ui={ui} />
    </View>
  );
}
