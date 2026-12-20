import { computed, Scroll, signal, View, windowSize, type JSX } from "nsh";
import { Button, Checkbox, Disclosure, Field, Glyph, IconButton, Modal, NumberInput, Select, SelectionPopover, token } from "@openbitfun/nsh-ui";
import type { LabTranslate } from "../src/nativeLabContract";
import { icons, LabText, size, space } from "./chrome";
import { compact, LabSwitch, rule } from "./SpecimenTools";

const line = () => ({ flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: space(2) });
const providerNarrow = () => windowSize().width <= 680;
const closeIcon = icons.close;

export function PatternCard(props: { children: JSX.Element; label?: string; subtle?: boolean }) {
  return <View role={props.label ? "region" : undefined} accessibilityLabel={props.label} style={[rule(), {
    minWidth: 0, gap: space(5), padding: space(4), borderRadius: size("radius.lg"),
    backgroundColor: token(props.subtle ? "color.surface.subtle" : "color.surface.raised"),
  }]}>{props.children}</View>;
}

export function FormGroup(props: { children: JSX.Element; name?: string }) {
  return <View role={props.name ? "group" : undefined} accessibilityLabel={props.name} style={{
    backgroundColor: token("color.surface.subtle"), borderRadius: size("radius.md"), overflow: "hidden",
  }}>{props.children}</View>;
}

export function FormRow(props: { label: string; hint?: string; children: JSX.Element; vertical?: boolean; first?: boolean; labelWidth?: number }) {
  const stacked = () => props.vertical || providerNarrow();
  return <View style={{ flexDirection: stacked() ? "column" : "row", alignItems: stacked() ? "stretch" : "center", minWidth: 0,
    padding: space(3), gap: space(3), borderTopWidth: props.first ? 0 : 1, borderColor: token("color.border.subtle") }}>
    <View style={{ width: stacked() ? undefined : props.labelWidth ?? 176, minWidth: 0, gap: space(1) }}>
      <LabText role="label.md">{props.label}</LabText><If when={props.hint}>{hint => <LabText role="body.xs" tone="secondary">{hint()}</LabText>}</If>
    </View>
    <View style={{ minWidth: 0, flex: stacked() ? undefined : 1 }}>{props.children}</View>
  </View>;
}

export function PatternHeading(props: { title: string; description?: string; level?: number }) {
  return <View style={{ gap: space(2), minWidth: 0 }}>
    <LabText role="heading.panel" heading={props.level ?? 3}>{props.title}</LabText>
    <If when={props.description}>{text => <LabText role="body.sm" tone="secondary">{text()}</LabText>}</If>
  </View>;
}

function FormSwitch(props: { label: string; initial?: boolean }) {
  const value = signal(props.initial ?? false);
  return <LabSwitch value={value()} onChange={value.set} label={props.label} />;
}

export function FormDisclosure(props: { label: string; children: JSX.Element; initial?: boolean }) {
  const visible = signal(props.initial ?? false);
  return <Disclosure label={props.label} open={visible()} onChange={visible.set}>{props.children}</Disclosure>;
}

function ModelControl(props: { t: LabTranslate; name: string; open: boolean; onRemove: () => void }) {
  const open = signal(props.open);
  const category = signal("general");
  const preset = signal("auto");
  const contextWindow = signal<number | null>(131072);
  const t = props.t;
  return <View style={{ backgroundColor: token("color.surface.subtle"), borderRadius: size("radius.md"), padding: space(3) }}>
    <View style={{ position: "absolute", right: space(3), top: space(3), zIndex: 1 }}>
      <IconButton label={t("patterns.provider.remove") + ": " + props.name} paths={closeIcon} size={size("control.iconButton.standardSize")} onPress={props.onRemove} />
    </View>
    <Disclosure label={props.name} open={open()} onChange={open.set} triggerStyle={{ paddingRight: space(8) }}>
      <View style={{ gap: space(3), paddingTop: space(2) }}>
        <LabText role="body.sm" tone="secondary">{t("components.preview.modalModelSummary")}</LabText>
        <FormGroup>
          <FormRow first label={t("patterns.provider.category")}>
            <Select compact label={t("patterns.provider.category")} value={category()} onChange={category.set}
              items={[{ value: "general", title: t("patterns.provider.general") }, { value: "vision", title: t("patterns.provider.vision") }]} />
          </FormRow>
          <FormRow label={t("patterns.provider.context")}>
            <NumberInput value={contextWindow()} onValueChange={contextWindow.set} min={1024} step={1024}
              label={t("patterns.provider.context")} style={{ minHeight: size("control.height.md") }} />
          </FormRow>
          <FormRow label={t("patterns.provider.reasoning")}><FormSwitch label={t("patterns.provider.reasoning")} initial /></FormRow>
        </FormGroup>
        <PatternCard>
          <PatternHeading title={t("patterns.provider.preset")} description={t("patterns.provider.presetDescription")} level={4} />
          <Select compact label={t("patterns.provider.preset")} value={preset()} onChange={preset.set}
            items={[{ value: "auto", title: t("patterns.provider.auto") }, { value: "high", title: t("patterns.provider.high") }]} />
        </PatternCard>
      </View>
    </Disclosure>
  </View>;
}

const builtInModels = [
  { id: "glm-5.2", name: "GLM 5.2", group: "patterns.provider.presets" },
  { id: "glm-4.7", name: "GLM 4.7", group: "patterns.provider.presets" },
  { id: "glm-4.6v", name: "GLM 4.6V", group: "patterns.provider.vision" },
] as const;

function ModelPicker(props: { t: LabTranslate; models: readonly string[]; change: (names: string[]) => void }) {
  const open = signal(false);
  const query = signal("");
  const t = props.t;
  const title = () => t("components.preview.modalSelectModels");
  const find = () => query().trim().toLowerCase();
  const visible = computed(() => builtInModels.filter(item => `${item.name} ${item.id}`.toLowerCase().includes(find())));
  const add = (value: string) => { const name = value.trim(); if (name && !props.models.includes(name)) props.change([...props.models, name]); query.set(""); };
  const remove = (id: string) => props.change(props.models.filter(model => model !== id));
  return <View style={[rule(), { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(1), minHeight: size("control.height.md"),
    backgroundColor: token("color.field.background"), borderRadius: size("radius.md"), padding: space(1) }]}>
    <Each of={props.models}>{model => <Button variant="soft" size="sm" label={t("patterns.provider.remove") + ": " + model()}
      onPress={() => remove(model())} style={{ minHeight: 24 }}><LabText role="label.sm">{model()}</LabText><Glyph paths={closeIcon} size={12} /></Button>}</Each>
    <SelectionPopover accessibilityLabel={title()} open={open()} onOpenChange={event => { open.set(event.open); if (!event.open) query.set(""); }}
      placement="bottom" align="start" trigger={<Button label={title()} size="sm" variant="quiet" onPress={() => open.set(true)} expanded={open()}>
        <If when={!props.models.length}><LabText role="label.sm">{title()}</LabText></If><Glyph paths={icons.chevronDown} size={14} />
      </Button>} popupStyle={{ width: 264, maxWidth: "100%", borderRadius: size("radius.md") }}>
      <Field label={title()} placeholder={t("patterns.provider.custom")} value={query()} onChange={query.set} onSubmit={() => add(query())} autoFocus />
      <Scroll style={{ maxHeight: 190 }}>
        <Each of={["patterns.provider.presets", "patterns.provider.vision"] as const}>{group =>
          <If when={visible().some(item => item.group === group())}>
            <View style={{ padding: space(2), gap: space(1) }}><LabText role="body.xs" tone="muted">{t(group())}</LabText>
              <Each of={visible().filter(item => item.group === group())}>{option => <Checkbox label={option().name}
                checked={props.models.includes(option().id)} onCheckedChange={checked => checked ? add(option().id) : remove(option().id)}
                style={[line(), { minHeight: 30 }]} />}</Each>
            </View>
          </If>}</Each>
      </Scroll>
      <If when={query().trim() && !visible().length}><Button label={t("patterns.provider.add")} size="sm" onPress={() => add(query())} /></If>
    </SelectionPopover>
    <If when={props.models.length > 0}><IconButton label={t("design.clear")} paths={closeIcon} size={24} onPress={() => props.change([])} /></If>
  </View>;
}

function ProviderFields(props: { t: LabTranslate }) {
  const t = props.t;
  const name = signal("Z.ai");
  const key = signal("");
  const url = signal("https://api.example.com/v1");
  const format = signal("openai");
  const models = signal(["glm-5.2", "glm-4.7"]);
  const custom = signal("");
  const headers = signal('{\n  "X-Client": "OpenBitFun"\n}');
  function add() {
    const value = custom().trim();
    if (value && !models().includes(value)) models.update(items => [...items, value]);
    custom.set("");
  }
  return <View style={{ gap: space(4) }}>
    <FormGroup>
      <FormRow first label={t("components.preview.modalProviderName")}><Field label={t("components.preview.modalProviderName")} value={name()} onChange={name.set} /></FormRow>
      <FormRow label={t("components.preview.modalApiKey")}><Field label={t("components.preview.modalApiKey")} value={key()} onChange={key.set} masked placeholder="sk-…" /></FormRow>
      <FormRow label={t("components.preview.modalApiUrl")}><Field label={t("components.preview.modalApiUrl")} value={url()} onChange={url.set} keyboardType="url" /></FormRow>
      <FormRow label={t("components.preview.modalRequestFormat")}><Select label={t("components.preview.modalRequestFormat")} value={format()} onChange={format.set}
        items={[{ value: "openai", title: "OpenAI" }, { value: "anthropic", title: "Anthropic" }]} /></FormRow>
      <FormRow label={t("components.preview.modalSelectModels")}><ModelPicker t={t} models={models()} change={models.set} /></FormRow>
    </FormGroup>
    <View style={line()}><Field label={t("patterns.provider.custom")} placeholder={t("patterns.provider.custom")} style={{ flex: 1 }}
      value={custom()} onChange={custom.set} onSubmit={add} />
      <Button label={t("patterns.provider.add")} disabled={!custom().trim()} onPress={add} />
    </View>
    <Each of={models()}>{(model, index) => <ModelControl t={t} name={model()} open={index() === 0}
      onRemove={() => models.update(items => items.filter(item => item !== model()))} />}</Each>
    <FormDisclosure label={t("patterns.provider.advanced")}>
      <FormRow first vertical label={t("patterns.provider.headers")}><Field label={t("patterns.provider.headers")} value={headers()}
        onChange={headers.set} multiline style={{ minHeight: 88 }} /></FormRow>
    </FormDisclosure>
  </View>;
}

function ModalActions(props: { t: LabTranslate; cancel: () => void; save: () => void; saveLabel?: string; disabled?: boolean }) {
  return <View style={[line(), { justifyContent: "flex-end" }]}>
    <Button label={props.t("components.preview.modalCancel")} variant="soft" size="sm" onPress={props.cancel} />
    <Button label={props.saveLabel ?? props.t("components.preview.modalSave")} variant="primary" size="sm" disabled={props.disabled} onPress={props.save} />
  </View>;
}

export function ProviderConfiguration(props: { t: LabTranslate }) {
  const t = props.t;
  const open = signal(false);
  const revision = signal(0);
  const saved = signal(false);
  const close = () => open.set(false);
  function save() { saved.set(true); close(); }
  return <View style={{ gap: space(4) }}>
    <Button label={t("components.preview.modalInteractionDemo")} size="sm" onPress={() => open.set(true)} />
    <PatternCard>
      <PatternHeading title={t("components.preview.modalTitle")} />
      <Each of={[revision()]}>{() => <ProviderFields t={t} />}</Each>
      <ModalActions t={t} cancel={() => { revision.update(value => value + 1); saved.set(false); }} save={save} />
    </PatternCard>
    <Modal label={t("components.preview.modalTitle")} open={open()} onClose={close} style={{ width: 760, maxWidth: "94%", maxHeight: "90%" }}>
      <View style={[line(), { justifyContent: "space-between" }]}>
        <PatternHeading title={t("components.preview.modalTitle")} />
        <IconButton label={t("components.preview.close")} paths={closeIcon} onPress={close} />
      </View>
      <Scroll style={{ flexShrink: 1, minHeight: 0, maxHeight: Math.min(620, windowSize().height * 0.68) }}><ProviderFields t={t} /></Scroll>
      <ModalActions t={t} cancel={close} save={save} />
    </Modal>
    <View accessibilityLiveRegion="polite"><LabText role="body.sm" tone="secondary">{t(saved() ? "patterns.provider.saved" : "patterns.provider.previewOnly")}</LabText></View>
    <WorkspaceConfiguration t={t} />
  </View>;
}

function WorkspaceConfiguration(props: { t: LabTranslate }) {
  const t = props.t;
  const open = signal(false);
  const name = signal("");
  const parent = signal("/workspaces");
  const saved = signal("");
  const joined = () => name().trim() ? `${parent()}/${name().trim()}` : "";
  const title = () => t("patterns.actions.newProject");
  const close = () => open.set(false);
  function save() { if (joined()) { saved.set(joined()); close(); } }
  return <View style={{ gap: space(3) }}>
    <Button label={title()} size="sm" onPress={() => open.set(true)} />
    <Modal label={title()} open={open()} onClose={close} style={{ width: 470, maxWidth: "94%" }}>
      <View style={[line(), { justifyContent: "space-between" }]}><PatternHeading title={title()} />
        <IconButton label={t("components.preview.close")} paths={closeIcon} onPress={close} /></View>
      <FormGroup>
        <FormRow first vertical label={t("patterns.workspace.parent")}><Select compact label={t("patterns.workspace.parent")}
          value={parent()} onChange={parent.set} items={[{ value: "/workspaces", title: "/workspaces" },
            { value: "/workspaces/design-system/long-parent-directory", title: "/workspaces/design-system/long-parent-directory" }]} /></FormRow>
        <FormRow vertical label={t("patterns.workspace.name")}><Field label={t("patterns.workspace.name")} value={name()} onChange={name.set} onSubmit={save} autoFocus /></FormRow>
        <If when={joined()}><FormRow vertical label={t("patterns.workspace.fullPath")}><LabText role="code.sm">{joined()}</LabText></FormRow></If>
      </FormGroup>
      <ModalActions t={t} cancel={close} save={save} saveLabel={title()} disabled={!joined()} />
    </Modal>
    <If when={saved()}><View accessibilityLiveRegion="polite"><LabText role="code.sm">{saved()}</LabText></View></If>
  </View>;
}
