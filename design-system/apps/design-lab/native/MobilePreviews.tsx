import type { GlyphArtwork } from "@openbitfun/nsh-ui";
import { signal, View } from "nsh";
import { ComposerInput } from "@openbitfun/nsh-ui";
import { Glyph, token } from "@openbitfun/nsh-ui";
import * as mobile from "@openbitfun/nsh-ui/mobile";
import { componentRegistry, type ComponentMeta } from "@openbitfun/nsh-ui/catalog";
import type { MessageKey } from "../src/i18n/messages";
import type { LabAppearance, LabTranslate } from "../src/nativeLabContract";
import imageSample from "./.nsh/lab-mark.png";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";
import { ReferenceWorkbench } from "./ReferenceWorkbench";

type Name = Extract<typeof componentRegistry[number], { category: "mobile" }>["name"];
const plus = ["M12 5v14M5 12h14"];
const up = ["M12 19V5m-7 7 7-7 7 7"];
const back = ["m15 18-6-6 6-6"];
const right = ["m9 18 6-6-6-6"];
const dots = ["M5 12h.01M12 12h.01M19 12h.01"];
const label = (t: LabTranslate, name: string) => t(("components.preview." + name) as MessageKey);
const mobileBox = () => ({ width: "100%" as const, minWidth: 0, maxWidth: 390 });

export function MobileReference(props: { meta: ComponentMeta; nav: LabNavigationProps; appearance: LabAppearance }) {
  const name = props.meta.name as Name;
  const t = props.nav.t;
  return <ReferenceWorkbench meta={props.meta} nav={props.nav} appearance={props.appearance}
    code={'import { ' + name + ' } from "@openbitfun/nsh-ui/mobile";\n\n<' + name + ' {...props} />'}
    render={state => <MobilePreview name={name} state={state} nav={props.nav} />}
    variants={name === "MobileButton" ? ["primary", "secondary", "plain", "danger"] : name === "MobileIconButton" ? ["plain", "surface", "floating"] : undefined}
    renderVariant={variant => name === "MobileIconButton"
      ? <mobile.MobileIconButton label={label(t, "searchLabel")} appearance={variant as "plain" | "surface" | "floating"} icon={icons.search} onPress={() => {}} />
      : <mobile.MobileButton label={label(t, "modalSave")} appearance={variant as "primary" | "secondary" | "plain" | "danger"} onPress={() => {}} />} />;
}

export function MobilePreview(props: { name: string; state: string; nav: LabNavigationProps }) {
  const { state } = props;
  const t = props.nav.t;
  const tr = (key: string) => label(t, key);
  const disabled = state === "disabled";
  const invalid = state === "invalid";
  const selected = signal(state === "selected" ? "agent" : "chat");
  const expanded = signal(state === "open");
  const files = signal("");
  const tone = state === "success" || state === "warning" || state === "danger" || state === "info" ? state : "neutral";
  const status = state === "online" || state === "away" || state === "busy" || state === "offline" ? state : undefined;
  const modes = () => [{ value: "chat", label: tr("segmentedChat") }, { value: "agent", label: tr("segmentedAgent"), disabled }];
  const cardAppearance = state === "plain" || state === "elevated" ? state : "surface";
  const card = () => <mobile.MobileCard appearance={cardAppearance} style={mobileBox()}>
    <LabText role="label.md" strong>{tr("cardTitle")}</LabText><LabText role="body.sm">{tr("cardDescription")}</LabText>
  </mobile.MobileCard>;
  const iconButton = (name: string, paths: GlyphArtwork) => <mobile.MobileIconButton label={tr(name)} icon={paths} appearance="plain" onPress={() => {}} />;

  switch (props.name as Name) {
    case "MobileButton": return <mobile.MobileButton label={tr("actionCardTitle")} disabled={disabled} loading={state === "loading"} previewState={state} onPress={() => {}} />;
    case "MobileIconButton": return <mobile.MobileIconButton label={tr("searchLabel")} appearance="floating" icon={icons.search}
      selected={state === "selected"} loading={state === "loading"} disabled={disabled} previewState={state} onPress={() => {}} />;
    case "MobileFileButton": return <View style={{ gap: space(2) }}>
      <mobile.MobileFileButton label={tr("add")} icon={plus} disabled={disabled} loading={state === "loading"} previewState={state}
        options={{ maxSize: 1 }} onFiles={items => files.set(items.map(item => item.name).join(", "))} onError={() => files.set(tr("inputError"))} />
      <If when={files()}>{result => <LabText role="body.sm">{result()}</LabText>}</If>
    </View>;
    case "MobileAvatar": return <mobile.MobileAvatar name={tr("session")} label={tr("session")} size={state === "initials" ? "lg" : "md"}
      src={state === "image" ? imageSample : undefined} shape={state === "artwork" ? "rounded" : "circle"} status={status}>
      {state === "artwork" ? <Glyph paths={icons.chat} size={20} tone="secondary" /> : undefined}
    </mobile.MobileAvatar>;
    case "MobileBadge": return <mobile.MobileBadge label={tr("notifications")} tone={tone} dot />;
    case "MobileBanner": return <mobile.MobileBanner message={tr("fieldDescription")} tone={tone} style={mobileBox()}
      action={<mobile.MobileButton label={tr("modalSave")} appearance="plain" onPress={() => {}} />} />;
    case "MobileCard": return card();
    case "MobileCheckbox": return <mobile.MobileCheckbox label={tr("notifications")} description={tr("fieldDescription")}
      disabled={disabled} invalid={invalid} defaultChecked={state === "checked"} indeterminate={state === "indeterminate"} style={mobileBox()} />;
    case "MobileActionSheet": case "MobileChoiceSheet": case "MobileConfirmSheet": case "MobileSheet": case "MobileSelect":
      return <SheetExample name={props.name as SheetName} state={state} t={t} />;
    case "MobileComposer": case "MobileMessage": return <MobileConversation name={props.name as "MobileComposer" | "MobileMessage"} state={state} t={t} />;
    case "MobileDisclosure": return <mobile.MobileDisclosure title={tr("appearance")} open={expanded()} disabled={disabled} style={mobileBox()}
      onToggle={() => expanded.set(!expanded())}>
      <View style={{ padding: space(3) }}><LabText role="body.sm" tone="secondary">{tr("appearanceDescription")}</LabText></View>
    </mobile.MobileDisclosure>;
    case "MobileFloatingActions": return <View style={{ ...mobileBox(), minHeight: 190, maxWidth: state === "narrow" ? 320 : 390, position: "relative" }}>
      <mobile.MobileMessage roleType="assistant"><LabText role="body.sm">{t("design.contextAssistant")}</LabText></mobile.MobileMessage>
      <If when={expanded()}><MobileConversation name="MobileComposer" state="expanded" t={t} /></If>
      <mobile.MobileFloatingActions placement="end" bottomInset={state === "safe-area" ? space(4) : undefined}>
        <mobile.MobileButton label={tr("add")} onPress={() => expanded.set(!expanded())} />
        <mobile.MobileIconButton label={tr("close")} icon={icons.close} appearance="floating" disabled={!expanded()} onPress={() => expanded.set(false)} />
      </mobile.MobileFloatingActions>
    </View>;
    case "MobileLink": return <mobile.MobileLink href={props.nav.url + "#mobile"} onOpen={() => props.nav.navigate("#mobile")}
      appearance={state === "surface" ? "surface" : "text"}><LabText role="label.md">{t("nav.docs")}</LabText></mobile.MobileLink>;
    case "MobileListRow": return <mobile.MobileListRow label={tr("session")} supportingText={tr("fieldDescription")} appearance="surface"
      selected={state === "selected"} disabled={disabled} onPress={() => {}} style={mobileBox()}
      leading={<Glyph paths={icons.chat} size={20} tone="secondary" />} trailing={<Glyph paths={right} size={16} tone="muted" />} />;
    case "MobilePageHeader": return <mobile.MobilePageHeader title={tr("session")} centered={state === "centered"}
      subtitle={state === "with-subtitle" ? tr("fieldDescription") : undefined} leading={iconButton("close", back)} actions={iconButton("more", dots)} style={mobileBox()} />;
    case "MobileToolbar": return <mobile.MobileToolbar label={tr("mobileToolbarSelection")} leading={iconButton("close", back)} trailing={iconButton("more", dots)} style={mobileBox()}>
      <LabText role="label.md" strong>{tr("mobileToolbarSelection")}</LabText>
    </mobile.MobileToolbar>;
    case "MobileRadioGroup": return <mobile.MobileRadioGroup label={tr("segmentedLabel")} value={selected()} options={modes()}
      disabled={disabled} style={mobileBox()} onChange={selected.set} />;
    case "MobileScrim": return <ScrimExample t={t} visible={state !== "hidden"} />;
    case "MobileSection": return <mobile.MobileSection title={state === "content-only" ? undefined : tr("appearance")}
      description={state === "content-only" ? undefined : tr("fieldDescription")} style={mobileBox()}
      action={state === "with-action" ? <mobile.MobileButton label={tr("more")} appearance="plain" onPress={() => {}} /> : undefined}>{card()}</mobile.MobileSection>;
    case "MobileSegmentedControl": return <mobile.MobileSegmentedControl label={tr("segmentedLabel")} options={modes()} value={selected()}
      disabled={disabled} onValueChange={selected.set} style={mobileBox()} />;
    case "MobileTabBar": return <View style={mobileBox()}><mobile.MobileTabBar label={tr("segmentedLabel")} value={selected()} onChange={selected.set}
      variant="surface" items={[...modes(), { value: "settings", label: tr("settings"), disabled }]} /></View>;
    case "MobileStatus": return <mobile.MobileStatus title={tr("cardTitle")} description={tr("fieldDescription")} tone={tone} loading={state === "loading"}
      action={state === "danger" ? <mobile.MobileButton label={tr("modalSave")} onPress={() => {}} /> : undefined} style={mobileBox()} />;
    case "MobileStepper": return <mobile.MobileStepper label={tr("mobileStepperLabel")} incrementLabel={tr("mobileIncrease")}
      decrementLabel={tr("mobileDecrease")} defaultValue={3} min={0} max={5} disabled={disabled} invalid={invalid} style={mobileBox()} />;
    case "MobileSwitch": return <mobile.MobileSwitch label={tr("notifications")} description={tr("fieldDescription")} defaultChecked={state === "on"} disabled={disabled} />;
    case "MobileTag": return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(2) }}>
      <Each of={["Design", "Frontend", "Tokens"]}>{(name, index) => <mobile.MobileTag label={name()}
        size={index() === 2 ? "sm" : "md"} selected={state === "selected" && index() === 0} appearance="accent" disabled={disabled} onPress={() => {}} />}</Each>
    </View>;
    case "MobileTextField": return <View style={mobileBox()}><mobile.MobileTextField label={tr("searchLabel")}
      placeholder={tr("searchPlaceholder")} disabled={disabled} invalid={invalid} prefix={<Glyph paths={icons.search} size={20} tone="secondary" />} /></View>;
    case "MobileTextarea": return <View style={mobileBox()}><mobile.MobileTextarea label={tr("composerPlaceholder")}
      placeholder={tr("composerPlaceholder")} disabled={disabled} invalid={invalid} /></View>;
  }
}

function ScrimExample(props: { t: LabTranslate; visible: boolean }) {
  const visible = signal(props.visible);
  return <View style={{ ...mobileBox(), position: "relative", gap: space(3), padding: space(4), minHeight: 132,
    backgroundColor: token("color.surface.subtle"), borderRadius: size("radius.xl") }}>
    <mobile.MobileButton label={props.t("preview.scrim")} onPress={() => visible.set(true)} />
    <LabText role="body.sm">{props.t("preview.scrimHint")}</LabText>
    <mobile.MobileScrim open={visible()} label={label(props.t, "close")} onDismiss={() => visible.set(false)} />
  </View>;
}

function MobileConversation(props: { name: "MobileComposer" | "MobileMessage"; state: string; t: LabTranslate }) {
  const expanded = signal(props.state !== "collapsed");
  const text = signal("");
  const sent = signal<string[]>([]);
  const t = props.t;
  const tr = (key: string) => label(t, key);
  const send = () => { if (text().trim()) { sent.update(items => [...items, text().trim()]); text.set(""); } };
  return <mobile.MobileCard appearance="soft" style={mobileBox()}>
    <mobile.MobileMessage roleType="system"><LabText role="body.xs" tone="muted">{tr("session")}</LabText></mobile.MobileMessage>
    <mobile.MobileMessage roleType="user"><LabText role="body.sm">{t("design.contextUser")}</LabText></mobile.MobileMessage>
    <mobile.MobileMessage roleType="assistant"><LabText role="body.sm">{t("design.contextAssistant")}</LabText></mobile.MobileMessage>
    <If when={props.name === "MobileMessage"}><mobile.MobileMessage roleType={props.state === "user" || props.state === "system" ? props.state : "assistant"}>
      <LabText role="body.sm">{t("design.contextAfter")}</LabText></mobile.MobileMessage></If>
    <Each of={sent()}>{message => <mobile.MobileMessage roleType="user"><LabText role="body.sm">{message()}</LabText></mobile.MobileMessage>}</Each>
    <If when={props.name === "MobileComposer"}>
      <mobile.MobileComposer expanded={expanded()} leading={<mobile.MobileIconButton label={tr("add")} icon={plus} appearance="plain" onPress={() => expanded.set(true)} />}
        editor={<ComposerInput value={text()} accessibilityLabel={tr("composerLabel")} onChange={event => text.set(event.value)}
          onFocus={() => expanded.set(true)} placeholder={tr("composerPlaceholder")} multiline={expanded()} submitBehavior="submit" onSubmit={send}
          style={{ minWidth: 0, flex: 1, fontSize: size("type.body.sm.fontSize"), color: token("color.content.primary") }} />}
        startActions={<mobile.MobileButton label={t("detail.option.collapsed")} appearance="plain" onPress={() => expanded.set(false)} />}
        endActions={<mobile.MobileIconButton label={tr("composerSend")} appearance="plain" icon={up} disabled={!text().trim()} onPress={send} />} />
    </If>
  </mobile.MobileCard>;
}

type SheetName = "MobileActionSheet" | "MobileChoiceSheet" | "MobileConfirmSheet" | "MobileSheet" | "MobileSelect";
function SheetExample(props: { name: SheetName; state: string; t: LabTranslate }) {
  const tr = (key: string) => label(props.t, key);
  const open = signal(props.state === "open");
  const chosen = signal(props.name === "MobileSelect" ? "deepseek-v4-pro" : "standard");
  const name = signal("OpenBitFun");
  const description = signal("");
  const close = () => open.set(false);
  const items = ["minimal", "standard", "ultimate"].map(value => ({ value, disabled: props.state === "disabled" && value === "standard",
    label: tr("mode" + value[0]!.toUpperCase() + value.slice(1)) }));
  const title = tr(props.name === "MobileActionSheet" ? "session" : props.name === "MobileConfirmSheet" ? "confirmTitle"
    : props.name === "MobileChoiceSheet" ? "selectExecutionMode" : props.name === "MobileSelect" ? "mobileSelectLabel" : "modalTitle");
  const cancel = tr("modalCancel");
  if (props.name === "MobileSelect") return <View style={mobileBox()}><mobile.MobileSelect label={title} sheetTitle={title} cancelLabel={cancel}
    open={open()} onOpenChange={open.set} value={chosen()} onValueChange={chosen.set} disabled={props.state === "disabled"} invalid={props.state === "invalid"}
    description={props.state === "invalid" ? tr("inputError") : undefined}
    options={["deepseek-v4-pro", "deepseek-v4-flash"].map(value => ({ value, label: value }))} /></View>;
  return <View style={{ ...mobileBox(), alignItems: "center", gap: space(2) }}>
    <mobile.MobileButton label={tr("modalInteractionDemo")} onPress={() => open.set(true)} />
    <If when={props.name === "MobileSheet"}><mobile.MobileSheet title={title} open={open()} onClose={close}
      maxWidth={props.state === "narrow" ? 320 : props.state === "wide" ? 640 : undefined}
      footer={<mobile.MobileButton label={cancel} onPress={close} block />}>
      <mobile.MobileTextField label={tr("inputLabel")} value={name()} onValueChange={name.set} />
      <mobile.MobileTextarea label={tr("modalDescription")} value={description()} onValueChange={description.set} />
    </mobile.MobileSheet></If>
    <If when={props.name === "MobileActionSheet"}><mobile.MobileActionSheet title={title} open={open()} onClose={close} cancelLabel={cancel}
      actions={[{ id: "save", label: tr("modalSave"), disabled: props.state === "disabled", onPress: close },
        { id: "delete", label: tr("confirmDelete"), tone: props.state === "danger" ? "danger" : "neutral", onPress: close }]} /></If>
    <If when={props.name === "MobileChoiceSheet"}><mobile.MobileChoiceSheet title={title} open={open()} onClose={close}
      cancelLabel={cancel} value={chosen()} onValueChange={chosen.set} options={items} /></If>
    <If when={props.name === "MobileConfirmSheet"}><mobile.MobileConfirmSheet title={title} open={open()} onClose={close}
      cancelLabel={cancel} confirmLabel={tr("confirmDelete")} danger={props.state === "danger"} loading={props.state === "pending"} onConfirm={close} /></If>
  </View>;
}
