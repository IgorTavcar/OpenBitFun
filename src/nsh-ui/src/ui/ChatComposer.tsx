import { type JSX, type ViewRef } from "nsh";
import { ChatComposer as SharedChatComposer } from "../../../../design-system/packages/nsh-ui/src/flowChat";
import { designTokens } from "../generated/designTokens";
import { compactLayout, elevationShadow, layout, palette, radii, space } from "../theme";
import { MOTION_DURATION, paintTransition } from "./motion";
import { phoneGlassStyle } from "./phone/PhoneMaterial";
import { nativeIOSPhone } from "./phone/phoneTokens";

export const chatComposerMetrics = designTokens.metrics.chatComposer;
export const CHAT_COMPOSER_MAX_LINES = 5;

export function ChatComposer(props: {
  editor: JSX.Element;
  header?: JSX.Element;
  startActions: JSX.Element;
  endActions: JSX.Element;
  attachmentStrip?: JSX.Element;
  contextBar?: JSX.Element;
  cardRef?: (view: ViewRef | null) => void;
  dragging?: boolean;
  compact?: boolean;
}) {
  const glass = nativeIOSPhone();
  return (
    <SharedChatComposer
      surfaceRef={props.cardRef}
      testID="chat-composer-surface"
      layout={props.compact ? "compact" : "expanded"}
      dragging={props.dragging}
      header={props.header}
      editor={props.editor}
      startActions={props.startActions}
      endActions={props.endActions}
      attachmentStrip={props.attachmentStrip}
      contextBar={props.contextBar}
      paint={{
        surface: palette().panelRaised,
        border: palette().borderSubtle,
        hoverBorder: palette().border,
        focusBorder: palette().fieldFocusBorder,
        dragFill: palette().accentSoft,
        dragBorder: palette().accent,
        shadow: palette().shadowComposer,
        focusShadow: glass ? palette().shadowComposerFocus : palette().shadowComposer,
        borderless: glass,
      }}
      bodyStyle={props.compact ? undefined : compactLayout() ? {
        // Keep a full line for drafts above the thumb controls on small screens.
        minHeight: layout.touchTarget * 2,
        paddingTop: space.sm,
        paddingBottom: space.xs,
        paddingHorizontal: space.md,
        gridTemplateRows: "auto auto",
        rowGap: 0,
        columnGap: space.xs,
      } : {
        // Let the draft set the first row's height, including wrapped text and attachments.
        paddingTop: space.md,
        paddingBottom: space.sm,
        paddingHorizontal: space.md,
        gridTemplateRows: "auto auto",
        rowGap: space.sm,
        columnGap: space.sm,
      }}
      editorStyle={props.compact ? undefined : { minHeight: chatComposerMetrics.compactTrackHeight }}
      style={[paintTransition(MOTION_DURATION.fast),
        { borderRadius: radii.xl },
        props.contextBar != null ? { minHeight: chatComposerMetrics.expandedHeight - space.md } : undefined,
        glass ? {
          ...phoneGlassStyle,
          borderRadius: space.xxl,
          ...(props.dragging ? {} : { borderWidth: 0 }),
          boxShadow: elevationShadow(1, { focused: true }),
          overflow: "visible",
        } : undefined]}
    />
  );
}
