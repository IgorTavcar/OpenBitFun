// Desktop account menu › LAN WebUI modal.
//
// Presents the scannable QR code, copyable authenticated LAN URL, and a direct
// "Open in browser" button for this host's local/LAN OBP web UI listener.

import { Clipboard, computed, signal, Text, View } from "nsh";
import { tr } from "../i18n";
import {
  loadObpStatus,
  obpBusy,
  obpError,
  obpErrorMessage,
  obpStatus,
  openOwnerBrowser,
  preferredWebUiUrl,
} from "../obpStore";
import { compactLayout, controlHeight, palette, radii, space, textStyle } from "../theme";
import { ModalDialog, pushToast } from "./overlays";
import { Button, InlineBanner } from "./primitives";
import { QrCodeView } from "./studio";

export const lanWebUiDialogOpen = signal(false);

export function openLanWebUiDialog(): void {
  lanWebUiDialogOpen.set(true);
  void loadObpStatus();
}

export function closeLanWebUiDialog(): void {
  lanWebUiDialogOpen.set(false);
}

async function copyUrl(url: string): Promise<void> {
  try {
    await Clipboard.writeText(url);
    pushToast(tr("phone.copied"), "success");
  } catch {
    pushToast(tr("phone.copyFailed"), "danger");
  }
}

async function openInBrowser(url: string): Promise<void> {
  const opened = await openOwnerBrowser(url);
  if (!opened) {
    const code = obpError();
    pushToast(code ? obpErrorMessage(code) : tr("phone.openFailed", { url }), "warning");
  }
}

export function LanWebUiDialog() {
  const readyUrl = computed(() => {
    const status = obpStatus();
    if (!status || !status.available || !status.webUi) return null;
    return preferredWebUiUrl(status);
  });

  const statusProblem = computed(() => {
    const code = obpError();
    if (code) return obpErrorMessage(code);
    const status = obpStatus();
    if (!status) return null;
    if (!status.available) return obpErrorMessage(status.unavailableReason || "obp_unavailable");
    if (!status.webUi) return obpErrorMessage("obp_no_web_ui");
    if (!preferredWebUiUrl(status)) return obpErrorMessage("obp_no_loopback");
    return null;
  });

  const isLoopbackFallback = computed(() => {
    const status = obpStatus();
    return Boolean(status?.available && status.webUi && !status.lanOwnerUrl && status.ownerUrl);
  });

  const loading = computed(() => !obpError() && obpStatus() === null);

  return (
    <ModalDialog
      open={lanWebUiDialogOpen()}
      title={tr("devices.obp.lanWebUi")}
      size="sm"
      accessibilityLabel="lan-webui-modal"
      onClose={closeLanWebUiDialog}
    >
      <View
        style={{
          alignItems: "center",
          gap: space.md,
          minWidth: 0,
          paddingVertical: space.xs,
        }}
      >
        <If when={loading()}>
          <Text
            accessibilityLabel="lan-webui-loading"
            style={{
              ...textStyle("body", { color: palette().textMuted }),
              paddingVertical: space.xl,
            }}
          >
            {tr("common.loading")}
          </Text>
        </If>

        <If when={statusProblem()}>
          {message => (
            <View style={{ width: "100%", maxWidth: 360 }}>
              <InlineBanner tone="warning" message={message()} accessibilityLabel="lan-webui-error" />
            </View>
          )}
        </If>

        <If when={readyUrl()}>
          {url => (
            <View
              style={{
                width: "100%",
                maxWidth: 360,
                alignItems: "center",
                gap: space.md,
                minWidth: 0,
              }}
            >
              <QrCodeView
                value={url()}
                size={compactLayout() ? 176 : 196}
                accessibilityLabel="lan-webui-qr"
              />

              <View style={{ width: "100%", gap: space.xs, minWidth: 0 }}>
                <View
                  style={{
                    boxSizing: "border-box",
                    width: "100%",
                    minHeight: controlHeight.md,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.xs,
                    paddingLeft: space.md,
                    paddingRight: space.xs,
                    borderRadius: radii.md,
                    borderCurve: "continuous",
                    borderWidth: 1,
                    borderColor: palette().borderSubtle,
                    backgroundColor: palette().inputBg,
                  }}
                >
                  <Text
                    accessibilityLabel="lan-webui-url"
                    style={{
                      ...textStyle("body", { color: palette().text, tabular: true }),
                      flex: 1,
                      minWidth: 0,
                      userSelect: "text",
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {url()}
                  </Text>
                  <Button
                    label={tr("phone.copy")}
                    variant="ghost"
                    size="sm"
                    leadingIcon="copy"
                    accessibilityLabel="lan-webui-copy-url"
                    onPress={() => void copyUrl(url())}
                  />
                </View>

                <If when={isLoopbackFallback()}>
                  <Text
                    accessibilityLabel="lan-webui-fallback-note"
                    style={{
                      ...textStyle("caption", { color: palette().textMuted }),
                      textAlign: "center",
                    }}
                  >
                    {tr("devices.obp.lanUnavailableFallback")}
                  </Text>
                </If>
              </View>

              <Button
                label={tr("devices.obp.openBrowser")}
                variant="primary"
                size="sm"
                fullWidth
                leadingIcon="external-link"
                disabled={obpBusy()}
                accessibilityLabel="lan-webui-open-browser"
                onPress={() => void openInBrowser(url())}
              />
            </View>
          )}
        </If>
      </View>
    </ModalDialog>
  );
}
