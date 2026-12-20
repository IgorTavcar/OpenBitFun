import { Text, View, type JSX } from "nsh";
import { Editor } from "nsh/base";
import { tr } from "../i18n";
import { bindShortcutById } from "../shortcutsStore";
import { space, textStyle } from "../theme";
import { createEditorStyles } from "../ui/markdown";
import { ModalDialog } from "../ui/overlays";
import { Button } from "../ui/primitives";

interface JsonConfigEditorProps {
  value: string;
  inputLabel: string;
  readOnly: boolean;
  canSave: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
}

function JsonConfigEditor(props: JsonConfigEditorProps) {
  bindShortcutById("file.save", () => {
    if (props.canSave) props.onSave();
    return true;
  });
  return <Editor language="JSON" highlighting lineNumbers tabSize={2}
    value={props.value} onChange={event => props.onChange(event.value)}
    readOnly={props.readOnly} styles={createEditorStyles()}
    accessibilityLabel={props.inputLabel} style={{ height: 300, minWidth: 0 }} />;
}

interface JsonConfigDialogProps extends JsonConfigEditorProps {
  open: boolean;
  ready: boolean;
  dirty: boolean;
  saving: boolean;
  title: string;
  subtitle: string;
  dialogLabel: string;
  status: string;
  cancelLabel: string;
  cancelAccessibilityLabel: string;
  saveAccessibilityLabel: string;
  onClose: () => void;
  onCancel: () => void;
  children?: JSX.Element;
}

export function JsonConfigDialog(props: JsonConfigDialogProps) {
  return <ModalDialog open={props.open} title={props.title} subtitle={props.subtitle} size="lg"
    accessibilityLabel={props.dialogLabel} keepOpenOnBackdrop={props.dirty || props.saving}
    onClose={() => { if (!props.saving) props.onClose(); }}
    footer={<View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, flex: 1 }}>
      <Text style={{ ...textStyle("caption"), flex: 1, minWidth: 0 }}>{props.status}</Text>
      <Button label={props.cancelLabel} variant="secondary" size="sm" disabled={props.saving}
        accessibilityLabel={props.cancelAccessibilityLabel} onPress={props.onCancel} />
      <Button label={tr("settings.mcp.saveJson")} variant="primary" size="sm" loading={props.saving}
        disabled={!props.canSave} accessibilityLabel={props.saveAccessibilityLabel} onPress={props.onSave} />
    </View>}>
    <View style={{ gap: space.sm }}>
      {props.children}
      <If when={props.ready}>
        <JsonConfigEditor value={props.value} inputLabel={props.inputLabel} readOnly={props.readOnly}
          canSave={props.canSave} onChange={props.onChange} onSave={props.onSave} />
      </If>
    </View>
  </ModalDialog>;
}
