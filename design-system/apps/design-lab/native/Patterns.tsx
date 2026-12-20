import type { GlyphArtwork } from "@openbitfun/nsh-ui";
import { computed, Scroll, signal, View, windowSize, type JSX } from "nsh";
import { Button, ChangeCount, Field, Glyph, IconButton, KeyHint, MenuSurface, Select, StatusPill, TabGroup, TextLabel, token, type MenuEntry } from "@openbitfun/nsh-ui";
import type { LabTranslate } from "../src/nativeLabContract";
import { icons, LabText, size, space } from "./chrome";
import { checkGlyph, compact, LabSwitch, replayGlyph, rule } from "./SpecimenTools";
import { FormDisclosure, FormGroup, FormRow, PatternCard, PatternHeading, ProviderConfiguration } from "./PatternConfiguration";

const patternTypes = ["settings", "navigation", "search", "device", "provider", "toolbar", "menu"] as const;
type Pattern = typeof patternTypes[number];
const plus = ["M12 5v14M5 12h14"];
const folder = ["M3 6h6l2 2h10v11H3z"];
const pin = ["m15 3 6 6-3 1-2 5-2 2-3-3-6 6-1-1 6-6-3-3 2-2 5-2z"];
const circle = ["M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16z"];
const more = ["M4 12h.01m8 0h.01m8 0h.01"];
const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, gap: space(2) });
const wrap = () => ({ ...row(), flexWrap: "wrap" as const });
const closePaths = icons.close;

export function Patterns(props: { t: LabTranslate }) {
  const t = props.t;
  const pattern = signal<Pattern>("settings");
  const visited = signal<readonly Pattern[]>(["settings"]);
  function select(value: Pattern) {
    if (!visited().includes(value)) visited.update(opened => [...opened, value]);
    pattern.set(value);
  }
  const specimens = {
    settings: () => <SettingsPattern t={t} />,
    navigation: () => <NavigationPattern t={t} />,
    search: () => <SearchPattern t={t} />,
    device: () => <DevicePattern t={t} />,
    provider: () => <ProviderConfiguration t={t} />,
    toolbar: () => <><IndicatorPattern t={t} /><SceneToolbar t={t} /></>,
    menu: () => <NestedMenu t={t} />,
  } as const;
  return <View style={{ gap: space(5) }}>
    <LabText role="heading.page" heading={1}>{t("patterns.title")}</LabText>
    <Scroll horizontal scrollbar={false} style={{ minWidth: 0, height: size("control.tabGroup.itemHeight") + space(2), flexShrink: 0 }}
      contentStyle={{ alignItems: "center", paddingHorizontal: space(1) }}>
      <TabGroup label={t("patterns.title")} variant="surface" value={pattern()} onChange={select}
        items={patternTypes.map(value => ({ value, label: t(`patterns.${value}.title`) }))} />
    </Scroll>
    <Each of={visited()}>{id => <View role="tabpanel" accessibilityLabel={t(`patterns.${id()}.title`)} accessibilityElementsHidden={id() !== pattern()}
      style={{ display: id() === pattern() ? "flex" : "none", gap: space(5), minWidth: 0 }}>
      <PatternHeading title={t(`patterns.${id()}.title`)} description={t(`patterns.${id()}.description`)} level={2} />
      {specimens[id()]()}
    </View>}</Each>
  </View>;
}

function SettingsPattern(props: { t: LabTranslate }) {
  const t = props.t;
  const appearance = signal("system");
  const font = signal("medium");
  const locale = signal("zh-CN");
  const glow = signal(true);
  const sample = signal("English / 简体中文 / 繁體中文");
  const headers = signal("X-OpenBitFun-Workspace-Display-Name-With-A-Long-Value");
  return <>
    <PatternCard>
      <PatternHeading title={t("components.preview.appearance")} description={t("components.preview.appearanceDescription")} />
      <PatternHeading title={t("components.preview.appearance")} description={t("patterns.settings.description")} level={4} />
      <FormGroup name={t("components.preview.appearance")}>
        <FormRow first label={t("patterns.settings.language")} hint={t("patterns.settings.languageDescription")}>
          <Select label={t("patterns.settings.language")} value={locale()} onChange={locale.set}
            items={[{ value: "zh-CN", title: "简体中文" }, { value: "en-US", title: "English" }, { value: "zh-TW", title: "繁體中文" }]} />
        </FormRow>
        <FormRow label={t("patterns.settings.theme")} hint={t("patterns.settings.themeDescription")}>
          <TabGroup label={t("patterns.settings.theme")} value={appearance()} onChange={appearance.set}
            items={[{ value: "system", label: t("patterns.settings.system") }, { value: "light", label: t("settings.light") }, { value: "dark", label: t("settings.dark") }]} />
        </FormRow>
        <FormRow label={t("patterns.settings.pointer")} hint={t("patterns.settings.pointerDescription")}>
          <LabSwitch label={t("patterns.settings.pointer")} value={glow()} onChange={glow.set} />
        </FormRow>
      </FormGroup>
      <PatternHeading title={t("patterns.settings.fontSize")} level={4} />
      <FormGroup><FormRow first label={t("patterns.settings.fontSize")} hint={t("patterns.settings.fontSizeDescription")}>
        <TabGroup label={t("patterns.settings.fontSize")} value={font()} onChange={font.set} items={[
          { value: "small", label: t("settings.compact") }, { value: "medium", label: t("settings.comfortable") }, { value: "large", label: t("settings.touch") },
        ]} />
      </FormRow></FormGroup>
    </PatternCard>
    <FormDisclosure label={t("design.type")}>
      <PatternCard subtle>
        <PatternHeading title={t("patterns.settings.title")} description={t("patterns.settings.description")} />
        <FormGroup>
          <FormRow first label={t("patterns.settings.language")} hint={t("patterns.settings.languageDescription")}><Field label={t("patterns.settings.language")} value={sample()} onChange={sample.set} /></FormRow>
          <FormRow vertical label={t("patterns.provider.headers")} hint={t("components.preview.fieldDescription")}><Field label={t("patterns.provider.headers")} value={headers()} onChange={headers.set} /></FormRow>
        </FormGroup>
      </PatternCard>
    </FormDisclosure>
  </>;
}

function NavigationPattern(props: { t: LabTranslate }) {
  const t = props.t;
  const search = signal("");
  function item(label: string, paths: GlyphArtwork, selected = false) {
    return <Button variant="quiet" size="sm" label={label} selected={selected} onPress={() => {}}
      style={{ width: "100%", justifyContent: "flex-start", alignSelf: "stretch" }}><Glyph paths={paths} size={14} /><LabText role="label.sm">{label}</LabText></Button>;
  }
  return <View style={[rule(), { flexDirection: compact() ? "column" : "row", minHeight: 345, gap: space(6),
    padding: space(4), backgroundColor: token("color.surface.subtle"), borderRadius: size("radius.lg") }]}>
    <View role="navigation" accessibilityLabel={t("patterns.navigation.title")} style={{ width: compact() ? undefined : 248,
      padding: space(3), gap: space(3), backgroundColor: token("color.surface.panel"), borderRadius: size("radius.md") }}>
      <Field label={t("patterns.navigation.search")} value={search()} onChange={search.set} placeholder={t("patterns.navigation.search")}
        prefix={<Glyph paths={icons.search} size={16} tone="secondary" />} />
      <View style={{ flex: 1, minHeight: 0, gap: space(1) }}>
        <LabText role="label.sm" tone="muted">{t("patterns.navigation.workspace")}</LabText>
        {item("Open-OpenBitFun", folder, true)}{item("OpenBitFun UI", icons.spark)}
        <FormDisclosure label={t("patterns.navigation.tools")} initial>
          {item(t("patterns.actions.openBrowser"), icons.window)}{item(t("patterns.actions.openTerminal"), icons.terminal)}
        </FormDisclosure>
        <LabText role="label.sm" tone="muted">{t("patterns.navigation.projects")}</LabText>
        {item("design-system", icons.file)}{item("fmy/ui-sys", icons.braces)}
      </View>
      <View style={[row(), { justifyContent: "space-between" }]}><StatusPill tone="success" label={t("patterns.device.online")} />
        <IconButton label={t("patterns.device.refresh")} paths={replayGlyph} size={30} onPress={() => {}} /></View>
    </View>
    <View style={{ justifyContent: "center", gap: space(4), minWidth: 0, flex: compact() ? undefined : 1 }}>
      <LabText role="display.sm" heading={3}>{t("patterns.navigation.workspace")}</LabText>
      <LabText role="body.sm" tone="secondary">{t("patterns.navigation.description")}</LabText>
      <LabText role="body.sm" tone="secondary">{t("patterns.navigation.status")}</LabText>
    </View>
  </View>;
}

const quickActions = [
  { title: "patterns.actions.newProject", description: "patterns.actions.newProjectDescription", paths: plus },
  { title: "patterns.actions.openFiles", description: "patterns.actions.openFilesDescription", paths: icons.file },
  { title: "patterns.actions.openBrowser", description: "patterns.actions.openBrowserDescription", paths: icons.window },
  { title: "patterns.actions.openTerminal", description: "patterns.actions.openTerminalDescription", paths: icons.terminal },
] as const;

function SearchPattern(props: { t: LabTranslate }) {
  const t = props.t;
  const query = signal("");
  const scope = signal("all");
  const expanded = signal("");
  const visible = computed(() => quickActions.filter(item => `${t(item.title)} ${t(item.description)}`.toLowerCase().includes(query().trim().toLowerCase())));
  return <>
    <PatternCard>
      <View style={wrap()}>
        <Field label={t("patterns.search.searchPlaceholder")} placeholder={t("patterns.search.searchPlaceholder")} value={query()} onChange={query.set}
          style={{ minWidth: compact() ? "100%" : 250, flex: 1 }} prefix={<Glyph paths={icons.search} size={16} tone="muted" />}
          suffix={<View style={row()}><If when={query()}><IconButton size={28} label={t("components.preview.close")} paths={closePaths} onPress={() => query.set("")} /></If><KeyHint label="Ctrl K" /></View>} />
        <TabGroup size="sm" label={t("patterns.search.title")} value={scope()} onChange={scope.set} variant="surface" items={[
          { value: "all", label: t("patterns.search.all") }, { value: "files", label: t("patterns.search.files") }, { value: "commands", label: t("patterns.search.commands") },
        ]} />
      </View>
      <Scroll style={{ maxHeight: 420, minWidth: 0 }} contentStyle={{ gap: space(4) }}>
        <If when={scope() !== "files"}>
          <View style={{ display: "grid", gridTemplateColumns: compact() ? "minmax(0,1fr)" : "repeat(2,minmax(0,1fr))", gap: space(3) }}>
            <Each of={visible()} key={item => item.title}>{item => <Button label={t(item().title)} variant="soft" onPress={() => {}}
              style={{ width: "100%", minHeight: 62, alignSelf: "stretch", justifyContent: "flex-start", padding: space(3), gap: space(3) }}>
              <Glyph paths={item().paths} size={16} /><View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
                <LabText role="label.md">{t(item().title)}</LabText><LabText role="body.xs" tone="secondary">{t(item().description)}</LabText>
              </View>
            </Button>}</Each>
          </View>
        </If>
        <If when={scope() !== "commands"}>
          <View style={{ gap: space(2) }}>
            <LabText role="label.md" strong>{t("patterns.search.recent")}</LabText>
            <ActivityRow t={t} path="design-system/README.md" label="README.md" onAction={() => {}} />
            <ActivityRow t={t} path="design-system/packages/nsh-ui/package.json" label="package.json" onAction={() => {}} />
          </View>
        </If>
      </Scroll>
    </PatternCard>
    <PatternCard subtle>
      <PatternHeading title="ActivityItem" />
      <Each of={["README.md", "src/features/workspace/remote/connection-profile-with-a-long-name.ts", "design-system/packages/nsh-ui/src/content.tsx"]}>
        {(path, index) => <ActivityRow t={t} label={t("components.preview.activityAction")} path={path()} edits={index() === 1 ? "+1234 −247" : "+6"}
          expanded={expanded() === path()} disabled={index() === 2} onAction={() => expanded.update(old => old === path() ? "" : path())} />}
      </Each>
    </PatternCard>
  </>;
}

function ActivityRow(props: { t: LabTranslate; path: string; label: string; edits?: string; expanded?: boolean; disabled?: boolean; onAction: () => void }) {
  return <View style={{ gap: space(2), borderRadius: size("radius.md"), backgroundColor: token("color.surface.panel"), padding: space(2) }}>
    <View style={row()}>
      <Button variant="quiet" label={props.label + " " + props.path} disabled={props.disabled} onPress={props.onAction}
        style={{ flex: 1, minWidth: 0, justifyContent: "flex-start" }}>
        <Glyph paths={icons.file} size={14} /><LabText role="label.sm">{props.label}</LabText>
        <LabText role="code.sm" tone="secondary" lines={1}>{props.path}</LabText>
      </Button>
      <If when={props.edits}>{edits => <LabText role="code.sm">{edits()}</LabText>}</If>
      <IconButton size={30} label={props.t(props.edits ? "components.preview.activityOpen" : "patterns.actions.openFiles")}
        paths={props.edits ? icons.chevronDown : icons.external} expanded={props.edits ? props.expanded : undefined} disabled={props.disabled} onPress={props.onAction} />
    </View>
    <If when={props.expanded}><LabText role="code.sm">{props.path}</LabText></If>
  </View>;
}

function DevicePattern(props: { t: LabTranslate }) {
  const t = props.t;
  return <View style={{ maxWidth: 450 }}>
    <PatternCard subtle>
      <View style={[row(), { justifyContent: "space-between" }]}>
        <View style={row()}><Glyph paths={icons.window} size={24} /><PatternHeading title="MacBook Pro" description="macOS · 127.0.0.1" /></View>
        <IconButton label={t("patterns.device.refresh")} paths={replayGlyph} onPress={() => {}} />
      </View>
      <StatusPill label={t("patterns.device.online")} tone="success" leading={<Glyph paths={circle} size={12} tone="success" />} />
      <Button label={t("patterns.device.connect")} size="sm" variant="primary" onPress={() => {}} />
    </PatternCard>
  </View>;
}

function IndicatorPattern(props: { t: LabTranslate }) {
  const enabled = signal(false);
  return <Scroll horizontal scrollbar={false} style={{ height: 48, flexShrink: 0 }} contentStyle={{ alignItems: "center", gap: space(3) }}>
    <Each of={[0, 18, 1234]}>{value => <StatusPill label={String(value())} />}</Each>
    <KeyHint label="Ctrl K" /><KeyHint label="⌘ K" />
    <StatusPill label="Ask" leading={<Glyph paths={circle} size={12} />} /><StatusPill tone="success" label={props.t("patterns.device.online")} />
    <LabSwitch label={props.t("patterns.settings.pointer")} value={enabled()} onChange={enabled.set} />
    <Button label="Hello" onPress={() => {}} variant="soft" size="sm"><Glyph paths={icons.chat} size={14} /><LabText role="label.sm">Hello</LabText></Button>
  </Scroll>;
}

function SceneToolbar(props: { t: LabTranslate }) {
  const t = props.t;
  const tabs = signal(["README.md", "models.ts", "design-system/packages/nsh-ui/src/navigation.tsx"]);
  const active = signal("README.md");
  const search = signal(false);
  const details = signal(false);
  const query = signal("");
  let next = 1;
  function close(name: string) {
    const remaining = tabs().filter(item => item !== name);
    tabs.set(remaining);
    if (name === active()) active.set(remaining[0] ?? "");
  }
  function add() {
    const name = `file-${next++}.ts`;
    tabs.update(items => [...items, name]);
    active.set(name);
  }
  return <PatternCard>
    <View style={[row(), { flexWrap: windowSize().width <= 750 ? "wrap" : "nowrap", justifyContent: "space-between", minWidth: 0 }]}>
      <Scroll horizontal scrollbar={false} style={{ flex: 1, height: 42, minWidth: compact() ? "100%" : 150 }} contentStyle={{ alignItems: "center" }}>
        <TabGroup label={t("patterns.toolbar.tabs")} variant="surface" size="sm" value={active()} onChange={active.set} wrap={false}
          items={tabs().map(name => ({ value: name, label: name,
            endAction: <IconButton label={t("components.preview.close") + ": " + name} size={28} paths={closePaths} onPress={() => close(name)} />,
          }))} />
      </Scroll>
      <View style={wrap()}>
        <ChangeCount additions={12} deletions={3} />
        <IconButton label={t("components.preview.add")} paths={plus} size={32} onPress={add} />
        <IconButton label={t("patterns.toolbar.search")} paths={icons.search} size={32} expanded={search()} onPress={() => search.update(value => !value)} />
        <IconButton label={t("patterns.toolbar.details")} paths={icons.settings} size={32} expanded={details()} onPress={() => details.update(value => !value)} />
      </View>
    </View>
    <View style={{ gap: space(3), minHeight: 100, padding: space(3), backgroundColor: token("color.surface.panel"), borderRadius: size("radius.md") }}>
      <If when={search()}><Field label={t("patterns.toolbar.search")} placeholder={t("patterns.toolbar.search")} value={query()} onChange={query.set} /></If>
      <If when={active()} else={<LabText role="body.sm" tone="secondary">{t("patterns.toolbar.empty")}</LabText>}>
        {name => <View role="tabpanel" accessibilityLabel={name()}><PatternHeading title={name()} description={t("patterns.toolbar.panel")} /></View>}
      </If>
      <If when={details()}><StatusPill label={t("patterns.toolbar.detailsVisible")} tone="info" /></If>
    </View>
  </PatternCard>;
}

export function NestedMenu(props: { t: LabTranslate }) {
  const t = props.t;
  const open = signal(false);
  const pinned = signal(false);
  const scrolling = signal(false);
  const lastAction = signal("");
  const select = (action: string) => () => lastAction.set(action);
  const items = (): MenuEntry[] => [
    { id: "open", label: t("patterns.actions.openFiles"), icon: icons.file, shortcut: "Ctrl O", onSelect: select(t("patterns.actions.openFiles")) },
    { id: "tools", label: t("patterns.navigation.tools"), icon: icons.layers, items: [
      { id: "browser", label: t("patterns.actions.openBrowser"), icon: icons.window, onSelect: select(t("patterns.actions.openBrowser")) },
      { id: "terminal", label: t("patterns.actions.openTerminal"), icon: icons.terminal, items: [
        { id: "local", label: t("patterns.menu.local"), onSelect: select(t("patterns.menu.local")) },
        { id: "remote", label: t("patterns.menu.remote"), disabled: true, onSelect: () => {} },
      ] },
    ] },
    { id: "divider", separator: true },
    { id: "pin", label: t("patterns.menu.pin"), checked: pinned(), icon: pinned() ? checkGlyph : pin,
      onSelect: () => { pinned.update(value => !value); lastAction.set(t("patterns.menu.pin")); } },
    ...(scrolling() ? Array.from({ length: 18 }, (_, index) => ({ id: `file-${index}`,
      label: `${t("patterns.actions.openFiles")} — workspace-${index + 1}`, icon: icons.file, onSelect: select(`workspace-${index + 1}`) })) : []),
  ];
  return <MenuSurface label={t("patterns.menu.title")} items={items()} context trigger={<PatternCard subtle>
    <PatternHeading title={t("patterns.menu.title")} description={t("patterns.menu.hint")} />
    <View style={{ alignSelf: "flex-start" }}>
      <MenuSurface label={t("patterns.menu.title")} items={items()} open={open()} onOpenChange={open.set}
        trigger={<Button label={t("patterns.menu.open")} onPress={() => {}} expanded={open()}>
          <Glyph paths={more} size={16} /><LabText role="label.md">{t("patterns.menu.open")}</LabText>
        </Button>} />
    </View>
    <FormRow first label={t("detail.option.scrolling")}><LabSwitch label={t("detail.option.scrolling")} value={scrolling()} onChange={scrolling.set} /></FormRow>
    <View accessibilityLiveRegion="polite"><LabText role="body.sm" tone="secondary">{lastAction()
      ? t("patterns.menu.lastAction", { action: lastAction() }) : t("patterns.menu.keyboard")}</LabText></View>
  </PatternCard>} />;
}
