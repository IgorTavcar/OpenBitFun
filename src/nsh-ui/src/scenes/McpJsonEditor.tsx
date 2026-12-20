import { Text } from "nsh";
import { localizeHostError, tr } from "../i18n";
import {
  canSaveMcpJson, mcpBusy, mcpDocumentLoaded, mcpJsonConflict, mcpJsonDirty, mcpJsonNotice,
  mcpJsonOpen, mcpJsonText, mcpJsonValidation, mcpJsonWritable, updateMcpJson,
} from "../mcpStore";
import { textStyle } from "../theme";
import { stateColor } from "../ui/fleet";
import { FloatingNotice } from "../ui/overlays";
import { JsonConfigDialog } from "./JsonConfigDialog";

export function McpJsonEditor(props: { onClose: () => void; onReload: () => void; onSave: () => void }) {
  const saving = () => mcpBusy() === "mcp-json";
  const validationMessage = () => {
    const issue = mcpJsonValidation();
    if (!issue || !mcpJsonWritable()) return "";
    return "syntax" in issue ? tr("settings.mcp.jsonInvalid", { error: issue.syntax }) : tr("settings.mcp.jsonMissingServers");
  };
  const status = () => {
    if (saving()) return tr("common.saving");
    if (!mcpDocumentLoaded()) return tr("common.loading");
    if (mcpJsonConflict() || mcpJsonNotice()) return tr("settings.mcp.jsonNotSaved");
    if (mcpJsonDirty()) return tr("settings.unsaved.title");
    return mcpJsonWritable() ? tr("common.saved") : "";
  };

  return <JsonConfigDialog open={mcpJsonOpen()} ready={mcpJsonWritable()} dirty={mcpJsonDirty()} saving={saving()}
    title={tr("settings.mcp.jsonEditorTitle")} subtitle={tr("settings.mcp.jsonEditorDescription")}
    dialogLabel="mcp-json-editor" inputLabel="mcp-json" status={status()}
    value={mcpJsonText()} readOnly={saving()} canSave={canSaveMcpJson()}
    cancelLabel={tr("common.cancel")} cancelAccessibilityLabel="mcp-json-cancel" saveAccessibilityLabel="mcp-json-save"
    onChange={updateMcpJson} onClose={props.onClose} onCancel={props.onClose} onSave={props.onSave}>
    <If when={mcpJsonConflict()}>
      <FloatingNotice dismissible={false} persistent tone="warning" message={tr("settings.mcp.jsonConflict")}
        actionLabel={tr("settings.mcp.jsonReload")} onAction={props.onReload} />
    </If>
    <If when={mcpDocumentLoaded() && !mcpJsonWritable() && !mcpJsonConflict()}>
      <FloatingNotice tone="warning" message={tr("settings.mcp.jsonUnavailable")}
        actionLabel={tr("settings.mcp.jsonReload")} onAction={props.onReload} />
    </If>
    <If when={mcpJsonNotice()}>{notice => <FloatingNotice tone="danger" message={localizeHostError(notice(), "mcp")} />}</If>
    <If when={validationMessage()}>{message =>
      <Text style={textStyle("caption", { color: stateColor("failed") })}>{message()}</Text>
    }</If>
  </JsonConfigDialog>;
}
