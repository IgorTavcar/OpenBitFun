import { signal, Scroll, View } from "nsh";
import { ComposerInput } from "@openbitfun/nsh-ui";
import { Alert, Button, Capsule, Card, Combobox, Composer, ConfirmDialog, Dialog, Field, Glyph, IconButton, KeyHint, MenuSurface,
  MultiSelect, NavigationItem, NavigationPanel, NavigationPanelSection, ScrollArea, SegmentedControl, SetupWizard, Sheet,
  SplitView, StatusPill, TabGroup, TextLabel, token, Toolbar, Tooltip } from "@openbitfun/nsh-ui";
import { ColorPicker, colorPickerInitialHex } from "@openbitfun/nsh-ui/color-picker";
import type { ComponentMeta } from "@openbitfun/nsh-ui/catalog";
import type { MessageKey } from "../src/i18n/messages";
import type { LabAppearance, LabTranslate } from "../src/nativeLabContract";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";
import { FormDisclosure, FormGroup, FormRow, PatternHeading } from "./PatternConfiguration";
import { LabSwitch, rule } from "./SpecimenTools";
import { ReferenceWorkbench } from "./ReferenceWorkbench";
import { NestedMenu } from "./Patterns";

const plus = ["M12 5v14M5 12h14"];
const more = ["M5 12h.01M12 12h.01M19 12h.01"];
const arrows = ["M4 8h16m-4-4 4 4-4 4M20 16H4m4-4-4 4 4 4"];
const send = ["M12 19V5m-7 7 7-7 7 7"];
const field = { width: "100%" as const, maxWidth: 390, minWidth: 0 };
const row = () => ({ flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, minWidth: 0, gap: space(2) });
const text = (t: LabTranslate, name: string) => t(`components.preview.${name}` as MessageKey);
type Sample = { t: LabTranslate; state: string };

export function ComplexReference(props: { meta: ComponentMeta; nav: LabNavigationProps; appearance: LabAppearance }) {
  const name = props.meta.name;
  const t = props.nav.t;
  const axis = signal<"vertical" | "horizontal">("vertical");
  const side = signal<"left" | "right" | "bottom">("right");
  const render = (state: string) => <ComplexPreview t={t} name={name} state={state} axis={axis()} side={side()} />;
  const code = 'import { ' + name + ' } from "@openbitfun/nsh-ui";\n\n<' + name + ' {...props} />';
  return <ReferenceWorkbench meta={props.meta} nav={props.nav} appearance={props.appearance} render={render} code={code}
    controls={name === "ScrollArea" ? <TabGroup label={t("detail.orientation")} value={axis()} onChange={axis.set}
      items={[{ value: "vertical", label: t("detail.option.vertical") }, { value: "horizontal", label: t("detail.option.horizontal") }]} />
      : name === "Sheet" ? <TabGroup label={t("detail.variant")} value={side()} onChange={side.set}
        items={[{ value: "left", label: t("detail.option.left") }, { value: "right", label: t("detail.option.right") },
          { value: "bottom", label: t("detail.option.bottom") }]} /> : undefined}
    extra={name === "Menu" ? <NestedMenu t={t} /> : undefined} />;
}

export function ComplexPreview(props: Sample & { name: string; axis?: "vertical" | "horizontal"; side?: "left" | "right" | "bottom" }) {
  const t = props.t;
  const state = props.state;
  const tr = (name: string) => text(t, name);
  switch (props.name) {
    case "Capsule": return <CapsuleExample t={t} state={state} />;
    case "ColorPicker": return <ColorExample t={t} state={state} />;
    case "Combobox": case "MultiSelect": return <ModePicker t={t} state={state} multiple={props.name === "MultiSelect"} />;
    case "Composer": return <ComposerExample t={t} state={state} />;
    case "ConfirmDialog": case "Dialog": case "Sheet": return <OverlayExample t={t} state={state} name={props.name} side={props.side} />;
    case "Menu": return <InlineMenu t={t} state={state} />;
    case "NavigationPanel": return <NavigationExample t={t} state={state} />;
    case "SetupWizard": return <SetupWizardExample t={t} state={state} />;
    case "SplitView": return <SplitWorkspace t={t} state={state} />;
    case "ScrollArea": return <ScrollArea orientation={props.axis} label={tr("scrollAreaLabel")} edgeFade
      scrollbarVisibility={state === "hidden" ? "hidden" : "auto"} style={[rule(), { ...field, height: props.axis === "horizontal" ? 72 : 180, borderRadius: size("radius.md") }]}
      contentStyle={{ gap: space(2), padding: space(3) }}>
      <Each of={Array.from({ length: 7 }, (_, i) => i + 1)}>{index => <View style={{ minHeight: 38, minWidth: 112, justifyContent: "center",
        paddingHorizontal: space(2), backgroundColor: token("color.surface.subtle"), borderRadius: size("radius.md") }}>
        <LabText role="body.sm">{t("components.preview.scrollAreaItem", { index: index() })}</LabText></View>}</Each>
    </ScrollArea>;
    case "SegmentedControl": case "TabGroup": return <SceneSelection t={t} state={state} tab={props.name === "TabGroup"} />;
    case "Toolbar": return <ToolbarExample t={t} state={state} />;
    case "Tooltip": {
      const open = signal(state === "visible");
      return <Tooltip open={open()} onOpenChange={open.set} delay={state === "instant" ? 0 : undefined} placement="top"
        content={<LabText role="body.sm">{tr("tooltipContent")}</LabText>}>
        <Button label={tr("tooltipTrigger")} variant="fill" size="sm" onPress={() => open.set(!open())} />
      </Tooltip>;
    }
  }
}

function CapsuleExample(props: Sample) {
  const removed = signal<string[]>([]);
  const t = props.t;
  return <View style={row()}>
    <Each of={["xs", "sm"] as const} key={variant => variant}>{variant => <If when={!removed().includes(variant())}>
      <Capsule label={text(t, "modalProviderName")} size={variant()} variant="fill" layout="split" splitSizing="content"
        disabled={props.state === "disabled"} onPress={() => {}}
        action={{ label: text(t, "close"), icon: <Glyph paths={icons.close} size={14} />, onPress: () => removed.update(items => [...items, variant()]) }}
        style={props.state === "focus-visible" ? { outlineWidth: 2, outlineColor: token("color.focus.ring") } : undefined} />
    </If>}</Each>
    <If when={removed().length > 0}><Button label={text(t, "add")} size="sm" onPress={() => removed.set([])} /></If>
  </View>;
}

function ColorExample(props: Sample) {
  const t = props.t;
  const value = signal(props.state === "invalid" ? "#12" : colorPickerInitialHex);
  return <ColorPicker value={value()} onChange={value.set} initialOpen={props.state === "expanded"} disabled={props.state === "disabled"}
    labels={{ color: t("colorPicker.color"), palette: t("colorPicker.palette"), edit: t("colorPicker.edit"), apply: t("colorPicker.apply"), lightness: t("colorPicker.lightness") }} />;
}

function ModePicker(props: Sample & { multiple: boolean }) {
  const t = props.t;
  const items = signal(props.state === "loading" || props.state === "empty" ? [] : [
    { value: "ask", label: "Ask" }, { value: "plan", label: "Plan" }, { value: "agent", label: "Agent", disabled: true },
  ]);
  const selected = signal(props.multiple ? ["plan"] : ["ask"]);
  const options = () => ({ label: props.multiple ? "Modes" : "Mode", options: items(), clearable: true, clearLabel: t("design.clear"),
    disabled: props.state === "disabled", invalid: props.state === "invalid", loading: props.state === "loading",
    defaultOpen: ["open", "searching", "loading", "empty"].includes(props.state), style: { ...field, maxWidth: 280 },
    createLabel: props.state === "custom" ? (query: string) => text(t, "add") + " " + query : undefined,
    onCreateValue: props.state === "custom" ? (query: string) => {
      if (!items().some(item => item.value === query)) items.update(list => [...list, { value: query, label: query }]);
      return query;
    } : undefined,
    emptyContent: <LabText role="body.sm" tone="muted">{t("search.noResults", { query: "" })}</LabText>,
  });
  return <If when={props.multiple} else={<Combobox {...options()} value={selected()[0] ?? null}
    onValueChange={next => selected.set(next ? [next] : [])} />}>
    <MultiSelect {...options()} value={selected()} onValueChange={selected.set} selectAllLabel={t("components.preview.selectAll")} />
  </If>;
}

function ComposerExample(props: Sample) {
  const t = props.t;
  const tr = (name: string) => text(t, name);
  const draft = signal("");
  const disabled = props.state === "disabled";
  return <View style={{ ...field, maxWidth: 680, gap: space(1) }}>
    <If when={props.state === "with-context"}><View style={[row(), { padding: space(2), backgroundColor: token("color.composer.contextBackground"), borderRadius: size("radius.md") }]}>
      <Glyph paths={icons.window} size={14} tone="muted" /><LabText role="body.xs">OpenBitFun · main</LabText><StatusPill label="Ask" />
    </View></If>
    <Composer invalid={props.state === "invalid"} style={{
      outlineColor: token("color.focus.ring"), outlineWidth: props.state === "focus-within" ? 2 : 0 }}
      editor={<ComposerInput accessibilityLabel={tr("composerLabel")} value={draft()} onChange={event => draft.set(event.value)} placeholder={tr("composerPlaceholder")}
        disabled={disabled} multiline style={{ minHeight: 68, minWidth: 0, color: token("color.content.primary"), fontSize: size("type.body.md.fontSize") }} />}
      startActions={<IconButton label={tr("add")} paths={plus} size={28} disabled={disabled} onPress={() => {}} />}
      endActions={<Button label={tr("composerSend")} size="xs" variant="primary" disabled={disabled || !draft().trim()} onPress={() => draft.set("")}
        style={{ width: 28, height: 28, paddingHorizontal: 0 }}><Glyph paths={send} size={14} color={token("color.action.primary.content")} /></Button>} />
  </View>;
}

function OverlayExample(props: Sample & { name: string; side?: "left" | "right" | "bottom" }) {
  const t = props.t;
  const tr = (name: string) => text(t, name);
  const open = signal(false);
  const active = signal(false);
  const name = signal("OpenBitFun");
  const key = signal("");
  const confirm = props.name === "ConfirmDialog";
  const sheet = props.name === "Sheet" || props.state === "panel";
  const title = tr(confirm ? "confirmTitle" : "modalTitle");
  const close = () => open.set(false);
  const danger = props.state === "error";
  const tone = danger ? "danger" : props.state === "success" ? "success" : props.state === "info" ? "info" : "warning";
  const footer = () => <>
    <Button label={tr("modalCancel")} size="sm" onPress={close} />
    <Button label={tr("modalSave")} size="sm" variant="primary" loading={props.state === "pending"} onPress={close} />
  </>;
  const body = () => <If when={props.state === "alert"} else={<View style={{ gap: space(3) }}>
    <PatternHeading title={tr("modalSectionTitle")} description={tr("modalDescription")} />
    <FormGroup><FormRow first label={tr("modalProviderName")}><Field label={tr("modalProviderName")} value={name()} onChange={name.set} /></FormRow>
      <FormRow label={tr("modalApiKey")}><Field label={tr("modalApiKey")} value={key()} onChange={key.set} masked /></FormRow>
      <FormRow label={tr("notifications")}><LabSwitch label={tr("notifications")} value={active()} onChange={active.set} /></FormRow>
    </FormGroup>
    <If when={props.state === "scrolling"}><Each of={Array.from({ length: 10 }, (_, index) => index + 1)}>{index =>
      <PatternHeading title={t("components.preview.scrollAreaItem", { index: index() })} description={tr("fieldDescription")} />}</Each></If>
  </View>}><Alert title={title} message={tr("confirmMessage")} tone={tone} /></If>;
  return <View style={{ alignItems: "center", minWidth: 0 }}>
    <Button label={tr("modalInteractionDemo")} variant="fill" onPress={() => open.set(true)} />
    <If when={confirm} else={<If when={sheet} else={<Dialog open={open()} title={title} onOpenChange={open.set} footer={footer()}
      headerActions={<IconButton label={tr("close")} paths={icons.close} onPress={close} />}>{body()}</Dialog>}>
      <Sheet open={open()} title={title} onOpenChange={open.set} footer={footer()}
        placement={props.state === "left" || props.state === "bottom" || props.state === "right" ? props.state : props.side ?? "right"}>{body()}</Sheet>
    </If>}>
      <ConfirmDialog open={open()} title={title} message={tr("confirmMessage")} onOpenChange={open.set} onConfirm={close}
        type={tone} confirmText={tr(danger ? "confirmDelete" : "modalSave")} cancelText={tr("modalCancel")}
        closeLabel={tr("close")} pending={props.state === "pending"}
        preview={<LabText role="code.sm" tone="secondary">/workspace/project</LabText>} />
    </If>
  </View>;
}

function InlineMenu(props: Sample) {
  const t = props.t;
  const checked = signal(props.state === "checked-item");
  const tr = (name: string) => text(t, name);
  return <Card style={[field, { maxWidth: 274, padding: space(2), gap: space(1) }]}>
    <View style={[row(), { justifyContent: "space-between" }]}><LabText role="label.sm" tone="muted">{tr("menuSectionTitle")}</LabText>
      <IconButton label={tr("add")} paths={plus} size={24} onPress={() => {}} /></View>
    <Scroll scrollbar={props.state === "scrolling"} role="menu" accessibilityLabel={tr("menuLabel")} style={{ maxHeight: 250 }} contentStyle={{ gap: space(1) }}>
      <Each of={Array.from({ length: props.state === "scrolling" ? 12 : 3 }, (_, index) => index + 1)}>{index =>
        <Button label={index() === 1 ? tr("menuItemOne") : index() === 2 ? tr("menuItemTwo") : t("components.preview.menuItem", { index: index() })}
          size="sm" variant="quiet" selected={index() === 1 && checked()} disabled={index() === 2 && props.state === "disabled-item"}
          onPress={() => { if (index() === 1) checked.update(value => !value); }} style={{ alignSelf: "stretch", justifyContent: "flex-start",
            outlineWidth: index() === 1 && props.state === "focus-within" ? 2 : 0, outlineColor: token("color.focus.ring") }}
          leading={<Glyph paths={icons.chat} size={14} tone="muted" />} />}
      </Each>
    </Scroll>
    <View style={{ height: 1, backgroundColor: token("color.border.subtle") }} />
    <Button label={tr("menuMoreItem")} size="sm" variant="quiet" onPress={() => {}} />
  </Card>;
}

function NavigationExample(props: Sample) {
  const t = props.t;
  const tr = (name: string) => text(t, name);
  const count = props.state === "scrolling" ? 14 : 5;
  const query = signal("");
  const selected = signal(props.state === "selected-item" ? tr("welcome") : "");
  const items = () => [tr("welcome"), tr("settings"), ...Array.from({ length: count - 2 }, (_, index) => t("components.preview.menuItem", { index: index + 3 }))];
  return <NavigationPanel label={tr("navigationPanelLabel")} width={280} style={{ height: props.state === "scrolling" ? 285 : 240 }}
    header={<Field label={tr("searchLabel")} placeholder={tr("searchPlaceholder")} value={query()} onChange={query.set}
      prefix={<Glyph paths={icons.search} size={15} tone="muted" />} />}
    footer={<><StatusPill label={t("patterns.device.online")} tone="success" />
      <IconButton label={t("patterns.device.refresh")} paths={icons.settings} size={24} onPress={() => query.set("")} /></>}>
    <NavigationPanelSection title={tr("navigationPanelLabel")}>
      <Each of={items().filter(label => label.toLowerCase().includes(query().trim().toLowerCase()))}>{label =>
        <NavigationItem label={label()} selected={selected() === label()} disabled={props.state === "disabled-item" && label() === tr("settings")}
          onPress={() => selected.set(label())} leading={<Glyph paths={icons.file} size={size("layout.navigationPanel.itemIconSize")} tone="muted" />} />}</Each>
    </NavigationPanelSection>
  </NavigationPanel>;
}

function SceneSelection(props: Sample & { tab: boolean }) {
  const t = props.t;
  const selected = signal(props.state === "unselected" ? "agent" : "chat");
  const chat = () => selected() === "chat";
  const choice = () => text(t, chat() ? "segmentedChat" : "segmentedAgent");
  return <View style={[field, { maxWidth: 760, gap: space(5) }]}>
    <If when={props.tab} else={<SegmentedControl value={selected()} onValueChange={selected.set} label={text(t, "segmentedLabel")}
      options={[{ value: "chat", label: text(t, "segmentedChat") }, { value: "agent", label: text(t, "segmentedAgent") }]}
      disabled={props.state === "disabled"} />}>
      <TabGroup value={selected()} onChange={selected.set} label={text(t, "tabGroupLabel")} variant="surface"
        items={[{ value: "chat", label: text(t, "segmentedChat") }, { value: "agent", label: text(t, "segmentedAgent"), disabled: props.state === "disabled" }]} />
    </If>
    <Card appearance="subtle" style={{ padding: space(5) }}>
      <View role={props.tab ? "tabpanel" : "group"} accessibilityLabel={choice()}><PatternHeading title={choice()}
        description={text(t, chat() ? "composerPlaceholder" : "actionCardDescription")} /></View>
    </Card>
  </View>;
}

function ToolbarExample(props: Sample) {
  const t = props.t;
  const selected = signal("tab-1");
  const center = props.state === "with-center";
  const overflow = props.state === "overflow";
  const tr = (name: string) => text(t, name);
  const tabs = () => Array.from({ length: overflow ? 9 : 2 }, (_, index) => ({ value: `tab-${index + 1}`,
    label: index === 0 ? tr("welcome") : index === 1 ? tr("settings") : t("components.preview.menuItem", { index: index + 1 }) }));
  return <Toolbar label={tr("tabGroupLabel")} bordered leadingOverflow={overflow ? "scroll" : "visible"}
    leading={center ? <Button label={tr("welcome")} size="xs" variant="text" onPress={() => {}}
      trailing={<Glyph paths={icons.chevronDown} size={14} tone="muted" />} />
      : <TabGroup label={tr("tabGroupLabel")} value={selected()} onChange={selected.set} items={tabs()} size="sm" variant="surface" />}
    center={center ? <LabText role="label.md" strong>{tr("session")}</LabText> : undefined}
    trailing={<View style={row()}><TextLabel size={12} mono tone="success">+6</TextLabel><TextLabel size={12} mono tone="danger">−{center ? 0 : 2}</TextLabel>
      <IconButton label={tr("searchLabel")} paths={icons.search} size={24} onPress={() => {}} />
      <MenuSurface label={tr("more")} items={[{ id: "settings", label: tr("settings"), onSelect: () => {} }]}
        trigger={<IconButton label={tr("more")} paths={more} size={24} onPress={() => {}} />} />
    </View>} />;
}

function SplitWorkspace(props: Sample) {
  const t = props.t;
  const mode = signal<"primary" | "secondary" | "split">(props.state === "primary" || props.state === "secondary" ? props.state : "split");
  const swapped = signal(false);
  const inspector = signal(280);
  const draft = signal("");
  const edit = signal("");
  function pane(which: "primary" | "secondary") {
    const value = which === "primary" ? draft : edit;
    const label = t(which === "primary" ? "splitView.draft" : "splitView.edit");
    return <View style={{ flex: 1, minWidth: 0, padding: space(4), gap: space(3),
      backgroundColor: token(which === "primary" ? "color.surface.panel" : "color.surface.subtle") }}>
      <LabText role="label.md" strong>{t(which === "primary" ? "splitView.primary" : "splitView.secondary")}</LabText>
      <Field label={label} value={value()} onChange={value.set} placeholder={label} />
    </View>;
  }
  return <View style={{ gap: space(3), width: "100%", minWidth: 0 }}>
    <View style={row()}>
      <Button label={t("splitView.split")} size="sm" onPress={() => mode.set("split")} />
      <Button label={t("splitView.hide")} size="sm" onPress={() => mode.set("primary")} />
      <Button label={t("splitView.maximize")} size="sm" onPress={() => mode.set("secondary")} />
      <IconButton label={t("splitView.swap")} paths={arrows} size={30} onPress={() => swapped.set(!swapped())} />
    </View>
    <SplitView primary={pane("primary")} secondary={pane("secondary")} dividerLabel={t("splitView.resize")}
      mode={mode()} secondarySide={swapped() ? "left" : "right"} rightSize={inspector()} onRightSizeChange={inspector.set}
      minLeftSize={120} minRightSize={120} style={[rule(), { width: "100%", height: 320, borderRadius: size("radius.md"), overflow: "hidden" }]} />
    <LabText role="body.xs" tone="muted">{t("splitView.help")}</LabText>
  </View>;
}

function SetupWizardExample(props: Sample) {
  const t = props.t;
  const step = signal(props.state === "contained" ? 1 : 0);
  const finished = signal(false);
  const name = signal("");
  const rules = signal("");
  const network = signal(false);
  const sections = ["basics", "rules", "access"] as const;
  const current = () => sections[step()]!;
  const next = () => { if (step() === 2) finished.set(true); else step.update(value => value + 1); };
  function reset() { step.set(0); finished.set(false); name.set(""); rules.set(""); network.set(false); }
  return <View style={{ width: "100%", maxWidth: props.state === "narrow" ? 420 : 760, gap: space(4) }}>
    <SetupWizard title={t("setupWizard.title")} guideLabel={t("setupWizard.guide")} contained={step() === 1}
      step={{ label: t(`setupWizard.${current()}`), progress: t("setupWizard.progress", { current: step() + 1, total: sections.length }),
        title: t(`setupWizard.${current()}Title`), description: t(`setupWizard.${current()}Description`) }}
      style={{ height: 600, borderRadius: size("overlay.dialog.surfaceRadius"), boxShadow: token("shadow.sm") }}
      headerActions={<Button label={t("setupWizard.reset")} size="sm" variant="text" onPress={reset} />} footer={<>
        <If when={step() > 0}><Button label={t("setupWizard.back")} size="sm" onPress={() => { step.update(value => value - 1); finished.set(false); }} /></If>
        <Button label={t(step() === 2 ? "setupWizard.finish" : "setupWizard.next")} variant="primary" size="sm" onPress={next} />
      </>}>
      <View style={{ flex: 1, gap: space(2), minHeight: 0 }}>
        <If when={step() === 0}><LabText role="label.md">{t("setupWizard.name")}</LabText><Field label={t("setupWizard.name")} testID="setup-workflow-name" value={name()} onChange={name.set}
          placeholder={t("setupWizard.namePlaceholder")} onSubmit={next} /></If>
        <If when={step() === 1}><LabText role="label.md">{t("setupWizard.rules")}</LabText><Field label={t("setupWizard.rules")} testID="setup-workflow-rules" value={rules()} onChange={rules.set}
          placeholder={t("setupWizard.rulesPlaceholder")} multiline style={{ minHeight: 136 }} /></If>
        <If when={step() === 2}><LabSwitch label={t("setupWizard.network")} value={network()} onChange={network.set} showLabel /></If>
        <If when={finished()}><View accessibilityLiveRegion="polite"><LabText role="body.sm">{t("setupWizard.complete")}</LabText></View></If>
      </View>
    </SetupWizard>
    <LabText role="body.xs" tone="muted">{t("setupWizard.help")}</LabText>
  </View>;
}
