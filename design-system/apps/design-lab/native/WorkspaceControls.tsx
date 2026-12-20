import { signal, View, type ViewRef } from "nsh";
import { Button, CalendarCell, CalendarGrid, CalendarHeatmap, CalendarHeatmapLegend, ConversationGreeting, DropdownMenu, FieldChoiceRow, FormSection, IconCircleButton,
  InlineConfirmBar, InlineDeleteConfirm, ModalDialog, SearchInput, SearchResultRow, SelectDropdown, SelectTrigger, StatusDot, TextField, TextLabel,
  ToastHost, TooltipBubble, TurnNotice, UnderlineTabs, WelcomeGreeting, WorkbenchCanvas, WorkbenchTitleBar,
  pushToast, token, workbenchLayout } from "@openbitfun/nsh-ui";
import type { LabTranslate } from "../src/nativeLabContract";
import { space } from "./chrome";

const sampleNames = ["CalendarCell", "CalendarGrid", "CalendarHeatmap", "CalendarHeatmapLegend", "DropdownMenu", "FieldChoiceRow", "IconCircleButton", "InlineConfirmBar",
  "InlineDeleteConfirm", "ModalDialog", "SearchInput", "SearchResultRow", "SelectDropdown", "SelectTrigger", "StatusDot", "TextField", "ToastHost",
  "TooltipBubble", "TurnNotice", "UnderlineTabs", "WelcomeGreeting", "ConversationGreeting", "WorkbenchCanvas", "WorkbenchTitleBar"] as const;
type SampleName = typeof sampleNames[number];

export function hasWorkspaceControlSample(name: string): name is SampleName {
  return sampleNames.some(sample => sample === name);
}

export function WorkspaceControlSample(props: { name: SampleName; t: LabTranslate }) {
  const open = signal(false);
  const value = signal("");
  const anchor = signal<ViewRef | null>(null);
  const t = props.t;
  const inputLabel = t("components.preview.inputLabel");
  const searchLabel = t("components.preview.searchLabel");
  const searchPlaceholder = t("components.preview.searchPlaceholder");
  const clearLabel = t("design.clear");
  const close = t("components.preview.close");
  const appearance = t("components.preview.appearance");
  const notifications = t("components.preview.notifications");
  const description = t("components.preview.fieldDescription");
  const items = [{ value: "appearance", label: appearance }, { value: "notifications", label: notifications }];
  const heatmapColors = () => ["color.surface.tertiary", "color.status.info.surface", "color.accent.borderSubtle",
    "color.accent.hover", "color.accent.default"].map(name => token(name));
  switch (props.name) {
    case "CalendarCell":
      return <View style={{ gap: space(2) }}>
        <CalendarCell date={{ value: "2026-12-07", placeholder: inputLabel }} />
        <CalendarCell agenda={{ time: "09:00–10:00", title: appearance, description }} />
      </View>;
    case "CalendarGrid":
      return <CalendarGrid columns={3}>
        {["7", "8", "9"].map(day => <CalendarCell label={day}><TextLabel>{day}</TextLabel></CalendarCell>)}
      </CalendarGrid>;
    case "CalendarHeatmap":
      return <CalendarHeatmap compact label={t("components.preview.activityHeatmap")} weekCount={8}
        cells={Array.from({ length: 56 }, (_, index) => ({ week: Math.floor(index / 7), weekday: index % 7, level: index % 5 }))}
        weekdays={["1", "", "3", "", "5", "", ""]} colors={heatmapColors()} />;
    case "CalendarHeatmapLegend":
      return <CalendarHeatmapLegend compact colors={heatmapColors()}
        start={t("components.preview.activityLess")} end={t("components.preview.activityMore")} />;
    case "FieldChoiceRow":
      return <FormSection flush>
        <FieldChoiceRow label={appearance} description={description} icon="settings"
          selected={value() !== "notifications"} onPress={() => value.set("appearance")} />
        <FieldChoiceRow label={notifications} icon="bell" divider
          selected={value() === "notifications"} onPress={() => value.set("notifications")} />
      </FormSection>;
    case "DropdownMenu":
      return <View style={{ alignItems: "flex-start", gap: space(2) }}>
        <Button label={appearance} buttonRef={anchor.set} onPress={() => open.set(true)} />
        <DropdownMenu open={open()} anchor={anchor()} onClose={() => open.set(false)}
          confirmationLabels={{ cancel: close, confirm: appearance }}
          items={items.map(item => ({ id: item.value, label: item.label, active: value() === item.value,
            onSelect: () => value.set(item.value) }))} />
      </View>;
    case "IconCircleButton":
      return <IconCircleButton icon={value() ? "check" : "arrow-up"} variant="primary"
        accessibilityLabel={appearance} onPress={() => value.set(value() ? "" : appearance)} />;
    case "InlineConfirmBar":
      return <If when={!open()} else={<Button label={appearance} onPress={() => open.set(false)} />}>
        <InlineConfirmBar message={description} confirmLabel={appearance} cancelLabel={close}
          onConfirm={() => open.set(true)} onCancel={() => open.set(true)} />
      </If>;
    case "InlineDeleteConfirm":
      return <InlineDeleteConfirm label={value() || clearLabel} icon="trash" confirmLabel={clearLabel} cancelLabel={close}
        onConfirm={() => value.set(notifications)} />;
    case "ModalDialog":
      return <View style={{ alignItems: "flex-start" }}>
        <Button label={appearance} onPress={() => open.set(true)} />
        <ModalDialog title={appearance} subtitle={description} open={open()} onClose={() => open.set(false)}
          keepsInputOnClose footer={<Button label={close} onPress={() => open.set(false)} />}>
          <TextField value={value()} onChange={value.set} clearLabel={clearLabel} label={inputLabel} />
        </ModalDialog>
      </View>;
    case "SearchInput":
      return <SearchInput searchLabel={searchLabel} searchPlaceholder={searchPlaceholder} value={value()}
        clearLabel={clearLabel} onChange={value.set} shortcut="Ctrl+K" style={{ width: "100%", maxWidth: 360 }} />;
    case "SearchResultRow":
      return <View role="listbox">
        <SearchResultRow label={appearance} description={description} icon="settings"
          selected={value() !== "notifications"} onPress={() => value.set("appearance")} />
        <SearchResultRow label={notifications} icon="bell"
          selected={value() === "notifications"} onPress={() => value.set("notifications")} />
      </View>;
    case "SelectDropdown":
      return <SelectDropdown value={value()} options={items} onChange={value.set}
        labels={{ selection: inputLabel, filter: searchLabel, filterPlaceholder: searchPlaceholder, empty: description }}
        searchable />;
    case "SelectTrigger":
      return <View style={{ alignItems: "flex-start" }}>
        <SelectTrigger raised label={items.find(item => item.value === value())?.label ?? inputLabel}
          leadingIcon="laptop" triggerRef={anchor.set} onPress={() => open.update(current => !current)}
          open={open()} />
        <DropdownMenu open={open()} anchor={anchor()} onClose={() => open.set(false)}
          confirmationLabels={{ cancel: close, confirm: appearance }}
          items={items.map(item => ({ id: item.value, label: item.label, active: value() === item.value,
            onSelect: () => value.set(item.value) }))} />
      </View>;
    case "StatusDot":
      return <View style={{ flexDirection: "row", alignItems: "center", gap: space(3) }}>
        <StatusDot size={10} /><StatusDot size={10} variant="ring" /><StatusDot size={10} variant="half" />
      </View>;
    case "TextField":
      return <TextField label={inputLabel} value={value()} onChange={value.set} clearable clearLabel={clearLabel}
        style={{ width: "100%", maxWidth: 360 }} />;
    case "ToastHost":
      return <View style={{ alignItems: "flex-start" }}>
        <Button label={notifications} onPress={() => pushToast(description, "success")} />
        <ToastHost />
      </View>;
    case "TooltipBubble":
      return <Button label={value() || searchLabel} tooltip={<TooltipBubble text={searchPlaceholder} shortcut="Ctrl+K" />}
        onPress={() => value.set(searchPlaceholder)} />;
    case "TurnNotice":
      return <If when={!open()} else={<Button label={notifications} onPress={() => open.set(false)} />}>
        <TurnNotice title={t("components.preview.inputError")} tone="danger"
          actions={<Button label={close} variant="fill" size="sm" pill={false}
            style={{ height: space(6), paddingHorizontal: space(2), borderRadius: 6 }}
            onPress={() => open.set(true)} />} />
      </If>;
    case "UnderlineTabs":
      return <UnderlineTabs options={items} value={value() || items[0].value} onChange={value.set} />;
    case "WelcomeGreeting":
      return <WelcomeGreeting brand="OpenBitFun" density="compact" phrases={[t("components.preview.welcome")]}
        stillPhrase={t("components.preview.welcome")} />;
    case "ConversationGreeting":
      return <ConversationGreeting title={t("components.preview.welcome")} />;
    case "WorkbenchCanvas": {
      const inset = workbenchLayout.canvasInset;
      return <View style={{ width: "100%", maxWidth: 480, height: space(16) * 2 }}>
        <WorkbenchCanvas floating insetTop={inset} insetOutside={inset} insetLeading={inset} radius={12}>
          <View style={{ padding: space(4) }}><TextLabel>{appearance}</TextLabel></View>
        </WorkbenchCanvas>
      </View>;
    }
    case "WorkbenchTitleBar":
      return <View style={{ width: "100%", maxWidth: 480 }}><WorkbenchTitleBar title="OpenBitFun" /></View>;
  }
}
