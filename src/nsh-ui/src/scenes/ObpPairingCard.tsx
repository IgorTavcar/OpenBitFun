// Devices scene: "Browser and paired devices" — this backend's own listener.
//
// Mounted in 2.0 Account › Devices when `obp_get_status` reports active paired
// clients so users can inspect the loopback URL and revoke paired browsers/devices.
// Errors are sanitized through `localizeHostError` and destructive revocations
// require explicit confirmation.

import { FloatingNotice } from "../ui/overlays";
import { View } from "nsh";
import { formatRelativeTime } from "../format";
import { tr } from "../i18n";
import {
  loadObpStatus,
  obpBusy,
  obpError,
  obpErrorMessage,
  obpStatus,
  openOwnerBrowser,
  revokeObpClient,
  type ObpPairedClient,
} from "../obpStore";
import { compactLayout, layout } from "../theme";
import { Button, ConfigRow, ConfigSection, InlineBanner, InlineDeleteConfirm } from "../ui/primitives";

function clientDetail(client: ObpPairedClient): string {
  if (client.connected) return tr("devices.obp.clientConnected");
  if (client.lastSeenAtMs) return tr("devices.obp.clientLastSeen", { time: formatRelativeTime(client.lastSeenAtMs) });
  return tr("devices.obp.clientNeverSeen");
}

export function ObpPairingCard(props: { autoload?: boolean } = {}) {
  if (props.autoload !== false) void loadObpStatus();
  return (
    <ConfigSection
      title={tr("devices.obp.title")}
      subtitle={tr("devices.obp.footnote")}
      accessibilityLabel="obp-pairing-card"
      flush
      notice={
        <If when={obpError()}>
          {code => (
            <FloatingNotice
              tone={code() === "obp_owner_only" ? "info" : "warning"}
              message={obpErrorMessage(code())}
              accessibilityLabel="obp-error"
            />
          )}
        </If>
      }
    >
      <If when={!obpError() && obpStatus() === null}>
        <ConfigRow label={tr("common.loading")} accessibilityLabel="obp-loading" divider={false} />
      </If>
      <If when={!obpError() && obpStatus()?.available === false}>
        <InlineBanner tone="info" message={tr("devices.obp.unavailable")} accessibilityLabel="obp-unavailable" />
      </If>
      <If when={obpStatus()?.available === true ? obpStatus() : null}>
        {status => (
          <View accessibilityLabel="obp-listener">
            <ConfigRow
              label={tr("devices.obp.browserHere")}
              description={
                status().webUi
                  ? (status().loopbackUrl ?? tr("devices.obp.noLoopback"))
                  : tr("devices.obp.noWebUi")
              }
              divider={false}
            >
              <Button
                label={tr("devices.obp.openBrowser")}
                variant="secondary"
                size={compactLayout() ? "md" : "sm"}
                leadingIcon="external-link"
                disabled={!status().ownerUrl || !status().webUi || obpBusy()}
                accessibilityLabel="obp-open-browser"
                style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
                onPress={() => void openOwnerBrowser()}
              />
            </ConfigRow>
            <Each of={status().pairedClients} key={client => client.id}>
              {client => (
                <ConfigRow label={client().name || tr("devices.obp.unnamedClient")} description={clientDetail(client())}
                  topDivider divider={false}>
                  <InlineDeleteConfirm
                    label={tr("devices.obp.revoke")}
                    variant="danger"
                    size={compactLayout() ? "md" : "sm"}
                    disabled={obpBusy()}
                    accessibilityLabel={`obp-revoke-${client().id}`}
                    confirmAccessibilityLabel="obp-revoke-confirm"
                    cancelAccessibilityLabel="obp-revoke-cancel"
                    onConfirm={() => void revokeObpClient(client().id)}
                  />
                </ConfigRow>
              )}
            </Each>
          </View>
        )}
      </If>
    </ConfigSection>
  );
}
