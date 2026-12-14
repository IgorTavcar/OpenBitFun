import { signal, View, type JSX } from "nsh";
import * as ui from "../src/index";

export function mobileSpecimens() {
  const open = signal(false);
  const chosen = signal("local");
  const message = signal("Draft message");
  const options = [{ value: "local", label: "Local workspace" }, { value: "remote", label: "Remote workspace" }];
  const search = ["m21 21-4.4-4.4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z"];
  const text = (label: string) => <ui.TextLabel>{label}</ui.TextLabel>;
  const button = (label: string, action = () => message.set(label)) => <ui.MobileButton label={label} onPress={action} />;
  const withSheet = (title: string, overlay: JSX.Element) => <View style={{ gap: 12, minWidth: 0 }}>
    {button(title, () => open.set(true))}{overlay}{text(message())}
  </View>;
  const close = () => open.set(false);

  return {
    MobileActionSheet: () => withSheet("Workspace actions", <ui.MobileActionSheet open={open()} title="Workspace actions" onClose={close} cancelLabel="Cancel"
      actions={[{ id: "rename", label: "Rename", onPress: () => message.set("Rename workspace") },
        { id: "remove", label: "Remove", tone: "danger", onPress: () => message.set("Remove workspace") }]} />),
    MobileAvatar: () => <ui.MobileAvatar name="OpenBitFun" size="lg" />,
    MobileBadge: () => <ui.MobileBadge label="Available" tone="success" dot />,
    MobileBanner: () => <ui.MobileBanner title="Workspace is offline" message="Reconnect to send messages." tone="warning" action={button("Retry")} />,
    MobileButton: () => <ui.MobileButton label="Save workspace" appearance="primary" block onPress={() => message.set("Saved")} />,
    MobileCard: () => <ui.MobileCard appearance="surface"><ui.CardHeader title="Workspace" description="Available on this device" />{button("Open")}</ui.MobileCard>,
    MobileCheckbox: () => <ui.MobileCheckbox label="Show hidden files" description="Changes the file browser only" />,
    MobileChoiceSheet: () => withSheet("Choose workspace", <ui.MobileChoiceSheet open={open()} title="Choose workspace" onClose={close}
      options={options} value={chosen()} cancelLabel="Cancel" onValueChange={choice => { chosen.set(choice); message.set(`Selected ${choice}`); }} />),
    MobileConfirmSheet: () => withSheet("Remove workspace", <ui.MobileConfirmSheet open={open()} title="Remove workspace" description="Remove this entry from your list?"
      onClose={close} confirmLabel="Remove" cancelLabel="Cancel" danger onConfirm={() => message.set("Workspace removed")} />),
    MobileComposer: () => <ui.MobileComposer expanded={open()} editor={<ui.Input label="Message" value={message()} onValueChange={message.set} />}
      leading={button("Expand", () => open.set(true))} startActions={button("Collapse", close)} endActions={button("Send", () => message.set(""))} />,
    MobileDisclosure: () => <ui.MobileDisclosure title="Advanced settings" open={open()} onToggle={() => open.set(!open())}>{text("Server configuration")}</ui.MobileDisclosure>,
    MobileFileButton: () => <View style={{ gap: 8 }}><ui.MobileFileButton label="Choose file" options={{ multiple: true, maxSize: 10_000_000 }}
      onFiles={files => message.set(files.map(file => file.name).join(", "))} onError={() => message.set("File picker unavailable")} />{text(message())}</View>,
    MobileFloatingActions: () => <View style={{ minHeight: 140, position: "relative" }}>{text("Workspace documents")}
      <ui.MobileFloatingActions label="Document actions">{button("Add document")}</ui.MobileFloatingActions></View>,
    MobileIconButton: () => <ui.MobileIconButton label="Search" icon={search} appearance="plain" onPress={() => message.set("Search opened")} />,
    MobileLink: () => <ui.MobileLink href="https://openbitfun.com" onOpen={() => message.set("OpenBitFun")}>{text("Learn about OpenBitFun")}</ui.MobileLink>,
    MobileListRow: () => <ui.MobileListRow label="Local workspace" supportingText="Available on this device" appearance="surface" selected={open()}
      onPress={() => open.set(!open())} trailing={<ui.MobileTag label="Local" />} />,
    MobileMessage: () => <View style={{ gap: 12 }}><ui.MobileMessage roleType="user">{text("Open the workspace")}</ui.MobileMessage>
      <ui.MobileMessage roleType="assistant">{text("The local workspace is active.")}</ui.MobileMessage></View>,
    MobilePageHeader: () => <ui.MobilePageHeader title="Workspace" subtitle="OpenBitFun" actions={button("Settings")} centered />,
    MobileRadioGroup: () => <ui.MobileRadioGroup label="Workspace" options={options} value={chosen()} onChange={chosen.set} />,
    MobileScrim: () => <View style={{ position: "relative", minHeight: 160 }}>{button("Show scrim", () => open.set(true))}
      <ui.MobileScrim open={open()} label="Dismiss scrim" onDismiss={close} /></View>,
    MobileSection: () => <ui.MobileSection title="Workspaces" description="Choose where to work" action={button("Add")}>
      <ui.MobileListRow label="Local workspace" onPress={() => chosen.set("local")} /></ui.MobileSection>,
    MobileSegmentedControl: () => <ui.MobileSegmentedControl label="Workspace range" options={options} value={chosen()} onValueChange={chosen.set} />,
    MobileSelect: () => <ui.MobileSelect label="Workspace" sheetTitle="Choose a workspace" options={options} value={chosen()}
      onValueChange={chosen.set} cancelLabel="Cancel" testID="demo-mobile-select" />,
    MobileSheet: () => withSheet("Open sheet", <ui.MobileSheet open={open()} title="Workspace details" onClose={close}
      footer={button("Close", close)}>{text("Workspace files and settings")}</ui.MobileSheet>),
    MobileStatus: () => <ui.MobileStatus title="Connecting" description="Waiting for the workspace" loading action={button("Cancel")} />,
    MobileStepper: () => <ui.MobileStepper label="Concurrent tasks" defaultValue={2} min={1} max={8} decrementLabel="Fewer" incrementLabel="More" />,
    MobileSwitch: () => <ui.MobileSwitch label="Keep workspace active" description="Reconnect when the app opens" />,
    MobileTabBar: () => <ui.MobileTabBar label="Workspace tabs" items={options} value={chosen()} onChange={chosen.set} />,
    MobileTag: () => <If when={!open()}><ui.MobileTag label="Local" removeLabel="Remove label" onRemove={() => open.set(true)} /></If>,
    MobileTextField: () => <ui.MobileTextField label="Workspace name" placeholder="Name your workspace" description="Displayed in the workspace list" />,
    MobileTextarea: () => <ui.MobileTextarea label="Message" defaultValue="Draft message" description="Tap send when ready" showCount maxLength={120} />,
    MobileToolbar: () => <ui.MobileToolbar label="Workspace tools" leading={button("Back")} trailing={button("Settings")}>{text("Workspace")}</ui.MobileToolbar>,
  } as const;
}
