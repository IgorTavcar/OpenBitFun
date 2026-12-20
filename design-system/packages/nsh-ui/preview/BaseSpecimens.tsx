import { signal, View, type JSX, type ViewRef } from "nsh";
import * as ui from "../src/index";

export function baseSpecimens() {
  const open = signal(false);
  const anchor = signal<ViewRef | null>(null);
  const chosen = signal("local");
  const message = signal("Draft");
  const width = signal(180);
  const color = signal(ui.token("color.accent.default"));
  const search = ["m21 21-4.4-4.4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z"];
  const options = [{ value: "local", label: "Local workspace" }, { value: "remote", label: "Remote workspace" }];
  const items = options.map(option => ({ value: option.value, title: option.label }));
  const icon = () => <ui.Icon name="search" size="md" />;
  const button = (label: string, onPress = () => message.set(label)) => <ui.Button label={label} onPress={onPress} />;
  const text = (label: string) => <ui.TextLabel>{label}</ui.TextLabel>;
  const surface = (children: JSX.Element) => <View style={{ width: "100%", minWidth: 0, gap: 12 }}>{children}</View>;
  const heatmapColors = () => ["color.surface.tertiary", "color.status.info.surface", "color.accent.borderSubtle",
    "color.accent.hover", "color.accent.default"].map(name => ui.token(name));
  return {
    WorkbenchCanvas: () => <View style={{ width: "100%", height: 132 }}>
      <ui.WorkbenchCanvas floating insetTop={ui.workbenchLayout.canvasInset} insetOutside={ui.workbenchLayout.canvasInset}
        insetLeading={ui.workbenchLayout.canvasInset} radius={12}>
        <View style={{ padding: 16 }}>{text("OpenBitFun workbench")}</View>
      </ui.WorkbenchCanvas>
    </View>,
    WorkbenchTitleBar: () => surface(<ui.WorkbenchTitleBar title="OpenBitFun" />),
    WelcomeGreeting: () => <ui.WelcomeGreeting brand="OpenBitFun" density="compact"
      phrases={["Start a conversation"]} stillPhrase="Start a conversation" />,
    ConversationGreeting: () => <ui.ConversationGreeting title="How can I help you today?" />,
    ActionCard: () => surface(<>
      <ui.ActionCard label="Workspace settings" description="Configure editor and appearance" leading={icon()}
        onPress={() => message.set("Settings opened")} actions={button("Pin")} />
      <ui.ActionCard layout="panel" label="Library entry" description="Open the workspace library"
        onPress={() => message.set("Library opened")} actions={button("Pin to workspace")} actionPlacement="trailing">
        {text("Workspace library")}
      </ui.ActionCard>
    </>),
    ActionItem: () => surface(<><ui.ActionItem label="Search workspace" leading={icon()} shortcut={<ui.KeyHint label="Ctrl+K" />}
      onPress={() => message.set("Search opened")} />
      <ui.ActionItem label="Search match" layout="indented-row" onPress={() => message.set("File opened")}>
        {text("12  Workspace settings")}
      </ui.ActionItem>{text(message())}</>),
    ActivityItem: () => <ui.ActivityItem title="Workspace created" description="The folder is ready to use." timestamp="10:42"
      leading={icon()} status={<ui.StatusPill tone="success" label="Ready" />} />,
    Alert: () => <ui.Alert title="Unable to save" message="Choose a writable folder and retry." tone="danger" actions={button("Retry")} />,
    Avatar: () => <ui.Avatar name="OpenBitFun" size={40} />,
    CalendarCell: () => surface(<>
      <ui.CalendarCell date={{ value: "2026-12-07", placeholder: "Choose a date" }} />
      <ui.CalendarCell agenda={{ time: "09:00–10:00", title: "Planning", description: "Workspace review" }} />
    </>),
    CalendarGrid: () => <ui.CalendarGrid columns={3}>{["Mon", "Tue", "Wed"].map(day =>
      <ui.CalendarCell label={day}>{text(day)}</ui.CalendarCell>)}</ui.CalendarGrid>,
    CalendarHeatmap: () => surface(<ui.CalendarHeatmap compact label="Daily activity" weekCount={8}
      cells={Array.from({ length: 56 }, (_, index) => ({ week: Math.floor(index / 7), weekday: index % 7, level: index % 5 }))}
      weekdays={["Mon", "", "Wed", "", "Fri", "", ""]} colors={heatmapColors()} />),
    CalendarHeatmapLegend: () => <ui.CalendarHeatmapLegend compact colors={heatmapColors()} start="Less" end="More" />,
    SearchResultRow: () => <View role="listbox">
      <ui.SearchResultRow label="Workspace settings" description="Appearance and local permissions" icon="settings"
        selected={chosen() !== "files"} onPress={() => chosen.set("settings")} />
      <ui.SearchResultRow label="Files" description="Browse workspace files" icon="folder"
        selected={chosen() === "files"} onPress={() => chosen.set("files")} />
    </View>,
    FieldChoiceRow: () => <ui.FormSection flush>
      <ui.FieldChoiceRow label="Local workspace" description="Activities run on this device."
        icon="laptop" selected={chosen() === "local"} onPress={() => chosen.set("local")} />
      <ui.FieldChoiceRow label="Remote workspace" description="Activities run on the selected host." divider
        icon="monitor" selected={chosen() === "remote"} onPress={() => chosen.set("remote")} />
    </ui.FormSection>,
    Button: () => surface(<View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
      <ui.Button label="Save" variant="primary" onPress={() => message.set("Saved")} />
      <ui.Button label="Cancel" variant="outline" onPress={() => message.set("Cancelled")} />
      <ui.Button label="Share" variant="fill" loading onPress={() => {}} />
      <ui.Button label="Save field" variant="field-save" size="sm" onPress={() => message.set("Field saved")} />
      {text(message())}
    </View>),
    Capsule: () => <ui.Capsule label="Workspace" layout="split" splitSizing="content" onPress={() => message.set("Workspace opened")}
      action={{ label: "Change", onPress: () => message.set("Change workspace") }} />,
    Card: () => <ui.Card><ui.CardHeader title="Workspace" description="Project access and preferences" leading={icon()} />
      <ui.CardBody>{text("Manage the shared workspace")}</ui.CardBody><ui.CardFooter>{button("Manage")}</ui.CardFooter></ui.Card>,
    Checkbox: () => <ui.Checkbox label="Show hidden files" description="Includes files whose names begin with a dot." testID="demo-checkbox" />,
    ColorPicker: () => <ui.ColorPicker value={color()} onChange={color.set} labels={{ color: "Accent color", palette: "Colors", edit: "Edit HEX", apply: "Apply", lightness: "Lightness" }} />,
    Composer: () => <ui.Composer variant="form" editor={<ui.Input label="Message" value={message()} onValueChange={message.set} />} startActions={button("Attach")}
      endActions={button("Send", () => message.set(""))} />,
    Combobox: () => surface(<><ui.Combobox label="Workspace" options={options} placeholder="Select a workspace" clearable clearLabel="Clear"
      testID="demo-combo" onValueChange={value => message.set(value ?? "Cleared")} />{text(message())}</>),
    ConfirmDialog: () => surface(<>{button("Remove workspace", () => open.set(true))}
      <ui.ConfirmDialog title="Remove workspace" message="Remove the workspace from your list?" open={open()} type="danger" testID="remove-workspace-dialog"
        onConfirm={() => { message.set("Workspace removed"); }} onOpenChange={open.set} confirmText="Remove" cancelText="Cancel" />{text(message())}</>),
    InlineConfirmBar: () => surface(<ui.InlineConfirmBar message="Restore the workspace?" confirmLabel="Restore"
      cancelLabel="Cancel" onConfirm={() => message.set("Restored")} onCancel={() => message.set("Canceled")} />),
    InlineDeleteConfirm: () => surface(<><ui.InlineDeleteConfirm label="Remove workspace" icon="trash" confirmLabel="Remove"
      cancelLabel="Cancel" onConfirm={() => message.set("Workspace removed")} />{text(message())}</>),
    DropdownMenu: () => surface(<>
      <ui.Button buttonRef={anchor.set} label="Workspace actions" onPress={() => open.set(true)} />
      <ui.DropdownMenu anchor={anchor()} open={open()} onClose={() => open.set(false)}
        confirmationLabels={{ cancel: "Cancel", confirm: "Remove" }}
        items={[
          { id: "rename", label: "Rename", icon: "edit", onSelect: () => message.set("Rename selected") },
          { id: "remove", label: "Remove workspace", icon: "trash", danger: true, confirmDelete: true,
            onSelect: () => message.set("Workspace removed") },
        ]} />
      {text(message())}
    </>),
    ModalDialog: () => surface(<>{button("Open workspace settings", () => open.set(true))}
      <ui.ModalDialog open={open()} title="Workspace settings" subtitle="Change the name shown in the sidebar"
        onClose={() => open.set(false)} labels={{ scrollbar: "Vertical scrollbar", confirmDiscard: "Press Escape again to discard changes" }}
        footer={button("Done", () => open.set(false))}>
        <ui.Input label="Workspace name" value={message()} onValueChange={message.set} />
      </ui.ModalDialog>
    </>),
    SelectDropdown: () => surface(<ui.SelectDropdown value={chosen()} options={options} searchable
      testID="demo-select-dropdown" accessibilityLabel="Workspace" onChange={chosen.set}
      labels={{ selection: "Select a workspace", filter: "Filter workspaces",
        filterPlaceholder: "Filter workspaces…", empty: "No matching workspaces" }} />),
    SelectTrigger: () => surface(<ui.SelectTrigger raised role="button" label={chosen() === "local" ? "Local workspace" : "Remote workspace"}
      leadingIcon="laptop" onPress={() => chosen.set(chosen() === "local" ? "remote" : "local")} />),
    SearchInput: () => surface(<ui.SearchInput value={message()} onChange={message.set}
      searchLabel="Search workspaces" searchPlaceholder="Search workspaces…" clearLabel="Clear search" shortcut="Ctrl+K" />),
    TextField: () => surface(<ui.TextField label="Workspace name" value={message()} onChange={message.set}
      clearable clearLabel="Clear workspace name" leadingIcon="edit" />),
    ToastHost: () => surface(<>{button("Show notification", () => ui.pushToast("Workspace settings saved", "success"))}
      <ui.ToastHost />
    </>),
    TurnNotice: () => surface(<ui.TurnNotice title="Reply failed" tone="danger" detailsLabel="Details"
      diagnostic="The local model is unavailable."
      actions={<ui.Button label="Retry" variant="fill" size="sm" pill={false}
        style={{ height: 24, paddingHorizontal: 8, borderRadius: 6 }}
        onPress={() => message.set("Retry requested")} />} />),
    Disclosure: () => <ui.Disclosure label="Advanced settings" open={open()} onChange={open.set}>{text("Advanced preferences")}</ui.Disclosure>,
    Empty: () => <ui.Empty title="No workspaces" description="A workspace starts with a folder." icon={icon()} actions={button("Add folder")} />,
    Field: () => <ui.Field label="Workspace name" description="Use a name that identifies the project." required>
      <ui.Input label="Workspace name" defaultValue="OpenBitFun" />
    </ui.Field>,
    FieldGroup: () => <ui.FieldGroup title="Workspace" description="Settings for this project" actions={button("Learn more")}>
      <ui.Field label="Name" value={message()} onChange={message.set} />
    </ui.FieldGroup>,
    Icon: () => <ui.Icon name="search" label="Magnifying glass" size="lg" />,
    IconButton: () => <ui.IconButton label="Search" paths={search} size="md" variant="outline" shape="circle" onPress={() => message.set("Search opened")} />,
    IconCircleButton: () => <ui.IconCircleButton icon="arrow-up" variant="primary" accessibilityLabel="Send" onPress={() => message.set("Sent")} />,
    Input: () => <ui.Input label="Workspace" placeholder="Enter a name" prefix={icon()} testID="demo-input" />,
    KeyHint: () => <View style={{ alignItems: "flex-start" }}><ui.KeyHint label="Ctrl+K" /></View>,
    LauncherButton: () => <ui.LauncherButton label="Open workspace" leading={icon()} onPress={() => message.set("Workspace opened")} />,
    Listbox: () => surface(<><ui.Listbox label="Workspace" value={[chosen()]} options={options} onValueChange={next => chosen.set(next[0])}
      style={{ maxHeight: 160 }} />{text("Selected " + chosen())}</>),
    LoadingState: () => <ui.LoadingState label="Loading workspace" />,
    Menu: () => <ui.Menu label="Workspace menu" trigger={button("Open menu")} items={[
      { id: "open", label: "Open workspace", onSelect: () => chosen.set("local") }, { id: "line", separator: true },
      { id: "preferences", label: "Preferences", items: [{ id: "theme", label: "Appearance", onSelect: () => message.set("Appearance") }] },
    ]} />,
    Dialog: () => surface(<>{button("Open details", () => open.set(true))}<ui.Dialog open={open()} title="Workspace details"
      description="The selected workspace is ready." onOpenChange={open.set} footer={button("Close", () => open.set(false))}>{text("Local workspace")}</ui.Dialog></>),
    MultiSelect: () => <ui.MultiSelect label="Workspaces" options={options} defaultValue={["local"]} selectAllLabel="Select all"
      clearable clearLabel="Clear" selectionSummary={count => `+${count}`} />,
    NavigationPanel: () => <ui.NavigationPanel label="Workspace navigation" header={<ui.NavigationItem label="Search" leading={icon()} onPress={() => {}} />}
      footer={button("Settings")} style={{ maxHeight: 230 }}><ui.NavigationPanelSection title="Workspaces">
      <Each of={options} key={option => option.value}>{option => <ui.NavigationItem label={option().label} selected={chosen() === option().value}
        onPress={() => chosen.set(option().value)} />}</Each>
    </ui.NavigationPanelSection></ui.NavigationPanel>,
    NumberInput: () => <ui.NumberInput label="Concurrent tasks" defaultValue={2} min={1} max={8} incrementLabel="More" decrementLabel="Fewer" />,
    NumberBadge: () => <ui.NumberBadge value={8} label="Eight sessions" />,
    PageHeader: () => <ui.PageHeader title="Workspaces" description="Folders available to this device" action={button("Add workspace")} />,
    SetupWizard: () => <ui.SetupWizard title="New workspace" guideLabel="Setup" step={{ progress: "1 / 2", label: "Name",
      title: "Identify the workspace", description: "Use the project name or its folder name." }} footer={button("Next")}>
      <ui.Input label="Workspace name" defaultValue="OpenBitFun" />
    </ui.SetupWizard>,
    Radio: () => <ui.Radio label="Use the local workspace" description="Files remain on this device." />,
    RollingText: () => surface(<><ui.RollingText text={message()} behavior="marquee" marqueeActive style={{ maxWidth: 180 }} />
      {button("Switch the workspace name", () => message.set(message() === "Draft" ? "A workspace name that extends beyond its available space" : "Draft"))}</>),
    ShimmerText: () => <ui.ShimmerText text="Searching files" />,
    ScrollArea: () => <ui.ScrollArea edgeFade scrollbarVisibility="always" style={{ height: 120 }} contentStyle={{ gap: 8 }}>
      <Each of={Array.from({ length: 12 }, (_, index) => `Workspace ${index + 1}`)}>{value => text(value())}</Each>
    </ui.ScrollArea>,
    SplitView: () => <ui.SplitView primary={text("Conversation")} secondary={text("Workspace files")} rightSize={width()}
      onRightSizeChange={width.set} dividerLabel="Resize workspace files" minRightSize={100} minLeftSize={100} style={{ height: 160 }} />,
    SearchField: () => <ui.SearchField label="Workspace search" defaultValue="Project" clearLabel="Clear search" shortcut="Ctrl+K" />,
    SegmentedControl: () => <ui.SegmentedControl label="Workspace scope" options={options} value={chosen()} onValueChange={chosen.set} />,
    Select: () => <ui.Select label="Workspace" items={items} value={chosen()} onChange={chosen.set} />,
    Sheet: () => surface(<>{button("Show workspace", () => open.set(true))}<ui.Sheet open={open()} title="Workspace" onOpenChange={open.set}
      footer={button("Close", () => open.set(false))}>{text("Available folders")}</ui.Sheet></>),
    StatusPill: () => <ui.StatusPill label="Available" tone="success" />,
    StatusDot: () => <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <ui.StatusDot size={10} accessibilityLabel="Active" />
      <ui.StatusDot size={10} variant="ring" accessibilityLabel="Idle" />
      <ui.StatusDot size={10} variant="half" accessibilityLabel="Needs attention" />
    </View>,
    Spinner: () => <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}><ui.Spinner label="Loading" />
      <ui.Spinner label="Sending" variant="bars" /><ui.Spinner label="Refreshing" variant="ring" /></View>,
    ThinkingIndicator: () => <ui.ThinkingIndicator label="Thinking" />,
    Switch: () => <ui.Switch label="Show workspace badge" testID="demo-switch" />,
    TabGroup: () => <ui.TabGroup label="Workspace views" items={options} value={chosen()} onChange={chosen.set} />,
    UnderlineTabs: () => <ui.UnderlineTabs options={options} value={chosen()} onChange={chosen.set} />,
    Textarea: () => <ui.Textarea label="Description" defaultValue="A shared workspace" hint="Shown on the workspace list" showCount maxLength={120} />,
    Toolbar: () => <ui.Toolbar label="Workspace tools" leading={button("Search")} center={text("OpenBitFun")} trailing={button("Settings")} bordered />,
    Tooltip: () => <ui.Tooltip interactive content={text("Search names and contents")}>{button("Search")}</ui.Tooltip>,
    TooltipBubble: () => <ui.Button label={message() === "Search opened" ? message() : "Search"}
      tooltip={<ui.TooltipBubble text="Search names and contents" shortcut="Ctrl+K" />} onPress={() => message.set("Search opened")} />,
    VoiceCallPanel: () => <ui.VoiceCallPanel title="Voice conversation" userTranscript="Open my workspace" assistantTranscript="The workspace is ready"
      labels={{ back: "Back", close: "Close", mute: "Mute", unmute: "Unmute", settings: "Settings", end: "End call" }}
      onBack={() => open.set(false)} onClose={() => open.set(false)} onToggleMute={() => open.set(!open())} muted={open()}
      onOpenSettings={() => message.set("Audio settings")} onEnd={() => message.set("Call ended")} status={message()} style={{ height: 540 }} />,
    OpenBitFunSolidMark: () => <ui.OpenBitFunSolidMark label="OpenBitFun" />,
    OpenBitFunAppIcon: () => <ui.OpenBitFunAppIcon label="OpenBitFun app icon" />,
    OpenBitFunMark: () => <ui.OpenBitFunMark label="OpenBitFun outline" motion="breathe" />,
    OpenBitFunBrandMotion: () => <ui.OpenBitFunBrandMotion label="OpenBitFun brand motion" />,
    SubagentHatch: () => surface(<><ui.SubagentHatch id="robot-04" size={120} phase={open() ? "ready" : "incubating"} />
      {button("Hatch", () => open.set(true))}</>),
    VoiceParticleLogo: () => <ui.VoiceParticleLogo label="OpenBitFun voice particles" />,
  } as const;
}
