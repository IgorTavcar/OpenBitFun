import type { GlyphArtwork } from "@openbitfun/nsh-ui";
import { signal, View } from "nsh";
import { ActionCard, ActionItem, ActivityItem, Alert, Avatar, AvatarGroup, Button, Card, CardFooter, Checkbox, Disclosure, Empty,
  Field, FieldGroup, Glyph, IconButton, Input, KeyHint, LauncherButton, Listbox, LoadingState, NumberBadge, NumberInput, PageHeader,
  Radio, SearchField, Select, Spinner, StatusPill, Switch, Textarea, TextLabel, token } from "@openbitfun/nsh-ui";
import type { ComponentMeta } from "@openbitfun/nsh-ui/catalog";
import type { MessageKey } from "../src/i18n/messages";
import type { LabAppearance, LabTranslate } from "../src/nativeLabContract";
import imageSample from "./.nsh/lab-mark.png";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";
import { ReferenceWorkbench } from "./ReferenceWorkbench";
import { CatalogIcon } from "./IconReference";
import { checkGlyph, Code, compact, LabSwitch, rule } from "./SpecimenTools";

const plus = ["M12 5v14M5 12h14"];
const more = ["M5 12h.01M12 12h.01M19 12h.01"];
const eye = ["M2 12c2-4 5-6 10-6s8 2 10 6c-2 4-5 6-10 6s-8-2-10-6ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z"];
const info = ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 11v5m0-8h.01"];
const mic = ["M9 9V4a3 3 0 1 1 6 0v5a3 3 0 0 1-6 0Zm-4 0a7 7 0 1 0 14 0m-7 7v5m-4 0h8"];
const circle = ["M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z"];
const row = () => ({ minWidth: 0, flexDirection: "row" as const, alignItems: "center" as const, gap: space(2) });
const fieldSize = { width: "100%" as const, minWidth: 0, maxWidth: 380 };
const defaultItems = [{ value: "ask", title: "Ask" }, { value: "plan", title: "Plan" }, { value: "agent", title: "Agent", disabled: true }];
const buttonVariants = ["outline", "fill", "glass", "primary", "quiet", "annotation"] as const;
const tr = (t: LabTranslate, key: string) => t(`components.preview.${key}` as MessageKey);
const cardAlignments = { start: "flex-start", center: "center", end: "flex-end" } as const;
type CardAlignment = keyof typeof cardAlignments;
type FieldOptions = { orientation: "vertical" | "horizontal"; leading: boolean; trailing: boolean; help: boolean };

function viewState(state: string) {
  return {
    backgroundColor: state === "hover" ? token("color.action.neutral.surfaceHover") : state === "active" ? token("color.action.neutral.surfacePressed") : undefined,
    outlineWidth: state === "focus-visible" || state === "focus-within" ? 2 : 0,
    outlineColor: token("color.focus.ring"), outlineOffset: 2,
  };
}

export function CoreReference(props: { meta: ComponentMeta; nav: LabNavigationProps; appearance: LabAppearance }) {
  const t = props.nav.t;
  const name = props.meta.name;
  const iconButton = name === "IconButton";
  const examples = name === "ActivityItem" ? ["inline", "surface"] : iconButton ? buttonVariants : undefined;
  const align = signal<CardAlignment>("start");
  const orientation = signal<FieldOptions["orientation"]>("vertical");
  const leading = signal(false), trailing = signal(false), help = signal(false);
  const badge = signal("18");
  return <ReferenceWorkbench meta={props.meta} nav={props.nav} appearance={props.appearance}
    render={(state, interactive) => <CorePreview t={t} name={name} state={state} cardAlign={align()}
      fieldOptions={{ orientation: orientation(), leading: leading(), trailing: trailing(), help: help() }} badge={interactive ? badge() : undefined} />} variants={examples}
    renderVariant={variant => <CorePreview t={t} name={name} state="default" variant={variant} />}
    controls={name === "Card" ? <Select label={t("detail.alignment")} value={align()} onChange={align.set}
      items={(Object.keys(cardAlignments) as CardAlignment[]).map(value => {
        const key = `detail.option.${value}` as MessageKey;
        const label = t(key);
        return { value, title: label === key ? value : label };
      })} />
      : name === "Field" ? <View style={{ gap: space(3) }}>
        <Select label={t("detail.orientation")} value={orientation()} onChange={orientation.set}
          items={[{ value: "vertical", title: t("detail.option.vertical") }, { value: "horizontal", title: t("detail.option.horizontal") }]} />
        <LabSwitch label={t("detail.showLabelAction")} value={help()} onChange={help.set} showLabel />
        <LabSwitch label={t("detail.showLeadingControl")} value={leading()} onChange={leading.set} showLabel />
        <LabSwitch label={t("detail.showTrailingAction")} value={trailing()} onChange={trailing.set} showLabel />
      </View> : name === "NumberBadge" ? <Field label="value" value={badge()} onChange={badge.set} /> : undefined}
    extra={name === "Disclosure" ? <View style={{ gap: space(3) }}>
      <LabText role="heading.section" heading={2}>{t("preview.nativeDisclosure")}</LabText><CorePreview t={t} name="Disclosure" state="closed" />
    </View> : undefined}
    code={name === "NumberBadge" ? `import { NumberBadge } from "@openbitfun/nsh-ui";\n\n<NumberBadge value={${JSON.stringify(badge())}} />` : `import { ${name} } from "@openbitfun/nsh-ui";\n\n<${name} {...props} />`} />;
}

export function CorePreview(props: { t: LabTranslate; name: string; state: string; variant?: string; cardAlign?: CardAlignment; fieldOptions?: FieldOptions; badge?: string }) {
  const state = props.state;
  const t = props.t;
  const text = (key: string) => tr(t, key);
  const disabled = state === "disabled";
  const invalid = state === "invalid";
  const checked = signal(state === "checked");
  const mixed = signal(state === "indeterminate");
  const open = signal(state === "open");
  const value = signal(["Field", "Textarea"].includes(props.name) ? text("fieldValue") : state === "default" ? "" : "OpenBitFun");
  const mode = signal("ask");
  const number = signal<number | null>(props.name === "NumberBadge" ? 8 : 3);
  const selected = signal(state === "multiple" ? ["ask", "plan"] : state === "selected-option" ? ["ask"] : []);
  const describe = (message = text("fieldDescription")) => <LabText role="body.sm" tone="secondary">{message}</LabText>;
  const control = (paths: GlyphArtwork, label: string, onPress = () => {}) => <IconButton label={label} paths={paths} onPress={onPress} size={28} disabled={disabled} />;
  const inputPaint = () => ({ ...fieldSize, minHeight: size("control.height.md"),
    borderColor: state === "hover" ? token("color.field.borderActive") : undefined, ...viewState(state) });
  switch (props.name) {
    case "ActionCard": case "ActionItem": case "ActivityItem":
      return <ActionExample t={t} name={props.name} state={state} appearance={props.variant} />;
    case "Alert": {
      const tone = state === "error" ? "danger" : state === "warning" || state === "success" ? state : "info";
      return <Alert title={text("notifications")} message={text("fieldDescription")} tone={tone} style={fieldSize}
        icon={<Glyph paths={tone === "success" ? checkGlyph : info} size={16} tone={tone} />} />;
    }
    case "Avatar": return <AvatarGroup overlap={state === "grouped" ? 6 : 0}>
      <Each of={state === "grouped" ? ["OF", "UI", "+2"] : ["OF"]}>{label => <Avatar size={36} label={label()} src={state === "image" ? imageSample : undefined}>
        <LabText role="label.sm">{label()}</LabText>
      </Avatar>}</Each>
    </AvatarGroup>;
    case "Card": return <CardSample t={t} state={state} alignment={props.cardAlign ?? "start"} />;
    case "Checkbox": return <Checkbox checked={checked()} indeterminate={mixed()} disabled={disabled} invalid={invalid} label={text("notifications")}
      onCheckedChange={next => { checked.set(next); mixed.set(false); }} style={{ ...viewState(state), padding: space(1) }} />;
    case "Radio": return <Radio label={text("notifications")} checked={checked()} disabled={disabled} invalid={invalid}
      style={{ ...viewState(state), padding: space(1) }} onCheckedChange={checked.set} />;
    case "Disclosure": return <Disclosure label={text("appearance")} open={open()} disabled={disabled} onChange={open.set}
      triggerStyle={{ ...viewState(state), paddingHorizontal: space(2) }} style={{ ...fieldSize, padding: space(2) }}>
      {describe(text("appearanceDescription"))}
    </Disclosure>;
    case "Empty": return <Empty title={state === "default" ? undefined : text("cardTitle")} description={text("cardDescription")}
      actions={state === "with-actions" ? <Button label={text("add")} variant="fill" onPress={() => {}} style={{ alignSelf: "center" }} /> : undefined}
      style={fieldSize} />;
    case "Field": return <FieldSample t={t} state={state} options={props.fieldOptions} />;
    case "FieldGroup": return <FieldGroup title={text("modalSectionTitle")} description={text("fieldDescription")} style={fieldSize}>
      <Field label={text("modalProviderName")} value={value() || "OpenBitFun"} onChange={value.set} />
      <Field label={text("modalDescription")} value={mode() === "ask" ? "" : mode()} onChange={mode.set} />
    </FieldGroup>;
    case "IconButton": return <IconButton label={text("searchLabel")} paths={icons.search} size="md"
      variant={props.variant as typeof buttonVariants[number] ?? "outline"} loading={state === "loading"}
      disabled={disabled} onPress={() => {}} style={viewState(state)} />;
    case "Input": return <Input label={text("inputLabel")} placeholder={text("inputPlaceholder")} value={value()} onValueChange={value.set}
      readonly={state === "read-only"} invalid={invalid} disabled={disabled} suffix={<Glyph paths={eye} size={16} tone="muted" />} style={inputPaint()} />;
    case "KeyHint": return <View style={[row(), { flexWrap: "wrap" }]}><KeyHint label="⌘ K" /><KeyHint label="Ctrl + Shift + P" /><KeyHint label="Esc" /></View>;
    case "LauncherButton": return <LauncherButton label="Hello" disabled={disabled}
      leading={<Glyph paths={mic} size={14} />} onPress={() => {}} />;
    case "Listbox": return <Listbox label="Mode" multiple={state === "multiple"} value={selected()} onValueChange={selected.set}
      options={defaultItems.map(item => ({ value: item.value, label: item.title, disabled: item.disabled || state === "disabled-option" && item.value === "ask" }))}
      style={[rule(), { ...fieldSize, maxWidth: 300, maxHeight: 160, borderRadius: size("radius.md") }]} />;
    case "LoadingState": return <LoadingState size={18} label={state === "with-label" ? t("components.preview.flowChat.running") : text("loading")} />;
    case "Spinner": return <Spinner size={18} label={text("loading")} variant={state === "bars" ? "bars" : "logo"} active={state !== "static"} />;
    case "NumberBadge": return <If when={props.badge !== undefined} else={<View style={row()}>
      <Each of={["0", "8", "128", "99+"]}>{count => <NumberBadge value={count()} />}</Each></View>}>
      <NumberBadge value={props.badge ?? ""} />
    </If>;
    case "NumberInput": return <NumberInput value={number()} min={0} max={99} step={1} onValueChange={number.set}
      label={text("inputLabel")} disabled={disabled} invalid={invalid} style={[inputPaint(), { maxWidth: 170 }]} />;
    case "PageHeader": return <PageHeader title={text("appearance")} description={text("appearanceDescription")} level={2}
      leading={<Glyph paths={icons.settings} size={20} tone="secondary" />} action={control(icons.close, text("close"))} style={fieldSize} />;
    case "SearchField": return <SearchField label={text("searchLabel")} placeholder={text("searchPlaceholder")} value={value()} onValueChange={value.set}
      disabled={disabled} invalid={invalid} readonly={state === "read-only"} style={inputPaint()} clearLabel={t("design.clear")} shortcut="⌘ K" />;
    case "Select": return <Select items={defaultItems} label="Mode" value={mode()} onChange={mode.set} disabled={disabled} invalid={invalid}
      defaultOpen={state === "open"} prefix={<Glyph paths={circle} size={13} tone="secondary" />} style={[fieldSize, { maxWidth: 220 }]} />;
    case "StatusPill": {
      const tone = state === "success" || state === "warning" || state === "info" || state === "danger" ? state : "neutral";
      const stateKey = `preview.state.${state}` as MessageKey;
      const value = t(stateKey);
      return <StatusPill label={value === stateKey ? state : value} tone={tone}
        leading={<Glyph paths={circle} size={12} tone={state === "accent" ? "accent" : tone === "neutral" ? "muted" : tone} />} />;
    }
    case "Switch": return <Switch label={text("notifications")} value={checked() || state === "on" && !open()}
      onChange={next => { checked.set(next); open.set(true); }} disabled={disabled} />;
    case "Textarea": return <Field label={text("inputLabel")} description={text("fieldDescription")} style={fieldSize}>
      <Textarea testID="textarea-preview-input" label={text("inputLabel")} invalid={invalid} disabled={disabled} maxLength={200} value={value()}
        onValueChange={value.set} style={inputPaint()} showCount hint={invalid ? text("inputError") : undefined} />
    </Field>;
  }
}

function CardSample(props: { t: LabTranslate; state: string; alignment: CardAlignment }) {
  const text = (key: string) => tr(props.t, key);
  const align = () => cardAlignments[props.alignment];
  const media = props.state === "media";
  const subtle = props.state === "subtle";
  return <Card appearance={subtle ? "subtle" : "raised"} style={{ ...fieldSize, maxWidth: subtle ? 320 : 620,
    padding: media ? 0 : space(subtle ? 3 : 4), overflow: "hidden" }}>
    <If when={media}><View style={{ height: 120, alignItems: "center", justifyContent: "center", backgroundColor: token("color.surface.subtle") }}>
      <CatalogIcon name="device-mac" size={40} tint={token("color.content.secondary")} />
    </View></If>
    <View style={{ ...row(), padding: media ? space(3) : undefined }}>
      <If when={subtle}><Glyph paths={icons.terminal} size={20} tone="secondary" /></If>
      <View style={{ flex: 1, minWidth: 0, alignItems: align(), gap: space(1) }}>
        <LabText role="heading.card" heading={3}>{text(media ? "cardMediaTitle" : subtle ? "session" : "cardTitle")}</LabText>
        <LabText role="body.sm" tone="secondary">{text(media ? "cardMediaDescription" : subtle ? "activityDescription" : "cardDescription")}</LabText>
      </View>
      <If when={subtle}><IconButton label={text("more")} paths={more} size={24} onPress={() => {}} /></If>
    </View>
    <If when={!subtle && !media}>
      <View style={{ ...row(), flexWrap: "wrap" }}>
        <Each of={["menuItemOne", "menuItemTwo", "settings"]}>{item => <Card appearance="subtle" style={{ ...row(), flexGrow: 1, padding: space(3), borderRadius: size("radius.sm") }}>
          <KeyHint label="⌘" /><LabText role="label.sm">{text(item())}</LabText>
        </Card>}</Each>
      </View>
      <CardFooter><Button label={text("settings")} size="sm" onPress={() => {}} /></CardFooter>
    </If>
  </Card>;
}

function FieldSample(props: { t: LabTranslate; state: string; options?: FieldOptions }) {
  const text = (key: string) => tr(props.t, key);
  const value = signal(text("fieldValue"));
  const show = signal(false), enabled = signal(false);
  const horizontal = () => props.options?.orientation === "horizontal" && !compact();
  const invalid = props.state === "invalid";
  return <Field label={text("appearance")} description={text("fieldDescription")} required
    orientation={horizontal() ? "horizontal" : "vertical"} error={invalid ? text("inputError") : undefined}
    style={{ ...fieldSize, maxWidth: 620 }}
    labelAction={props.options?.help ? <Button label={text("fieldHelp")} tooltip={text("fieldDescription")} size="xs" variant="quiet"
      expanded={show()} onPress={() => show.set(!show())}><Glyph paths={info} size={14} tone="muted" /></Button> : undefined}>
    <View style={row()}>
      <If when={props.options?.leading}><Switch accessibilityLabel={text("notifications")} value={enabled()} onChange={enabled.set} /></If>
      <Input label={text("appearance")} value={value()} onValueChange={value.set} invalid={invalid} style={{ flex: 1 }}
        suffix={<Glyph paths={icons.chevronDown} size={15} tone="muted" />} />
      <If when={props.options?.trailing}><IconButton label={text("more")} paths={more} size={24} onPress={() => {}} /></If>
    </View>
    <If when={show() && props.options?.help}><LabText role="body.xs" tone="muted">{text("appearanceDescription")}</LabText></If>
  </Field>;
}

function ActionExample(props: { t: LabTranslate; name: string; state: string; appearance?: string }) {
  const trl = (key: string) => tr(props.t, key);
  const disabled = props.state === "disabled";
  const selected = props.state === "selected";
  const tone = props.state === "danger" ? "danger" as const : "neutral" as const;
  const action = (paths: GlyphArtwork, label: string) => <IconButton label={label} paths={paths} size={26} onPress={() => {}} disabled={disabled} />;
  if (props.name === "ActionCard") return <ActionCard label={trl("actionCardTitle")} description={trl("actionCardDescription")}
    leading={<Glyph paths={icons.chat} size={18} tone="secondary" />} actions={action(more, trl("more"))}
    selected={selected} disabled={disabled} tone={tone} onPress={() => {}} style={[fieldSize, viewState(props.state)]} />;
  if (props.name === "ActivityItem") {
    const inline = props.appearance === "inline";
    return <ActivityItem title={trl(inline ? "activityStatus" : "activityAction")} description={inline ? undefined : trl("activityDescription")}
      leading={<Glyph paths={inline ? checkGlyph : icons.terminal} size={18} tone="secondary" />}
      status={inline ? undefined : <Code>{trl("activityDetail")}</Code>} selected={selected}
      actions={inline ? undefined : <>{action(icons.file, trl("activityCopy"))}{action(icons.download, trl("activityDownload"))}{action(icons.external, trl("activityOpen"))}</>}
      style={[fieldSize, viewState(props.state)]} onPress={disabled ? undefined : () => {}} />;
  }
  return <ActionItem label={trl("session")} leading={<Glyph paths={icons.chat} size={18} tone="secondary" />}
    endContent={<Code>12</Code>} shortcut={<KeyHint label="K" />} actions={<>{action(plus, trl("add"))}{action(more, trl("more"))}</>}
    selected={selected} disabled={disabled} tone={tone} onPress={() => {}} style={[fieldSize, viewState(props.state)]} />;
}
