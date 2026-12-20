import { Clipboard, Text, View } from "nsh";
import { tr } from "../i18n";
import { fontMono, palette, radii, space, textLineHeight, textSize, textStyle } from "../theme";
import { Icon } from "./icons";
import type { InlineFigureDirective } from "./markdown";
import { pushToast } from "./overlays";
import { Button, IconButton } from "./primitives";

export function InlineFigureCard(props: {
  figure: InlineFigureDirective;
  failed: boolean;
  onRetry: () => void;
  onRegenerate: () => void;
  onOpenPath: (path: string) => void;
}) {
  const title = () => props.figure.title || props.figure.slug;
  return (
    <View
      testID={`inline-figure-${props.figure.slug}`}
      style={{
        flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm,
        paddingHorizontal: space.md, paddingVertical: space.sm,
        borderRadius: radii.md, borderCurve: "continuous", borderWidth: 1,
        borderColor: palette().borderSubtle, backgroundColor: palette().surfaceTertiary,
      }}
    >
      <Icon name="sparkles" size={14} color={palette().accent} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ ...textStyle("label", { color: palette().text }), numberOfLines: 1, textOverflow: "ellipsis" }}>
          {title()}
        </Text>
        <Text style={{
          color: palette().textMuted, fontFamily: fontMono(), fontSize: textSize(11),
          lineHeight: textLineHeight(11, 1.3), numberOfLines: 1, textOverflow: "ellipsis-middle",
        }}>
          {props.figure.path}
        </Text>
      </View>
      <If when={props.failed}>
        <Text style={textStyle("caption")}>{tr("chat.figures.previewUnavailable")}</Text>
        <Button label={tr("common.tryAgain")} size="xs" variant="ghost" onPress={props.onRetry} />
      </If>
      <Button label={tr("chat.figures.regenerate")} size="xs" variant="ghost" onPress={props.onRegenerate} />
      <If when={!props.figure.path.startsWith("openbitfun://")}>
        <Button label={tr("common.open")} variant="ghost" size="xs"
          accessibilityLabel={`open-figure-${props.figure.slug}`} onPress={() => props.onOpenPath(props.figure.path)} />
      </If>
      <IconButton icon="copy" size="xs" tooltip={tr("pane.files.copyPath")}
        accessibilityLabel={tr("pane.files.copyPath")} testID={`copy-figure-${props.figure.slug}`}
        onPress={() => void Clipboard.writeText(props.figure.path).then(
          () => pushToast(tr("common.copied"), "success"),
          () => undefined,
        )}
      />
    </View>
  );
}
