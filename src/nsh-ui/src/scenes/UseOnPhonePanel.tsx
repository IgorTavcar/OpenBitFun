// Settings › Devices and chat apps › Open on your phone.
//
// A phone or any browser opens the OpenBitFun web controller (or the phone
// app); the connection runs through the server gateway and is end-to-end
// encrypted to this backend. The sheet is the QR of the address, the address
// with Copy and Open, and one security line.

import { Clipboard, openUrl, Text, View } from "nsh";
import { tr } from "../i18n";
import { WEB_CONTROLLER_URL, webControllerLabel } from "../phoneStore";
import { compactLayout, layout, palette, radii, space, textStyle } from "../theme";
import { Icon } from "../ui/icons";
import { pushToast } from "../ui/overlays";
import { Button } from "../ui/primitives";
import { QrCodeView } from "../ui/studio";

async function copy(text: string): Promise<void> {
  try {
    await Clipboard.writeText(text);
    pushToast(tr("phone.copied"), "success");
  } catch {
    pushToast(tr("phone.copyFailed"), "danger");
  }
}

function open(url: string): void {
  void openUrl(url).catch(() => pushToast(tr("phone.openFailed", { url }), "danger"));
}

/** Keep the complete address selectable, even with longer action labels. */
function AddressRow() {
  return (
    <View
      accessibilityLabel="phone-web-controller"
      style={{
        boxSizing: "border-box",
        width: "100%",
        maxWidth: 360,
        alignItems: "center",
        gap: space.xs,
        paddingTop: space.md,
        paddingHorizontal: space.sm,
        paddingBottom: space.xs,
        borderRadius: radii.md,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().inputBg,
      }}
    >
      <Text
        accessibilityLabel="phone-url"
        style={{
          ...textStyle("mono", { color: palette().text }),
          maxWidth: "100%",
          textAlign: "center",
          userSelect: "text",
        }}
      >
        {WEB_CONTROLLER_URL}
      </Text>
      <View style={{ width: "100%", flexDirection: "row", gap: space.xs }}>
        <Button
          label={tr("phone.copy")}
          variant="ghost"
          size="sm"
          style={{ flex: 1, minHeight: compactLayout() ? layout.touchTarget : undefined }}
          leadingIcon="copy"
          accessibilityLabel="phone-copy-url"
          onPress={() => void copy(WEB_CONTROLLER_URL)}
        />
        <Button
          label={tr("phone.open")}
          variant="ghost"
          size="sm"
          style={{ flex: 1, minHeight: compactLayout() ? layout.touchTarget : undefined }}
          leadingIcon="external-link"
          accessibilityLabel="phone-open-url"
          onPress={() => open(WEB_CONTROLLER_URL)}
        />
      </View>
    </View>
  );
}

/** The body of the "Open on your phone" sheet. */
export function UseOnPhonePanel() {
  return (
    <View
      accessibilityLabel="use-on-phone"
      style={{ alignItems: "center", gap: space.lg, minWidth: 0, paddingVertical: space.xs }}
    >
      <Text
        style={{
          ...textStyle("label", { color: palette().textSecondary }),
          fontWeight: "400",
          textAlign: "center",
          maxWidth: 360,
        }}
      >
        {tr("phone.intro", { url: webControllerLabel() })}
      </Text>
      <QrCodeView value={WEB_CONTROLLER_URL} size={compactLayout() ? 176 : 192} accessibilityLabel="phone-qr" />
      <AddressRow />
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs, maxWidth: 360 }}>
        <Icon name="shield" size={12} color={palette().textMuted} />
        <Text style={{ ...textStyle("caption", { color: palette().textMuted }), flexShrink: 1, textAlign: "center" }}>
          {tr("phone.footnote")}
        </Text>
      </View>
    </View>
  );
}
