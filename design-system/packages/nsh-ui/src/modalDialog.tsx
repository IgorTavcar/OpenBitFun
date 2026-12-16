import {
  Text, View, cleanup, computed, effect, safeArea, signal, windowSize,
  type JSX, type StyleProp, type ViewProps, type ViewStyle,
} from "nsh";
import { Dialog } from "nsh/base";
import { sizeToken, space, textRecipe, token, useAppearance } from "./appearance";
import {
  DialogBody, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogHeaderActions, DialogHeaderLeading,
  DialogHeading, DialogTitle,
} from "./feedback";
import { ModalFormContext, type ModalFormBinding } from "./modalForm";
import { ToastHost, type ToastHostProps } from "./notifications";
import { registerEscapeDismiss } from "./overlayStack";
import { createSheetMotion } from "./sheetMotion";
import { overlayFrameStyle } from "./surfaces";

export type ModalSize = "sm" | "md" | "lg" | "xl";
const dialogWidths = {
  sm: "maxInlineSizeSmall", md: "maxInlineSizeMedium", lg: "maxInlineSizeLarge", xl: "maxInlineSizeXlarge",
} as const;
const dialogSize = (name: string) => sizeToken("overlay.dialog." + name);

/** How long a first Escape over typed input waits for the second one. */
const ESCAPE_CONFIRM_MS = 2500;
/** Within this window a repeated Escape is the same press heard by two listeners. */
const ESCAPE_SAME_PRESS_MS = 150;

export interface ModalHeaderProps {
  title: string;
  titleSize?: "sm" | "md";
  subtitle?: string;
  leading?: JSX.Element;
  right?: JSX.Element;
  onClose?: () => void;
  compact?: boolean;
  closeHitSlop?: ViewProps["hitSlop"];
}

export function ModalHeader(props: ModalHeaderProps) {
  const hasSubtitle = () => Boolean(props.subtitle);
  return <DialogHeader title={props.title} style={{ alignItems: hasSubtitle() ? "flex-start" : "center", gap: space(3),
      paddingHorizontal: props.compact ? space(4) : dialogSize("headerPaddingInline"),
      paddingTop: props.compact ? space(4) : dialogSize("headerPaddingBlockStart"),
      paddingBottom: props.compact ? space(3) : dialogSize("headerPaddingBlockEnd") }}>
      <If when={props.leading != null}>
        <DialogHeaderLeading style={{ marginLeft: -space(1), marginTop: hasSubtitle() ? -2 : 0 }}>{props.leading}</DialogHeaderLeading>
      </If>
      <DialogHeading style={{ gap: 1 }}>
        <DialogTitle style={textRecipe(props.titleSize === "sm" ? "type.heading.panel" : "type.heading.dialog")}>{props.title}</DialogTitle>
        <If when={props.subtitle}>{subtitle => <DialogDescription style={textRecipe("type.body.xs")}>{subtitle()}</DialogDescription>}</If>
      </DialogHeading>
      <If when={props.right != null}><DialogHeaderActions>{props.right}</DialogHeaderActions></If>
      <If when={props.onClose}>
        <DialogClose label="modal-close" onPress={() => props.onClose?.()} size={sizeToken("control.height.sm")} iconSize={15}
          iconColor={token("color.content.muted")} hitSlop={props.closeHitSlop}
          style={{ marginTop: hasSubtitle() ? -2 : 0, marginRight: -space(1), flexShrink: 0 }} />
      </If>
  </DialogHeader>;
}

export interface ModalBodyProps {
  children?: JSX.Element;
  style?: StyleProp<ViewStyle>;
  hasHeader?: boolean;
  padding?: number;
  /** Whether the modal body itself scrolls (default true). Set false for self-scrolling viewports (DiffView, WebView, split panes). */
  scrollable?: boolean;
  compact?: boolean;
  scrollbarLabel?: string;
}

export function ModalBody(props: ModalBodyProps) {
  const paddingStyle = (): ViewStyle => ({
    paddingHorizontal: props.padding ?? (props.compact ? space(4) : dialogSize("contentPaddingLg")),
    paddingTop: props.hasHeader ? 0 : props.padding ?? (props.compact ? space(4) : dialogSize("contentPaddingLg")),
    paddingBottom: props.padding ?? (props.compact ? space(4) : dialogSize("contentPaddingLg")),
    gap: space(4),
  });
  return <DialogBody scroll={props.scrollable} style={props.style} contentStyle={paddingStyle()}
        scrollbar={{
          mode: "always",
          minThumbLength: 40,
          vertical: {
            accessibilityLabel: props.scrollbarLabel,
            style: { position: "absolute", top: 0, bottom: 0, right: 0, width: 12, paddingHorizontal: 3, paddingVertical: 4 },
            thumbStyle: { borderRadius: sizeToken("radius.pill"), backgroundColor: token("color.scrollbar.thumbHover") },
          },
        }}>{props.children}</DialogBody>;
}

export interface ModalFooterProps {
  children?: JSX.Element;
  onHeightChange?: (height: number) => void;
  compact?: boolean;
}

export function ModalFooter(props: ModalFooterProps) {
  return (
    <DialogFooter
      onLayout={event => props.onHeightChange?.(event.bounds.size.height)}
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "flex-end",
        gap: space(2),
        paddingHorizontal: props.compact ? space(4) : dialogSize("footerPaddingInline"),
        paddingTop: space(3),
        paddingBottom: props.compact ? space(3) + safeArea().bottom : dialogSize("footerPaddingBlockEnd"),
        borderTopWidth: 1,
        borderColor: token("color.border.subtle"),
        backgroundColor: token("color.surface.raised"),
      }}
    >
      {props.children}
    </DialogFooter>
  );
}

export interface ModalDialogProps extends Pick<ModalHeaderProps, "compact" | "closeHitSlop" | "titleSize"> {
  instantMotion?: boolean;
  labels?: { scrollbar: string; confirmDiscard: string };
  notificationOptions?: Pick<ToastHostProps, "copyLabel" | "copiedLabel" | "onCopy" | "surfaceColor">;
  open: boolean;
  title?: string;
  subtitle?: string;
  leading?: JSX.Element;
  headerActions?: JSX.Element;
  hideCloseButton?: boolean;
  size?: ModalSize;
  /** Keep the card at this height, capped by the viewport, while its body scrolls. */
  height?: number;
  bodyPadding?: number;
  backdrop?: "frosted";
  /** Whether the modal body itself scrolls (default true). Set false when children own scrolling (DiffView, WebView, inner Scroll). */
  scrollable?: boolean;
  footer?: JSX.Element;
  closeOnBackdropPress?: boolean;
  closeOnEscape?: boolean;
  /**
   * Keep the dialog on a click beside it even before anything is typed: a flow
   * that is waiting on something outside the app (a code in the mail, a browser
   * sign-in) would otherwise be lost to a stray click.
   */
  keepOpenOnBackdrop?: boolean;
  /** The dialog's primary action: Return in a single-line field without its own submit runs it. */
  onSubmit?: () => void;
  /**
   * What is typed here survives closing (kept in a store and shown again on the
   * next opening), so Escape closes at once even after an edit.
   */
  keepsInputOnClose?: boolean;
  accessibilityLabel?: string;
  onClose: () => void;
  children?: JSX.Element;
}

function ModalCard(props: ModalDialogProps & {
  onEscapeKey: () => void;
  escapeArmed: () => boolean;
  onFooterHeight: (height: number) => void;
  onSheetHeight: (height: number) => void;
  sheet: ReturnType<typeof createSheetMotion>;
}) {
  // Centered modal on desktop; full-travel 1:1 draggable bottom sheet on phone (<720).
  effect(() => {
    if (!props.open || props.closeOnEscape === false) return;
    return registerEscapeDismiss(() => props.onEscapeKey());
  });
  const frame = computed(() => overlayFrameStyle("dialog"));
  return (
    <View
      role="dialog"
      accessibilityLabel={props.accessibilityLabel ?? props.title ?? "Dialog"}
      accessibilityElementsHidden={!props.open}
      onLayout={event => {
        if (event.bounds.size.height > 0) props.onSheetHeight(event.bounds.size.height);
      }}
      style={{
        ...frame(),
        width: "100%",
        maxWidth: props.compact ? "100%" : dialogSize(dialogWidths[props.size ?? "md"]),
        height: props.height,
        maxHeight: props.compact ? "90%" : "100%",
        flexShrink: 1,
        borderBottomLeftRadius: props.compact ? 0 : frame().borderRadius,
        borderBottomRightRadius: props.compact ? 0 : frame().borderRadius,
        borderBottomWidth: props.compact ? 0 : frame().borderWidth,
        boxShadow: props.backdrop === "frosted" ? undefined : frame().boxShadow,
        overflow: "hidden",
        flexDirection: "column",
        paddingBottom: props.compact && !props.footer ? safeArea().bottom : 0,
        transformOrigin: props.compact ? "bottom center" : "center",
        opacity: props.sheet.surfaceOpacity(),
        transform: props.backdrop === "frosted" && !props.compact ? undefined : props.sheet.surfaceTransform(),
        pointerEvents: props.open ? "auto" : "none",
      }}
    >
      <View {...(props.compact ? props.sheet.panHandlers : {})} style={{ flexShrink: 0 }}>
        <If when={props.compact}>
          <View
            accessibilityLabel="sheet-drag-handle"
            style={{ alignItems: "center", paddingTop: space(2), paddingBottom: space(1), flexShrink: 0 }}
          >
            <View
              style={{
                width: 36,
                height: 4,
                borderRadius: sizeToken("radius.pill"),
                backgroundColor: token("color.border.strong"),
              }}
            />
          </View>
        </If>
        <If when={props.title ?? ""}>
          {titleText => (
            <ModalHeader
              title={titleText()}
              titleSize={props.titleSize}
              compact={props.compact}
              closeHitSlop={props.closeHitSlop}
              subtitle={props.subtitle}
              leading={props.leading}
              right={props.headerActions}
              onClose={props.hideCloseButton ? undefined : props.onClose}
            />
          )}
        </If>
      </View>
      <ModalBody
        compact={props.compact}
        scrollbarLabel={props.labels?.scrollbar}
        hasHeader={Boolean(props.title)}
        padding={props.bodyPadding}
        scrollable={props.scrollable}
        style={props.height === undefined ? undefined : { flexGrow: 1 }}
      >
        {props.children}
      </ModalBody>
      <If when={props.escapeArmed() && props.labels?.confirmDiscard}>
        <Text
          accessibilityLabel="modal-escape-again"
          style={{
            alignSelf: "center",
            paddingHorizontal: space(4),
            paddingTop: space(2),
            color: token("color.content.muted"),
            fontSize: (useAppearance().scaleText?.(12) ?? 12),
            lineHeight: Math.round((useAppearance().scaleText?.(12) ?? 12) * 1.4),
            textAlign: "center",
          }}
        >
          {props.labels?.confirmDiscard}
        </Text>
      </If>
      <If when={Boolean(props.footer)}>
        <ModalFooter compact={props.compact} onHeightChange={props.onFooterHeight}>{props.footer}</ModalFooter>
      </If>
    </View>
  );
}

export function ModalDialog(props: ModalDialogProps) {
  const footerHeight = signal(0);
  const toastOffset = () => props.compact && props.footer ? Math.max(0, footerHeight() - safeArea().bottom) : 0;
  const sheetHeight = signal(0);
  // Once someone typed into the dialog, a click on the backdrop no longer closes it,
  // and Escape asks to be pressed a second time before it throws the input away.
  const edited = signal(false);
  /** A first Escape over typed input happened: the hint shows. */
  const escapeArmed = signal(false);
  /** The second Escape may close: set a moment after the first, so one key press heard twice never closes. */
  const escapeConfirmable = signal(false);
  let escapeArmTimer: ReturnType<typeof setTimeout> | null = null;
  let escapeReadyTimer: ReturnType<typeof setTimeout> | null = null;
  let autoFocusClaimed = false;
  const disarmEscape = () => {
    if (escapeArmTimer !== null) clearTimeout(escapeArmTimer);
    if (escapeReadyTimer !== null) clearTimeout(escapeReadyTimer);
    escapeArmTimer = null;
    escapeReadyTimer = null;
    if (escapeArmed()) escapeArmed.set(false);
    if (escapeConfirmable()) escapeConfirmable.set(false);
  };
  const armEscape = () => {
    disarmEscape();
    escapeArmed.set(true);
    escapeReadyTimer = setTimeout(() => {
      escapeReadyTimer = null;
      escapeConfirmable.set(true);
    }, ESCAPE_SAME_PRESS_MS);
    escapeArmTimer = setTimeout(() => {
      escapeArmTimer = null;
      disarmEscape();
    }, ESCAPE_CONFIRM_MS);
  };
  /** Input that closing would lose. */
  const guarded = (): boolean => edited() && !props.keepsInputOnClose;
  const escapeKey = (): void => {
    if (props.closeOnEscape === false) return;
    if (guarded() && !escapeConfirmable()) {
      if (!escapeArmed()) armEscape();
      return;
    }
    props.onClose();
  };
  /** A click beside the card: closes only a dialog with nothing typed and nothing under way. */
  const backdropPress = (): void => {
    if ((props.closeOnBackdropPress ?? true) && !edited() && !props.keepOpenOnBackdrop) props.onClose();
  };
  cleanup(disarmEscape);
  effect(() => {
    if (!props.open) {
      edited.set(false);
      autoFocusClaimed = false;
      disarmEscape();
    }
  });
  const sheet = createSheetMotion({
    open: () => props.open,
    compact: () => Boolean(props.compact),
    instant: () => Boolean(props.instantMotion),
    edge: () => (props.compact ? "bottom" : "center"),
    extent: () => Math.max(280, sheetHeight() || Math.round(windowSize().height * 0.72)),
    canDismiss: () => (props.closeOnBackdropPress ?? true) && !edited() && !props.keepOpenOnBackdrop,
    onDismiss: () => props.onClose(),
  });
  const form: ModalFormBinding = {
    markEdited: () => {
      if (!edited()) edited.set(true);
    },
    claimAutoFocus: () => {
      // On a phone the keyboard would cover the sheet the moment it opens.
      if (autoFocusClaimed || props.compact) return false;
      autoFocusClaimed = true;
      return true;
    },
    submit: () => props.onSubmit?.(),
    hasSubmit: () => Boolean(props.onSubmit),
  };
  return (
    <If when={sheet.present()}>
      <Dialog
        open={sheet.present()}
        animation="none"
        autoFocus={!props.compact}
        accessibilityLabel={props.accessibilityLabel ?? props.title ?? "Dialog"}
        // A transparent view handles outside presses separately from Escape, back and swipe.
        closeOnBackdropPress={false}
        // Escape, back and swipe arrive as cancel attempts and are decided here, in one
        // place: the dialog never closes itself, so `open` and what shows cannot drift.
        closeOnEscape={false}
        onOpenChange={event => {
          if (!event.open) props.onClose();
        }}
        onCancel={escapeKey}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          paddingTop: (props.compact ? 0 : sizeToken("space.6")) + safeArea().top,
          paddingBottom: props.compact ? 0 : sizeToken("space.6") + safeArea().bottom,
          paddingLeft: props.compact ? 0 : sizeToken("space.6") + safeArea().left,
          paddingRight: props.compact ? 0 : sizeToken("space.6") + safeArea().right,
          alignItems: props.compact ? "stretch" : "center",
          justifyContent: props.compact ? "flex-end" : "center",
          pointerEvents: props.open ? "box-none" : "none",
        }}
      >
        <View
          testID={`${props.accessibilityLabel ?? "dialog"}-backdrop`}
          focusable={false}
          onPress={props.open ? backdropPress : undefined}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            pointerEvents: props.open ? "auto" : "none",
            opacity: props.backdrop === "frosted" ? sheet.backdropOpacity : undefined,
            backgroundColor: props.backdrop === "frosted" ? token("color.overlay.scrim") : undefined,
            backdropFilter: props.backdrop === "frosted"
              ? token("effect.blur.medium") : undefined,
          }}
        />
        {/* Bottom sheets reserve their measured footer so notices cannot cover actions. */}
        <ToastHost {...props.notificationOptions} inOverlay compact={props.compact} bottomOffset={toastOffset()} />
        <ModalFormContext.Provider value={form}>
          <ModalCard
            {...props}
            onEscapeKey={escapeKey}
            escapeArmed={escapeArmed}
            onFooterHeight={footerHeight.set}
            onSheetHeight={sheetHeight.set}
            sheet={sheet}
          />
        </ModalFormContext.Provider>
      </Dialog>
    </If>
  );
}
