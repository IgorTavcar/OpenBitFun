import { cleanup, effect, host, signal, View, windowSize, type JSX, type ViewRef } from "nsh";
import { Button, Icon, Link, ScrollArea, TextLabel, token } from "@openbitfun/nsh-ui";
import { Grid, Heading } from "./Directory";
import { condensed, corner, drawer, KeyHint, KindMark, mobile } from "./Frame";
import { guideUrl, openGuide, type Entry, type Item, type Playbook, type Schema } from "./model";

function CopyPrompt(props: {
  ui: Playbook; text: string; label: string; compact?: boolean; success?: boolean; fullWidth?: boolean; testID?: string;
  style?: import("nsh").StyleProp<import("nsh").ViewStyle>;
}) {
  const copied = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let mounted = true;
  cleanup(() => { mounted = false; clearTimeout(timer); });
  async function copy() {
    try {
      await host.call("playbook.copy", { text: props.text });
      if (!mounted) return;
      copied.set(true);
      clearTimeout(timer);
      timer = setTimeout(() => copied.set(false), 1800);
    } catch { /* The clipboard may be unavailable to this browser. */ }
  }
  const label = () => copied() ? props.ui.translate("已复制 ✓", "Copied ✓") : props.label;
  return (
    <Button testID={props.testID} label={label()} accessibilityLabel={props.compact ? label() : props.text}
      size="sm" fullWidth={props.fullWidth} onPress={copy} style={props.style}>
      <If when={!props.compact}>
        <TextLabel tone="secondary" size={14} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}>{`“${props.text}”`}</TextLabel>
      </If>
      <TextLabel tone={copied() || props.success ? "success" : props.compact ? "default" : "accent"}
        weight="700" size={12} style={{ flexShrink: 0 }}>{label()}</TextLabel>
    </Button>
  );
}

function schemaLabel(ui: Playbook, schema?: Schema) {
  const t = ui.translate;
  if (!schema) return "";
  if (schema.enum) return schema.enum.length <= 6 ? schema.enum.map(String).join(" / ")
    : `${schema.enum.slice(0, 5).map(String).join(" / ")} ${t(`等 ${ui.count(schema.enum.length)} 项`, `+${ui.count(schema.enum.length - 5)} more`)}`;
  if (schema.type === "boolean") return t("开启 / 关闭", "On / Off");
  if (schema.minimum !== undefined || schema.maximum !== undefined) {
    return `${schema.minimum === undefined ? "…" : ui.count(schema.minimum)} – ${schema.maximum === undefined ? "…" : ui.count(schema.maximum)}`;
  }
  if (schema.type === "integer" || schema.type === "number") return t("数值", "Number");
  if (schema.type === "string") return t("文本输入", "Text");
  if (schema.type === "array") return t("列表", "List");
  if (schema.type === "object") return t("结构化配置", "Object");
  return schema.type ?? "";
}

const controlTone = { direct: "success", delegate: "info", open: "warning", unsupported: "danger" } as const;

function controlLabel(ui: Playbook, kind: Item["control"]["kind"]) {
  const t = ui.translate;
  return {
    direct: t("AI 可直接执行", "Direct Agent control"),
    delegate: t("AI 配合工具完成", "Agent tool workflow"),
    open: t("在界面中操作确认", "Confirm in UI"),
    unsupported: t("暂不支持", "Unsupported"),
  }[kind];
}

function Section(props: { id: string; eyebrow: string; title: string; anchor: (id: string, view: ViewRef | null) => void; children: JSX.Element }) {
  return (
    <View ref={view => props.anchor(props.id, view)} testID={`section-${props.id}`}
      style={{ paddingTop: 40, gap: 18, borderTopWidth: 1, borderColor: token("color.border.subtle") }}>
      <Heading eyebrow={props.eyebrow} title={props.title} size={22} />
      {props.children}
    </View>
  );
}

function TextList(props: { lines: string[]; marker: "step" | "highlight" | "tip" | "bullet"; ui: Playbook }) {
  const highlight = () => props.marker === "highlight";
  return (
    <View role="list" style={{
      display: highlight() ? "grid" : undefined,
      gridTemplateColumns: highlight() ? mobile() ? "minmax(0, 1fr)" : "repeat(2, minmax(0, 1fr))" : undefined,
      gap: highlight() ? 12 : 9,
    }}>
      <Each of={props.lines} key={(_, index) => index}>
        {(line, index) => (
          <View style={{
            ...(props.marker === "step" || highlight() ? corner(12) : {}),
            flexDirection: "row", alignItems: "flex-start", gap: props.marker === "step" ? 14 : 10, minWidth: 0,
            paddingVertical: props.marker === "step" ? 16 : highlight() ? 14 : 3,
            paddingHorizontal: props.marker === "step" ? 18 : highlight() ? 16 : 3,
          }}>
            <TextLabel tone={props.marker === "tip" ? "warning" : "accent"} size={13} weight="700" style={
              props.marker === "step" ? { minWidth: 32, textAlign: "center", borderRadius: 12,
                backgroundColor: token("color.accent.surface") } : { minWidth: 16 }
            }>
              {props.marker === "step" ? props.ui.count(index() + 1) : props.marker === "highlight" ? "✦" : props.marker === "tip" ? "💡" : "•"}
            </TextLabel>
            <TextLabel tone="secondary" size={14} style={{ flexShrink: 1, minWidth: 0 }}>{line()}</TextLabel>
          </View>
        )}
      </Each>
    </View>
  );
}

function OperationNotes(props: { ui: Playbook; entry: Entry }) {
  const ui = props.ui, t = ui.translate;
  return (
    <If when={(props.entry.operations?.length ?? 0) > 0}>
      <View style={{ ...corner(12), backgroundColor: token("color.status.success.surface"), padding: 15, gap: 10 }}>
        <TextLabel heading={3} weight="700" tone="success">{t("智能体可直接帮你触发的操作", "Actions your agent can trigger directly")}</TextLabel>
        <Grid columns={mobile() ? 1 : 2} gap={8}>
          <Each of={props.entry.operations ?? []} key={(_, index) => index}>
            {operation => (
              <View style={{ padding: 9, minWidth: 0 }}>
                <TextLabel heading={4} size={13} weight="700">{ui.local(operation(), "title")}</TextLabel>
                <TextLabel tone="secondary" size={12}>{ui.local(operation(), "description")}</TextLabel>
              </View>
            )}
          </Each>
        </Grid>
      </View>
    </If>
  );
}

function Options(props: { ui: Playbook; entry: Entry }) {
  const ui = props.ui, t = ui.translate;
  return (
    <If when={(props.entry.options?.length ?? 0) > 0} else={
      <View style={{ ...corner(12), padding: 16 }}>
        <TextLabel tone="secondary" size={14}>
          {t("这个设置页包含账号登录、连接测试或可视化表单等交互控件，需要在 OpenBitFun 界面中点选确认。你依然可以直接对智能体说一句话，让它先帮你打开到这个页面。",
            "This page uses interactive forms, connection tests, or credential inputs in the OpenBitFun interface. You can still ask your agent to open this exact page for you.")}
        </TextLabel>
      </View>
    }>
      <View style={{ ...corner(12), overflow: "hidden" }}>
        <Each of={props.entry.options ?? []} key={(_, index) => index}>
          {(option, index) => (
            <View style={{ gap: 5, padding: 14, borderTopWidth: index() ? 1 : 0, borderColor: token("color.border.subtle") }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <TextLabel heading={3} size={14} weight="700">{ui.local(option(), "title")}</TextLabel>
                <If when={schemaLabel(ui, option().valueSchema)}>{label => <KeyHint label={label()} />}</If>
              </View>
              <TextLabel tone="secondary" size={13}>{ui.local(option(), "description")}</TextLabel>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

export function Guide(props: { ui: Playbook; entry: Entry }) {
  const ui = props.ui, t = ui.translate;
  const anchors = new Map<string, ViewRef>();
  const entry = () => props.entry;
  const group = () => ui.groupOf(entry());
  const highlights = () => ui.lines(entry(), "highlights");
  const scenes = () => ui.lines(entry(), "scenarios");
  const tips = () => ui.lines(entry(), "tips");
  const examples = () => ui.lines(entry(), "agentExamples");
  const focused = () => ui.route().focus;
  const selectedAnchor = () => ui.route().hash || (focused() ? `item-${focused()}` : "");
  const options = () => entry().kind === "setting" || (entry().options?.length ?? 0) > 0;
  const agentActions = () => !!(entry().operations?.length || entry().agentControl);
  const prompt = () => examples()[0] || t(`帮我打开「${ui.local(entry(), "title")}」`, `Open ${ui.local(entry(), "title")}`);
  const next = () => ui.adjacent(entry().id);
  const titleSize = () => Math.max(28, Math.min(40, windowSize().width * 0.034));
  const groupFilter = () => `/?kind=${encodeURIComponent(entry().kind)}&group=${encodeURIComponent(entry().directoryGroupId)}`;
  const toc = () => [
    ...(highlights().length || scenes().length ? [{ id: "highlights", label: t("核心亮点与场景", "Highlights & scenarios") }] : []),
    { id: "how-to", label: t("上手步骤", "How to use it") },
    { id: "ask-agent", label: t("直接对智能体说", "Ask your agent") },
    { id: "included", label: t(`包含的能力 (${ui.count(entry().items.length)})`, `What you can do (${ui.count(entry().items.length)})`) },
    ...(options() ? [{ id: "options", label: t("可调配置项", "Configurable options") }] : []),
    ...(tips().length ? [{ id: "tips", label: t("实用贴士", "Tips & good to know") }] : []),
  ];

  function reveal(id: string) {
    anchors.get(id)?.reveal({ vertical: id.startsWith("item-") ? "center" : "start" });
  }
  function anchor(id: string, view: ViewRef | null) {
    if (!view) { anchors.delete(id); return; }
    anchors.set(id, view);
    if (id === selectedAnchor()) queueMicrotask(() => reveal(id));
  }
  effect(() => {
    const id = selectedAnchor();
    if (id) queueMicrotask(() => reveal(id));
  });

  function openSection(href: string) {
    const id = href.slice(1);
    if (!anchors.has(id)) return;
    void host.call("playbook.section", { hash: id });
    reveal(id);
  }

  return (
    <View style={{ paddingTop: 28, gap: 28 }}>
      <View role="navigation" accessibilityLabel={t("面包屑导航", "Breadcrumb")}
        style={{ flexDirection: "row", flexWrap: mobile() ? "nowrap" : "wrap", alignItems: "center", gap: mobile() ? 6 : 8 }}>
        <Link href="/" onOpen={openGuide}><TextLabel tone="secondary" size={12} lineHeight={19}>{t("指南首页", "Home")}</TextLabel></Link>
        <TextLabel tone="muted" size={12} lineHeight={19}>/</TextLabel>
        <Link href={`/?kind=${entry().kind}`} onOpen={openGuide}><TextLabel tone="secondary" size={12} lineHeight={19}>{ui.kindHeading(entry().kind)}</TextLabel></Link>
        <TextLabel tone="muted" size={12} lineHeight={19}>/</TextLabel>
        <Link href={groupFilter()} onOpen={openGuide} label={ui.local(group(), "title")}
          style={{ minWidth: 0, flexShrink: mobile() ? 1 : 0, maxWidth: "100%" }}>
          <TextLabel tone="secondary" size={12} lineHeight={19}
            style={{ numberOfLines: mobile() ? 1 : undefined, textOverflow: mobile() ? "ellipsis" : undefined }}>{ui.local(group(), "title")}</TextLabel>
        </Link>
      </View>
      <View style={{ flexDirection: drawer() ? "column" : "row", gap: drawer() ? 40 : condensed() ? 36 : 48,
        alignItems: "stretch", justifyContent: "space-between" }}>
        <View style={{ flex: drawer() ? undefined : 1, minWidth: 0, maxWidth: drawer() ? undefined : 760, gap: 40 }}>
          <View style={{ gap: 14 }}>
            <View style={{ flexDirection: "row", gap: 10, minHeight: 24, alignItems: "center", flexWrap: "wrap" }}>
              <KindMark kind={entry().kind} label={ui.kindLabel(entry().kind)} />
              <TextLabel tone="muted" size={13} style={{ flexShrink: 1 }}>{ui.local(group(), "title")}</TextLabel>
            </View>
            <TextLabel heading={1} size={titleSize()} lineHeight={titleSize() * 1.25} weight="700"
              style={{ letterSpacing: -0.8 }}>{ui.local(entry(), "title")}</TextLabel>
            <TextLabel tone="secondary" size={17} lineHeight={29.75} style={{ maxWidth: 720, marginBottom: 10 }}>
              {ui.local(entry(), "summary")}
            </TextLabel>
            <View style={{ ...corner(16), borderColor: token("color.accent.borderSubtle"), backgroundColor: token("color.accent.surfaceSubtle"),
              paddingHorizontal: 20, paddingVertical: 16, flexDirection: mobile() ? "column" : "row", gap: 18, justifyContent: "space-between",
              alignItems: mobile() ? "stretch" : "center" }}>
              <View style={{ minWidth: 0, flexShrink: 1, gap: 4, width: mobile() ? "100%" : undefined }}>
                <TextLabel tone="accent" size={11} weight="700">{t("在哪里找到它", "Where to find it")}</TextLabel>
                <View style={{ minWidth: 0, alignSelf: "stretch", flexDirection: mobile() ? "column" : "row",
                  alignItems: mobile() ? "stretch" : "center", flexWrap: mobile() ? undefined : "wrap", gap: 8 }}>
                  <TextLabel size={14} weight="700" lineHeight={21} style={{ minWidth: 0, flexShrink: 1 }}>{ui.local(entry(), "entryPath")}</TextLabel>
                  <If when={entry().shortcut && !ui.local(entry(), "entryPath").includes(entry().shortcut ?? "") ? entry().shortcut : undefined}>
                    {shortcut => <KeyHint label={shortcut()} outline />}
                  </If>
                </View>
              </View>
              <CopyPrompt compact ui={ui} text={prompt()} label={t("复制对话指令", "Copy prompt")} testID="copy-entry-prompt"
                style={{ ...corner(100), minHeight: 36, paddingHorizontal: 14, alignSelf: mobile() ? "flex-start" : "center" }} />
            </View>
          </View>
          <If when={highlights().length || scenes().length}>
            <Section id="highlights" anchor={anchor} eyebrow={t("为什么值得用", "Why It Helps")} title={t("核心亮点与适用场景", "Key highlights & when to use it")}>
              <If when={highlights().length}><TextList ui={ui} marker="highlight" lines={highlights()} /></If>
              <If when={scenes().length}>
                <View style={{ ...corner(12), paddingHorizontal: 20, paddingVertical: 18, gap: 10,
                  borderColor: token("color.border.subtle"), backgroundColor: token("color.surface.chrome") }}>
                  <TextLabel heading={3} weight="700">{t("典型使用场景", "Practical scenarios")}</TextLabel>
                  <TextList ui={ui} marker="bullet" lines={scenes()} />
                </View>
              </If>
            </Section>
          </If>
          <Section id="how-to" anchor={anchor} eyebrow={t("一步步照着做", "Step-by-Step")} title={t("怎么上手使用", "How to use it")}>
            <TextList ui={ui} marker="step" lines={ui.lines(entry(), "steps")} />
          </Section>
          <Section id="ask-agent" anchor={anchor} eyebrow={t("交给智能体代劳", "Collaborate with AI")}
            title={t("不想翻菜单？直接这样对智能体说", "Prefer asking in chat? Try saying this")}>
            <TextLabel tone="secondary" size={14}>{agentActions()
              ? t("点击任意一句话即可复制，粘贴到 OpenBitFun 会话框里——智能体会自动定位这项能力并帮你执行或打开。",
                "Click any prompt to copy it into an OpenBitFun session—your agent will locate this capability and run or open it for you.")
              : t("记不住设置路径也没关系。复制下面任意一句话发给智能体，它会直接帮你打开对应界面或引导你完成后续操作。",
                "No need to memorize menus. Copy any sentence below into chat and your agent will open the right screen or guide you through.")}</TextLabel>
            <View style={{ gap: 8 }}>
              <Each of={examples()} key={(_, index) => index}>
                {text => <CopyPrompt ui={ui} text={text()} label={t("复制", "Copy")}
                  style={{ ...corner(9), alignSelf: "stretch", justifyContent: "space-between", paddingVertical: 9 }} />}
              </Each>
            </View>
            <OperationNotes ui={ui} entry={entry()} />
          </Section>
          <Section id="included" anchor={anchor}
            eyebrow={t(`功能细项一览 · 共 ${ui.count(entry().items.length)} 项`, `Capabilities Included · ${ui.count(entry().items.length)}`)}
            title={t("在这里你能做的全部事情", "Everything you can do here")}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
              <TextLabel size={11} tone="success">● {t("AI 可直接帮你改或执行", "Agent can execute directly")}</TextLabel>
              <TextLabel size={11} tone="info">● {t("AI 调用内置工具配合完成", "Agent completes with built-in tools")}</TextLabel>
              <TextLabel size={11} tone="warning">● {t("AI 帮你打开入口，在界面中确认", "Agent opens the screen; you confirm in UI")}</TextLabel>
            </View>
            <Grid columns={mobile() ? 1 : 2} gap={9}>
              <Each of={entry().items} key={item => item.id}>
                {item => {
                  const active = () => focused() === item().id;
                  return (
                    <View ref={view => anchor(`item-${item().id}`, view)} testID={`item-${item().id}`}
                      style={{ ...corner(11), padding: 12, gap: 4,
                        borderColor: token(active() ? "color.accent.default" : "color.border.default"),
                        backgroundColor: token(active() ? "color.accent.surface" : "color.surface.panel") }}>
                      <TextLabel tone={controlTone[item().control.kind]} size={11} weight="600">{controlLabel(ui, item().control.kind)}</TextLabel>
                      <TextLabel size={14} weight="700">{ui.local(item(), "title")}</TextLabel>
                      <If when={ui.local(item(), "description")}>
                        {text => <TextLabel tone="secondary" size={12}>{text()}</TextLabel>}
                      </If>
                    </View>
                  );
                }}
              </Each>
            </Grid>
          </Section>
          <If when={options()}>
            <Section id="options" anchor={anchor} eyebrow={t("配置参考", "Settings Reference")} title={t("可调配置项说明", "Configurable options")}>
              <Options ui={ui} entry={entry()} />
            </Section>
          </If>
          <If when={tips().length > 0}>
            <Section id="tips" anchor={anchor} eyebrow={t("经验与避坑", "Practical Tips")} title={t("实用贴士与注意事项", "Tips & good to know")}>
              <TextList ui={ui} marker="tip" lines={tips()} />
            </Section>
          </If>
          <Grid columns={mobile() ? 1 : 2} gap={12}>
            <If when={next().previous} else={<View />}>
              {previous => (
                <Link href={guideUrl(previous())} onOpen={openGuide} style={{ ...corner(11), padding: 13, gap: 5 }}
                  hoverStyle={{ borderColor: token("color.accent.border") }}>
                  <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
                    <Icon name="arrow-left" size={12} tone="accent" />
                    <TextLabel tone="accent" size={12}>{t("上一篇", "Previous")}</TextLabel>
                  </View>
                  <TextLabel size={14} weight="700">{ui.local(previous(), "title")}</TextLabel>
                </Link>
              )}
            </If>
            <If when={next().next}>
              {after => (
                <Link href={guideUrl(after())} onOpen={openGuide} style={{ ...corner(11), padding: 13, gap: 5 }}
                  hoverStyle={{ borderColor: token("color.accent.border") }}>
                  <View style={{ flexDirection: "row", gap: 4, alignItems: "center", alignSelf: mobile() ? "flex-start" : "flex-end" }}>
                    <TextLabel tone="accent" size={12}>{t("下一篇", "Next")}</TextLabel>
                    <Icon name="arrow-right" size={12} tone="accent" />
                  </View>
                  <TextLabel size={14} weight="700" style={{ textAlign: mobile() ? "left" : "right" }}>{ui.local(after(), "title")}</TextLabel>
                </Link>
              )}
            </If>
          </Grid>
        </View>
        <ScrollArea scrollbarVisibility={drawer() ? "hidden" : "always"} smoothWheel style={{ width: drawer() ? "100%" : condensed() ? 248 : 296,
          flexShrink: 0, alignSelf: "flex-start", position: drawer() ? "relative" : "sticky", top: drawer() ? 0 : 24,
          maxHeight: drawer() ? undefined : Math.max(210, windowSize().height - 108) }} contentStyle={{ gap: 14, padding: 2 }}>
          <View style={{ ...corner(16), borderColor: token("color.border.subtle"), padding: 18, gap: 4 }}>
            <TextLabel size={12} tone="muted" weight="700" style={{ marginBottom: 8 }}>{t("本页导览", "On this page")}</TextLabel>
            <Each of={toc()} key={item => item.id}>
              {item => <Link href={`${guideUrl(entry())}#${item().id}`} onOpen={() => openSection(`#${item().id}`)}
                style={{ paddingHorizontal: 8, paddingVertical: 5, borderRadius: 5 }}
                hoverStyle={{ backgroundColor: token("color.action.neutral.surfaceHover") }}>
                <TextLabel tone="secondary" size={13}>{item().label}</TextLabel>
              </Link>}
            </Each>
          </View>
          <View style={{ ...corner(16), borderColor: token("color.status.success.border"),
            backgroundColor: token("color.status.success.surface"), padding: 18, gap: 12 }}>
            <TextLabel tone="success" size={12} weight="700">{t("一句话唤醒", "Try in chat")}</TextLabel>
            <TextLabel tone="success" size={13} lineHeight={20.8}>“{prompt()}”</TextLabel>
            <CopyPrompt compact success fullWidth ui={ui} text={prompt()} label={t("复制示例指令", "Copy example prompt")}
              style={{ ...corner(100), borderColor: token("color.status.success.border"), alignSelf: "stretch", minHeight: 36 }} />
          </View>
          <If when={ui.related(entry()).length > 0}>
            <View style={{ ...corner(16), borderColor: token("color.border.subtle"), padding: 18, gap: 8 }}>
              <TextLabel size={12} tone="muted" weight="700" style={{ marginBottom: 4 }}>{t("相关功能与设置", "Related guides")}</TextLabel>
              <Each of={ui.related(entry())} key={entry => entry.id}>
                {related => (
                  <Link href={guideUrl(related())} onOpen={openGuide}
                    style={{ ...corner(8), borderColor: token("color.border.subtle"), backgroundColor: token("color.surface.chrome"),
                      paddingHorizontal: 12, paddingVertical: 10, gap: 5 }}
                    hoverStyle={{ borderColor: token("color.accent.border") }}>
                    <KindMark kind={related().kind} label={ui.kindLabel(related().kind)} />
                    <TextLabel size={13} weight="700">{ui.local(related(), "title")}</TextLabel>
                  </Link>
                )}
              </Each>
            </View>
          </If>
        </ScrollArea>
      </View>
    </View>
  );
}
