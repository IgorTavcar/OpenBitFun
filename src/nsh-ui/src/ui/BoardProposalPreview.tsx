import { cleanup, Image, signal, View, type Size } from "nsh";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { ScrollArea } from "../../../../design-system/packages/nsh-ui/src/content";
import { Button } from "../../../../design-system/packages/nsh-ui/src/controls";
import { tr } from "../i18n";
import { componentAppearance, palette } from "../theme";
import { registerEscapeDismiss } from "./overlays";

export interface BoardPreview {
  id: string;
  background: string;
  picture: { src: string; width: number; height: number } | null;
}

export function readBoardPreview(value: Partial<BoardPreview>): BoardPreview | null {
  if (typeof value.id !== "string" || typeof value.background !== "string") return null;
  const picture = value.picture;
  if (picture === null) return { id: value.id, background: value.background, picture };
  if (!picture || typeof picture.src !== "string" || !/^data:image\/(?:svg\+xml|png);base64,/.test(picture.src)
    || !Number.isFinite(picture.width) || picture.width <= 0 || !Number.isFinite(picture.height) || picture.height <= 0) return null;
  return { id: value.id, background: value.background, picture };
}

export function BoardProposalPreview(props: {
  preview: BoardPreview;
  viewport: Size;
  onClose: () => void;
  onError: () => void;
}) {
  const expanded = signal(false);
  const width = () => Math.max(props.viewport.width, expanded() ? props.preview.picture?.width ?? 0 : 0);
  const height = () => Math.max(props.viewport.height, expanded() ? props.preview.picture?.height ?? 0 : 0);
  const scrollbars = () => expanded() ? "always" : "hidden";
  cleanup(registerEscapeDismiss(props.onClose));
  return (
    <UiTheme.Provider value={componentAppearance()}>
      <View role="region" accessibilityLabel={tr("board.preview")} testID="whiteboard-proposal-preview"
        style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: props.preview.background || palette().canvas }}>
        <If when={props.preview.picture}>{picture =>
          <ScrollArea style={{ flex: 1, minHeight: 0 }} scrollbarVisibility={scrollbars()}>
            <ScrollArea orientation="horizontal" style={{ height: height(), flexShrink: 0 }} scrollbarVisibility={scrollbars()}>
              <Button testID="whiteboard-preview-scale" label={tr("board.preview")} variant="quiet"
                expanded={expanded()} hoverStyle={{ backgroundColor: "transparent" }} activeStyle={{ backgroundColor: "transparent" }}
                onPress={() => expanded.update(value => !value)}
                style={{ width: width(), height: height(), paddingHorizontal: 0, borderRadius: 0, cursor: expanded() ? "zoom-out" : "zoom-in" }}>
                <Image src={picture().src} accessibilityElementsHidden onError={props.onError}
                  fadeDuration={0} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
              </Button>
            </ScrollArea>
          </ScrollArea>
        }</If>
      </View>
    </UiTheme.Provider>
  );
}
