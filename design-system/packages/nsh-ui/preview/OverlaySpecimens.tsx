import { signal, View, type ViewRef } from "nsh";
import * as ui from "../src/index";
import { space } from "../src/appearance";
import type { SpecimenLabels, SpecimenRenderer } from "./SpecimenLabels";

function DialogParts(props: { labels: SpecimenLabels; modal?: boolean }) {
  const open = signal(false);
  const close = () => open.set(false);
  const editor = () => <ui.Field label={props.labels.project} placeholder="OpenBitFun" />;
  const actions = () => <ui.Button label={props.labels.confirm} variant="primary" onPress={close} />;
  return <View style={{ alignItems: "flex-start" }}>
    <ui.Button label={props.labels.open} testID="open-component-dialog" onPress={() => open.set(true)} />
    <ui.Modal open={open()} label={props.labels.settings} testID="demo-modal" onClose={close}>
      {props.modal ? <>
        <ui.ModalHeader title={props.labels.settings} subtitle={props.labels.description} onClose={close} />
        <ui.ModalBody hasHeader scrollable={false}>{editor()}</ui.ModalBody>
        <ui.ModalFooter>{actions()}</ui.ModalFooter>
      </> : <>
        <ui.DialogHeader title={props.labels.settings} separator>
          <ui.DialogHeaderLeading><ui.Icon name="settings" size={18} /></ui.DialogHeaderLeading>
          <ui.DialogHeading>
            <ui.DialogTitle>{props.labels.settings}</ui.DialogTitle>
            <ui.DialogDescription>{props.labels.description}</ui.DialogDescription>
          </ui.DialogHeading>
          <ui.DialogHeaderActions><ui.DialogClose label={props.labels.close} onPress={close} /></ui.DialogHeaderActions>
        </ui.DialogHeader>
        <ui.DialogBody scroll={false} contentStyle={{ padding: space(4) }}>{editor()}</ui.DialogBody>
        <ui.DialogFooter separator>{actions()}</ui.DialogFooter>
      </>}
    </ui.Modal>
  </View>;
}

function MenuParts(props: { labels: SpecimenLabels; confirm?: boolean }) {
  const selected = signal(false);
  const confirming = signal(Boolean(props.confirm));
  return <ui.MenuList framed label={props.labels.menu} style={{ width: 220 }}>
    <ui.MenuSection label={props.labels.settings}>
      <ui.MenuItem label={props.labels.appearance} selected={selected()}
        highlighted={selected()} onPress={() => selected.set(true)}>
        <ui.ListRowContent icon="settings" title={props.labels.appearance} subtitle={props.labels.description} />
      </ui.MenuItem>
    </ui.MenuSection>
    <ui.MenuSeparator />
    <If when={confirming()} else={<ui.MenuItem label={props.labels.remove} danger onPress={() => confirming.set(true)} />}>
      <ui.MenuConfirmItem label={props.labels.remove} cancelLabel={props.labels.cancel} confirmLabel={props.labels.remove}
        onCancel={() => confirming.set(false)} onConfirm={() => { selected.set(false); confirming.set(false); }} />
    </If>
  </ui.MenuList>;
}

function ListboxParts(props: { labels: SpecimenLabels; empty?: boolean }) {
  const selected = signal("appearance");
  return <ui.FieldSurface appearance="panel" style={{ width: 230, padding: space(2) }}>
    <View role="listbox" accessibilityLabel={props.labels.settings}>
      <If when={!props.empty} else={<ui.ListboxEmpty label={props.labels.empty} />}>
        <ui.ListboxGroup label={props.labels.settings}>
          <ui.ListboxOption label={props.labels.appearance} selected={selected() === "appearance"}
            highlighted={selected() === "appearance"} onPress={() => selected.set("appearance")} />
          <ui.ListboxOption label={props.labels.notifications} selected={selected() === "notifications"}
            highlighted={selected() === "notifications"} onPress={() => selected.set("notifications")} />
        </ui.ListboxGroup>
      </If>
    </View>
  </ui.FieldSurface>;
}

function MenuTrigger(props: { labels: SpecimenLabels; surface?: boolean }) {
  const selected = signal<"menu" | "appearance" | "notifications">("menu");
  const trigger = () => <ui.Button label={props.labels[selected()]} trailingIcon="chevron-down" onPress={() => {}} />;
  if (props.surface) return <ui.MenuSurface label={props.labels.menu} trigger={trigger()} items={[
    { id: "appearance", label: props.labels.appearance, onSelect: () => selected.set("appearance") },
    { id: "notifications", label: props.labels.notifications, onSelect: () => selected.set("notifications") },
  ]} />;
  return <ui.MenuPopover label={props.labels.menu} trigger={trigger()}>
    <MenuParts labels={props.labels} />
  </ui.MenuPopover>;
}

function AnchoredParts(props: { labels: SpecimenLabels; kind: "popup" | "portal" | "layer" }) {
  const anchor = signal<ViewRef | null>(null);
  const open = signal(false);
  const close = () => open.set(false);
  const target = () => open() ? anchor() : null;
  const contents = () => <ui.CardSurface appearance="raised">
    <ui.TextLabel>{props.labels.notifications}</ui.TextLabel>
    <ui.Button label={props.labels.close} onPress={close} />
  </ui.CardSurface>;
  return <View style={{ alignItems: "flex-start" }}>
    <ui.Button label={props.labels.open} buttonRef={anchor.set} onPress={() => open.set(true)} />
    <If when={props.kind === "popup"}>
      <ui.PopupPresence when={target()}>
        {target => <ui.PopupOverlay anchor={target()} placement="bottom" align="start" offset={space(2)}
          onCancel={close} onPressOutside={close}>{contents()}</ui.PopupOverlay>}
      </ui.PopupPresence>
    </If>
    <If when={props.kind === "portal" ? target() : null}>
      {target => <ui.Portal anchor={target()} placement="bottom" align="start" offset={space(2)}
        onCancel={close} onPressOutside={close}>{contents()}</ui.Portal>}
    </If>
    <If when={props.kind === "layer" ? target() : null}>
      {target => <ui.OverlayLayer anchor={target()} placement="bottom" align="start" offset={space(2)}
        onCancel={close} onPressOutside={close}>{contents()}</ui.OverlayLayer>}
    </If>
  </View>;
}

function NoticeSample(props: { labels: SpecimenLabels; kind: "toast" | "surface" | "floating" }) {
  const visible = signal(props.kind !== "floating");
  const close = () => visible.set(false);
  return <ui.Stack gap={space(3)} align="start">
    <ui.Button label={props.labels.notifications} onPress={() => visible.set(true)} />
    <If when={visible()}>
      {props.kind === "surface" ? <ui.ToastSurface title={props.labels.notifications} message={props.labels.description}
        tone="info" closeLabel={props.labels.close} onDismiss={close} />
        : props.kind === "toast" ? <ui.Toast title={props.labels.notifications} message={props.labels.description}
          tone="info" closeLabel={props.labels.close} duration={0} onDismiss={close} />
          : <ui.FloatingNotice title={props.labels.notifications} message={props.labels.description}
            tone="info" dismissible persistent onDismiss={close} />}
    </If>
    <If when={props.kind === "floating"}><ui.ToastHost /></If>
  </ui.Stack>;
}

function DrawerSample(props: { labels: SpecimenLabels }) {
  const open = signal(false);
  return <View style={{ alignItems: "flex-start" }}>
    <ui.TouchButton label={props.labels.open} appearance="surface" icon="menu" onPress={() => open.set(true)} />
    <If when={open()}><ui.SideDrawer label={props.labels.menu} panelLabel={props.labels.settings} dismissLabel={props.labels.close}
      width={235} onClose={() => open.set(false)}>
      <ui.MobileSection title={props.labels.settings}>
        <ui.MobileListRow label={props.labels.appearance} onPress={() => open.set(false)} />
        <ui.MobileListRow label={props.labels.notifications} onPress={() => open.set(false)} />
      </ui.MobileSection>
    </ui.SideDrawer></If>
  </View>;
}

const dialogParts: SpecimenRenderer = labels => <DialogParts labels={labels} />;
const modalParts: SpecimenRenderer = labels => <DialogParts labels={labels} modal />;
const menuParts: SpecimenRenderer = labels => <MenuParts labels={labels} />;
const listboxParts: SpecimenRenderer = labels => <ListboxParts labels={labels} />;

export const overlaySpecimens = {
  DialogHeader: dialogParts,
  DialogHeading: dialogParts,
  DialogTitle: dialogParts,
  DialogDescription: dialogParts,
  DialogHeaderLeading: dialogParts,
  DialogHeaderActions: dialogParts,
  DialogClose: dialogParts,
  DialogBody: dialogParts,
  DialogFooter: dialogParts,
  Modal: dialogParts,
  ModalHeader: modalParts,
  ModalBody: modalParts,
  ModalFooter: modalParts,
  MenuItem: menuParts,
  MenuList: menuParts,
  MenuSection: menuParts,
  MenuSeparator: menuParts,
  ListRowContent: menuParts,
  MenuConfirmItem: labels => <MenuParts labels={labels} confirm />,
  MenuPopover: labels => <MenuTrigger labels={labels} />,
  MenuSurface: labels => <MenuTrigger labels={labels} surface />,
  ListboxOption: listboxParts,
  ListboxGroup: listboxParts,
  ListboxEmpty: labels => <ListboxParts labels={labels} empty />,
  Portal: labels => <AnchoredParts labels={labels} kind="portal" />,
  OverlayLayer: labels => <AnchoredParts labels={labels} kind="layer" />,
  OverlayRegion: labels => <View style={{ position: "relative", height: 84, width: 220 }}>
    <ui.OverlayRegion label={labels.notifications} style={{ justifyContent: "center" }}>
      <ui.Alert message={labels.description} tone="info" />
    </ui.OverlayRegion>
  </View>,
  PopupPresence: labels => <AnchoredParts labels={labels} kind="popup" />,
  PopupOverlay: labels => <AnchoredParts labels={labels} kind="popup" />,
  SelectionPopover: labels => <ui.SelectionPopover accessibilityLabel={labels.settings}
    trigger={<ui.Button label={labels.settings} trailingIcon="chevron-down" onPress={() => {}} />}>
    <ListboxParts labels={labels} />
  </ui.SelectionPopover>,
  Toast: labels => <NoticeSample labels={labels} kind="toast" />,
  ToastSurface: labels => <NoticeSample labels={labels} kind="surface" />,
  FloatingNotice: labels => <NoticeSample labels={labels} kind="floating" />,
  TouchButton: labels => <DrawerSample labels={labels} />,
  SideDrawer: labels => <DrawerSample labels={labels} />,
} satisfies Record<string, SpecimenRenderer>;
