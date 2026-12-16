import { computed, signal, Text, View, type ViewRef, type ViewStyle } from "nsh";
import { mcpSecretsNote } from "../accountRecordsStore";
import { EXTERNAL_SESSION_NAMES } from "../externalImportStore";
import { localizeHostError, tr, type MessageKey } from "../i18n";
import { openMcpResources } from "../mcpResourcesStore";
import { isMcpEntry } from "../mcpServerForm";
import {
  deleteMcpServer, enableMcpServer, isRemoteMcpServer, mcpBusy, mcpEntryOf, mcpListError, mcpOAuthBusy, mcpServerRows,
  openMcpAuth, openMcpDraft, refreshMcpServers, restartMcpServer, startMcpServer, stopMcpServer, type McpServerRow,
} from "../mcpStore";
import { controlHeight, palette, radii, space, textStyle, uiFontWeight } from "../theme";
import { StateMark, type MarkState } from "../ui/fleet";
import { Icon } from "../ui/icons";
import { DropdownMenu, FloatingNotice, ModalDialog } from "../ui/overlays";
import { Button, focusRingStyle, IconButton, resolveTooltip } from "../ui/primitives";

interface McpStatus { label: MessageKey; mark: MarkState }

const statuses: Readonly<Record<string, McpStatus>> = {
  uninitialized: { label: "settings.mcp.status.uninitialized", mark: "idle" },
  starting: { label: "settings.mcp.status.starting", mark: "working" },
  connected: { label: "common.connected", mark: "done" },
  healthy: { label: "settings.mcp.status.healthy", mark: "done" },
  needsauth: { label: "settings.mcp.status.needsAuth", mark: "needs_you" },
  reconnecting: { label: "settings.mcp.status.reconnecting", mark: "working" },
  failed: { label: "common.failed", mark: "failed" },
  stopping: { label: "settings.mcp.status.stopping", mark: "working" },
  stopped: { label: "settings.mcp.status.stopped", mark: "stopped" },
};

const authSources: Readonly<Record<string, MessageKey>> = {
  headers: "settings.mcp.headers",
  env: "settings.mcp.env",
  oauth: "settings.mcp.browserOAuth",
};

const LIST_COMPACT_WIDTH = 440;
const desktopColumns = "minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1.25fr)";
const rowStyle: ViewStyle = {
  flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.md,
};
const columnsStyle: ViewStyle = {
  display: "grid", flex: 1, minWidth: 0, alignItems: "center", columnGap: space.md,
};
const actionsStyle: ViewStyle = {
  flexDirection: "row", justifyContent: "flex-end", gap: space.xs, flexShrink: 0,
};
const singleLine = { numberOfLines: 1, textOverflow: "ellipsis" } as const;

function transportLabel(row: McpServerRow): string {
  switch (row.transport.toLowerCase()) {
    case "stdio": return "stdio";
    case "http":
    case "streamablehttp":
    case "streamable_http":
    case "streamable-http": return "HTTP";
    case "sse": return "SSE";
    default: return row.transport || tr("settings.mcp.unknownTransport");
  }
}

interface McpServerDetail { label: MessageKey; value: string; mono?: boolean }

function serverDetails(row: McpServerRow): McpServerDetail[] {
  const details: McpServerDetail[] = [
    { label: "settings.mcp.serverId", value: row.id, mono: true },
    { label: "settings.mcp.transport", value: transportLabel(row), mono: true },
  ];
  const entry = mcpEntryOf(row.id);
  if (row.transport.toLowerCase() === "stdio") {
    if (row.command) details.push({ label: "settings.mcp.command", value: row.command, mono: true });
    if (Array.isArray(entry?.args) && entry.args.length && entry.args.every(arg => typeof arg === "string")) {
      details.push({ label: "settings.mcp.args", value: entry.args.map(arg => JSON.stringify(arg)).join("\n"), mono: true });
    }
    if (isMcpEntry(entry?.env) && Object.keys(entry.env).length) {
      details.push({ label: "settings.mcp.env", value: Object.keys(entry.env).join("\n"), mono: true });
    }
    details.push({ label: "settings.mcp.runtimeSource", value: tr(row.commandSource === "managed"
      ? "settings.mcp.runtimeManaged" : row.commandSource === "system" ? "settings.mcp.runtimeSystem" : "common.unknown") });
    if (row.commandResolvedPath) details.push({ label: "settings.mcp.runtimePath", value: row.commandResolvedPath, mono: true });
  }
  if (isRemoteMcpServer(row)) {
    if (row.url) details.push({ label: "settings.mcp.serverUrl", value: row.url, mono: true });
    const source = row.authSource && Object.hasOwn(authSources, row.authSource) ? tr(authSources[row.authSource]!) : row.authSource;
    const auth = row.authConfigured === true ? tr("settings.mcp.authConfigured")
      : row.authConfigured === false ? tr("settings.mcp.authMissing") : tr("common.unknown");
    details.push({ label: "settings.mcp.authStatus", value: [auth, source].filter(Boolean).join(" · ") });
    const methods = [row.oauthEnabled ? tr("settings.mcp.browserOAuth") : "", row.xaaEnabled ? "XAA" : ""].filter(Boolean);
    if (methods.length) details.push({ label: "settings.mcp.authMethods", value: methods.join(" · ") });
  }
  return details;
}

function McpServerStatus(props: { row: McpServerRow; testID?: string }) {
  const status = () => props.row.status.trim().toLowerCase();
  const known = () => Object.hasOwn(statuses, status()) ? statuses[status()] : undefined;
  const label = () => !props.row.enabled ? tr("common.disabled") : known() ? tr(known()!.label) : props.row.status;
  return <View testID={props.testID} accessibilityLabel={label()}
    style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 }}>
    <StateMark variant="dot" state={props.row.enabled ? known()?.mark ?? "idle" : "idle"} label={label()} size={12} />
    <Text style={{ ...textStyle("caption"), minWidth: 0, flexShrink: 1 }}>{label()}</Text>
  </View>;
}

function McpServerDetails(props: { row: McpServerRow; onClose: () => void }) {
  const row = () => props.row;
  const disabledReason = () => row().startDisabledReason || (row().commandAvailable === false ? tr("settings.mcp.commandUnavailable") : "");
  const importSource = () => {
    const source = row().importOrigin?.sourceId;
    return source && Object.hasOwn(EXTERNAL_SESSION_NAMES, source) ? EXTERNAL_SESSION_NAMES[source]! : source;
  };
  return <ModalDialog open title={row().name} subtitle={tr("common.details")} size="md"
    accessibilityLabel="mcp-detail-dialog" onClose={props.onClose}
    footer={<If when={mcpEntryOf(row().id)}>
      <Button label={tr("common.edit")} variant="secondary" size="sm" disabled={mcpActionsLocked()}
        onPress={() => {
          const id = row().id;
          props.onClose();
          openMcpDraft(id);
        }} />
    </If>}>
    <View selectable style={{ gap: space.lg }}>
      <McpServerStatus row={row()} />
      <Each of={serverDetails(row())} key={item => item.label}>{item =>
        <View style={{ gap: space.xs, minWidth: 0 }}>
          <Text style={textStyle("caption")}>{tr(item().label)}</Text>
          <Text style={textStyle(item().mono ? "mono" : "body")}>{item().value}</Text>
        </View>
      }</Each>
      <If when={row().importOrigin}><Text style={textStyle("caption")}>
        {[tr("settings.mcp.importedServer"), importSource()].filter(Boolean).join(" · ")}
      </Text></If>
      <If when={row().statusMessage}>{message => <Text style={textStyle("smallBody")}>{localizeHostError(message(), "mcp")}</Text>}</If>
      <If when={disabledReason() && disabledReason() !== row().statusMessage}>
        <Text style={textStyle("smallBody")}>{localizeHostError(disabledReason(), "mcp")}</Text>
      </If>
      <If when={mcpSecretsNote(row().id)}>{note => <Text style={textStyle("smallBody")}
        accessibilityLabel={`mcp-needs-secret-${row().id}`}>{note()}</Text>}</If>
    </View>
  </ModalDialog>;
}

function mcpActionsLocked(): boolean {
  return Boolean(mcpBusy() || mcpListError() || mcpOAuthBusy());
}

function McpServerItem(props: { row: McpServerRow; compact: boolean; first: boolean; onDetails: () => void }) {
  const row = () => props.row;
  const id = () => row().id;
  const status = () => row().status.trim().toLowerCase();
  const connected = () => row().enabled && (status() === "connected" || status() === "healthy");
  const stopped = () => !row().enabled || ["uninitialized", "stopped", "failed", "needsauth"].includes(status());
  const remote = () => isRemoteMcpServer(row());
  const needsOAuth = () => remote() && row().oauthEnabled === true && row().authConfigured === false;
  const canStart = () => row().startSupported !== false && row().commandAvailable !== false;
  const canEdit = () => Boolean(mcpEntryOf(id()));
  const menuOpen = signal(false);
  const menuAnchor = signal<ViewRef | null>(null);
  const startLabel = () => !canStart() ? tr("common.unavailable") : needsOAuth() ? tr("settings.mcp.authorizeInBrowser")
    : row().enabled ? tr("common.start") : tr("settings.mcp.enableAndStart");
  const actionSize = () => props.compact ? "lg" : "md";

  function start() {
    if (needsOAuth()) openMcpAuth(id(), { start: true });
    else if (row().enabled) void startMcpServer(id());
    else void enableMcpServer(id(), { start: true });
  }

  return <View style={{
    ...rowStyle, minHeight: space.x5l, paddingVertical: props.compact ? space.sm : space.xs,
    borderTopWidth: !props.first || !props.compact ? 1 : 0, borderColor: palette().borderSubtle,
  }}>
    <View style={{
      ...columnsStyle, gridTemplateColumns: props.compact ? "minmax(0, 1fr) minmax(0, 2fr)" : desktopColumns,
    }}>
      <View role="button" testID={`mcp-details-${id()}`} accessibilityLabel={tr("settings.mcp.serverDetails", { server: row().name })}
        tooltip={resolveTooltip(tr("settings.mcp.serverDetails", { server: row().name }))}
        onPress={props.onDetails}
        hoverStyle={{ backgroundColor: palette().panelHover }}
        focusVisibleStyle={focusRingStyle()}
        style={{
          gridColumn: props.compact ? "1 / -1" : undefined, flexDirection: "row", alignItems: "center",
          gap: space.sm, minWidth: 0, minHeight: controlHeight.md, borderRadius: radii.md,
          cursor: "pointer", userSelect: "none",
        }}>
        <View style={{
          width: space.xl, height: space.xl, flexShrink: 0, borderRadius: radii.sm,
          alignItems: "center", justifyContent: "center", backgroundColor: palette().canvasSubtle,
        }}>
          <Icon name={remote() ? "globe" : row().transport.toLowerCase() === "stdio" ? "terminal" : "plug"}
            size={16} color={palette().textMuted} />
        </View>
        <Text style={{ ...textStyle("body"), fontWeight: uiFontWeight("500"), minWidth: 0, flexShrink: 1, ...singleLine }}>
          {row().name}
        </Text>
      </View>
      <Text style={{ ...textStyle("mono"), ...singleLine }}>{transportLabel(row())}</Text>
      <McpServerStatus row={row()} testID={`mcp-row-status-${id()}`} />
    </View>
    <View style={actionsStyle}>
      <If when={stopped()} else={<IconButton icon="stop" size={actionSize()} iconSize={16} tooltip={tr("common.stop")}
        testID={`mcp-stop-${id()}`} accessibilityLabel={tr("common.stop")} disabled={mcpActionsLocked() || status() === "stopping"} onPress={() => void stopMcpServer(id())} />}>
        <IconButton icon="play" size={actionSize()} iconSize={16} tooltip={startLabel()} testID={`mcp-start-${id()}`} accessibilityLabel={startLabel()}
          disabled={mcpActionsLocked() || !canStart()} onPress={start} />
      </If>
      <IconButton icon="more" size={actionSize()} iconSize={16} tooltip={tr("settings.mcp.serverActions")}
        testID={`mcp-actions-${id()}`} accessibilityLabel={tr("settings.mcp.serverActions")} buttonRef={menuAnchor.set}
        active={menuOpen()} expanded={menuOpen()} disabled={mcpActionsLocked()} onPress={() => menuOpen.set(!menuOpen())} />
    </View>
    <DropdownMenu open={menuOpen() && !mcpActionsLocked()} anchor={menuAnchor()} align="end" onClose={() => menuOpen.set(false)}
      items={[
        { id: "details", label: tr("common.details"), icon: "info", onSelect: props.onDetails },
        ...(canEdit() ? [{ id: "edit", label: tr("common.edit"), icon: "edit" as const,
          testID: `mcp-edit-${id()}`, onSelect: () => openMcpDraft(id()) }] : []),
        ...(remote() ? [{ id: "auth", label: tr("settings.mcp.manageAuth"), icon: "key" as const,
          testID: `mcp-auth-${id()}`, onSelect: () => openMcpAuth(id()) }] : []),
        ...(connected() ? [{ id: "resources", label: tr("settings.mcp.resources"), icon: "database" as const,
          testID: `mcp-resources-${id()}`, onSelect: () => void openMcpResources(id()) }] : []),
        ...(row().enabled ? [{ id: "restart", label: tr("common.restart"), icon: "refresh" as const,
          testID: `mcp-restart-${id()}`, disabled: !canStart() || status() === "stopping",
          onSelect: () => needsOAuth() ? openMcpAuth(id(), { start: true }) : void restartMcpServer(id()) }] : []),
        ...(!row().enabled && canEdit() ? [{ id: "enable", label: tr("common.enable"), icon: "check" as const,
          testID: `mcp-enable-${id()}`, onSelect: () => void enableMcpServer(id()) }] : []),
        { id: "delete", label: tr("common.delete"), icon: "trash", danger: true, confirmDelete: true, separator: true,
          testID: `mcp-delete-${id()}`, confirmTestID: `mcp-delete-confirm-${id()}`,
          confirmAccessibilityLabel: tr("common.confirm"),
          onSelect: () => void deleteMcpServer(id()) },
      ]} />
  </View>;
}

export function McpServerList() {
  const width = signal(0);
  const compact = () => width() < LIST_COMPACT_WIDTH;
  const selectedId = signal<string | null>(null);
  const selectedRow = computed(() => mcpServerRows().find(row => row.id === selectedId()));
  const closeDetails = () => selectedId.set(null);
  return <View style={{ gap: space.md }} onLayout={event => width.set(event.bounds.size.width)}>
    <If when={mcpListError()}>{error => <View style={{ gap: space.xs }}>
      <FloatingNotice tone="warning" message={tr(mcpServerRows().length ? "settings.mcp.staleList" : "settings.mcp.listFailed")}
        actionLabel={tr("common.retry")} onAction={() => void refreshMcpServers()} />
      <Text style={textStyle("caption")}>{localizeHostError(error(), "mcp")}</Text>
    </View>}</If>
    <If when={mcpServerRows().length > 0}>
      <View>
        <If when={!compact()}>
          <View style={{
            ...rowStyle, minHeight: controlHeight.md,
          }}>
            <View style={{ ...columnsStyle, gridTemplateColumns: desktopColumns }}>
              <Text style={textStyle("caption")}>{tr("common.name")}</Text>
              <Text style={textStyle("caption")}>{tr("settings.mcp.transport")}</Text>
              <Text style={textStyle("caption")}>{tr("common.status")}</Text>
            </View>
            <View style={{
              ...actionsStyle, width: controlHeight.md * 2 + space.xs, justifyContent: "center",
            }}>
              <Text style={textStyle("caption")}>{tr("common.actions")}</Text>
            </View>
          </View>
        </If>
        <Each of={mcpServerRows()} key={row => row.id}>
          {(row, index) => <McpServerItem row={row()} first={index() === 0} compact={compact()}
            onDetails={() => selectedId.set(row().id)} />}
        </Each>
      </View>
    </If>
    <If when={selectedRow()}>{row => <McpServerDetails row={row()} onClose={closeDetails} />}</If>
  </View>;
}
