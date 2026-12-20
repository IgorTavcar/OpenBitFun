import { Text, View } from "nsh";
import { tr } from "../i18n";
import { palette, space, textStyle } from "../theme";
import { Button } from "../ui/primitives";
import { pushToast } from "../ui/overlays";

export function regenerateFigure(reference: string, appendDraft: (message: string) => boolean) {
  if (!appendDraft(tr("chat.figures.regeneratePrompt", { reference }))) pushToast(tr("chat.figures.draftUnavailable"), "warning");
}

export function LegacyFigure(props: { text: string; onRegenerate: () => void; title?: string }) {
  return <View style={{ width: "100%", minWidth: 0, maxWidth: "100%", flexShrink: 1, gap: space.sm }}>
    <If when={props.title}><Text style={textStyle("label")}>{props.title}</Text></If>
    <If when={props.text}><Text style={textStyle("body")}>{props.text}</Text></If>
    <Text style={textStyle("caption", { color: palette().textMuted })}>{tr("chat.figures.savedContent")}</Text>
    <Button label={tr("chat.figures.regenerate")} size="sm" variant="ghost" onPress={props.onRegenerate} />
  </View>;
}
