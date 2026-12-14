// Settings › Device › Browser and desktop control: the user's own Chrome or
// Edge that agents drive (wave 22). Draws `browserControlStore.ts`; every
// state and what a connect needs next come from the device in Settings'
// scope (visual spec §3 Settings row, §4.9).

import { Clipboard, computed, effect, Text, untracked, View, type JSX } from "nsh";
import { backendConnection } from "../bridge";
import {
  connectExternalBrowser,
  disconnectExternalBrowser,
  dismissExternalBrowserOutcome,
  externalBrowserAction,
  externalBrowserError,
  externalBrowserLoading,
  externalBrowserOutcome,
  externalBrowserStateText,
  externalBrowserStatus,
  externalBrowserUnsupported,
  refreshExternalBrowser,
  resetExternalBrowser,
  restartExternalBrowser,
  type ExternalBrowserOutcome,
} from "../browserControlStore";
import { fleetDeviceById } from "../fleetStore";
import { formatCount } from "../format";
import { localizeHostError, tr } from "../i18n";
import { deviceContext } from "../state";
import { palette, textStyle } from "../theme";
import { deviceException } from "./fleet";
import { Spinner } from "./motion";
import { pushToast } from "./overlays";
import { Button, ConfigRow, ConfigSection, IconButton } from "./primitives";

/** The browser's display name, as the host reports its kind. */
function browserName(kind: string): string {
  switch (kind.toLowerCase()) {
    case "chrome":
      return "Google Chrome";
    case "edge":
      return "Microsoft Edge";
    case "":
    case "default":
      return tr("browser.external.defaultBrowser");
    default:
      return kind;
  }
}

function detailText(): string {
  const status = externalBrowserStatus();
  if (!status) return "";
  const name = browserName(status.browserKind);
  if (externalBrowserAction() === "connect") return tr("browser.external.waitForBrowser", { browser: name });
  if (status.cdpAvailable) {
    return tr(status.pageCount === 1 ? "browser.external.tabsOne" : "browser.external.tabs", {
      browser: name,
      count: formatCount(status.pageCount),
    });
  }
  if (status.browserReady) return tr("browser.external.readyDetail", { browser: name });
  return tr("browser.external.notConnectedDetail", { browser: name });
}

function outcomeText(outcome: ExternalBrowserOutcome): string {
  switch (outcome.kind) {
    case "connected":
      return tr("browser.external.connectedTo", { browser: browserName(outcome.browser) });
    case "disconnected":
      return tr("browser.external.disconnectedFrom", { browser: browserName(outcome.browser) });
    case "setup":
      return tr("browser.external.setup", { browser: browserName(outcome.browser) });
    case "restart":
      return tr("browser.external.restart", { browser: browserName(outcome.browser) });
    case "failed":
      return localizeHostError(outcome.text);
  }
}

function setupUrl(outcome: ExternalBrowserOutcome): string | undefined {
  return outcome.kind === "setup" ? outcome.setupUrl : undefined;
}

/** The section: status, connect or disconnect, and what the browser asks for next. */
export function ExternalBrowserSection(props: { preference: string; saving: boolean; onRefresh: () => void; children: JSX.Element }) {
  const scopeDevice = () => fleetDeviceById(deviceContext());
  const deviceOffline = computed(() => deviceException(scopeDevice()?.state) === "offline");
  const preference = computed(() => props.preference);
  // React to the saved value, so a refused preference write keeps the current connection.
  effect(() => {
    deviceContext();
    backendConnection();
    preference();
    const offline = deviceOffline();
    untracked(() => {
      resetExternalBrowser();
      if (!offline) void refreshExternalBrowser();
    });
  });
  const busy = () => externalBrowserAction() !== null || props.saving;
  const refresh = () => {
    props.onRefresh();
    void refreshExternalBrowser();
  };
  const device = () => scopeDevice()?.name ?? "";
  const copySetupUrl = (url: string) =>
    void Clipboard.writeText(url).then(
      () => pushToast(tr("browser.external.copied"), "success"),
      () => pushToast(tr("browser.external.copyFailed"), "danger"),
    );
  return (
    <ConfigSection title={tr("browser.external.title")} fieldSurface="ambient" flush accessibilityLabel="external-browser-section"
      extra={
        <IconButton
          icon="refresh"
          size="sm"
          disabled={externalBrowserLoading() || busy() || deviceOffline()}
          tooltip={tr("browser.external.refresh")}
          accessibilityLabel="external-browser-refresh"
          onPress={refresh}
        />
      }
    >
      {props.children}
      <If
        when={!deviceOffline()}
        else={
          <View style={{ opacity: 0.45 }} accessibilityLabel="external-browser-offline">
            <ConfigRow
              topDivider divider={false}
              label={tr("browser.external.status")}
              description={tr("settings.offline")}
            />
          </View>
        }
      >
        <If
          when={!externalBrowserUnsupported()}
          else={
            <View style={{ opacity: 0.4 }} accessibilityLabel="external-browser-unsupported">
              <ConfigRow
                topDivider divider={false}
                label={tr("browser.external.status")}
                description={device() ? tr("settings.unsupported", { device: device() }) : tr("settings.unsupportedHere")}
              />
            </View>
          }
        >
          <ConfigRow
            label={tr("browser.external.status")}
            accessibilityLabel="external-browser-status"
            description={externalBrowserError() || detailText()}
            topDivider divider={false}
          >
            <If when={externalBrowserLoading() && !externalBrowserStatus()}>
              <Spinner size={12} color={palette().textMuted} />
              <Text style={textStyle("caption")}>{tr("common.loading")}</Text>
            </If>
            <If when={!externalBrowserError() ? externalBrowserStatus() : null}>
              {status => (
                <Text accessibilityLabel="external-browser-state" style={textStyle("label", { color: palette().textSecondary })}>
                  {externalBrowserAction() === "connect" ? tr("common.connecting") : externalBrowserStateText(status())}
                </Text>
              )}
            </If>
            <If
              when={Boolean(externalBrowserError()) && !externalBrowserStatus()}
              else={
                <If
                  when={externalBrowserStatus()?.cdpAvailable === true}
                  else={
                    <Button
                      label={tr("browser.external.connect")}
                      size="sm"
                      variant="primary"
                      loading={externalBrowserAction() === "connect"}
                      disabled={busy() || externalBrowserLoading() || !externalBrowserStatus()}
                      accessibilityLabel="external-browser-connect"
                      onPress={() => void connectExternalBrowser()}
                    />
                  }
                >
                  <Button
                    label={tr("browser.external.disconnect")}
                    size="sm"
                    variant="ghost"
                    loading={externalBrowserAction() === "disconnect"}
                    disabled={busy() || externalBrowserLoading()}
                    accessibilityLabel="external-browser-disconnect"
                    onPress={() => void disconnectExternalBrowser()}
                  />
                </If>
              }
            >
              <Button
                label={tr("common.tryAgain")}
                size="sm"
                variant="ghost"
                disabled={busy() || externalBrowserLoading()}
                accessibilityLabel="external-browser-retry"
                onPress={refresh}
              />
            </If>
          </ConfigRow>
          <If when={externalBrowserAction() === "connect" && !externalBrowserStatus()?.defaultCdpEnabled
            ? externalBrowserStatus()?.setupUrl : null}>
            {url => <ConfigRow label={tr("browser.external.setupPage")} description={url()} topDivider divider={false}>
              <Button label={tr("browser.external.copyAddress")} size="sm" variant="ghost" leadingIcon="copy"
                accessibilityLabel="external-browser-copy-pending" onPress={() => copySetupUrl(url())} />
            </ConfigRow>}
          </If>
          <If when={externalBrowserOutcome()}>
            {outcome => (
              <ConfigRow
                label={outcomeText(outcome())}
                labelTone={outcome().kind === "failed" ? "danger" : undefined}
                accessibilityLabel={`external-browser-outcome-${outcome().kind}`}
                description={setupUrl(outcome())}
                topDivider divider={false}
              >
                <If when={setupUrl(outcome())}>
                  {url => <Button
                    label={tr("browser.external.copyAddress")}
                    size="sm"
                    variant="ghost"
                    leadingIcon="copy"
                    accessibilityLabel="external-browser-copy-setup"
                    onPress={() => copySetupUrl(url())}
                  />}
                </If>
                <If when={outcome().kind === "restart"}>
                  <Button
                    label={tr("browser.external.restartAction")}
                    size="sm"
                    variant="primary"
                    loading={externalBrowserAction() === "restart"}
                    disabled={busy() || externalBrowserLoading()}
                    accessibilityLabel="external-browser-restart"
                    onPress={() => void restartExternalBrowser()}
                  />
                </If>
                <IconButton
                  icon="close"
                  size="xs"
                  tooltip={tr("browser.external.dismiss")}
                  accessibilityLabel="external-browser-dismiss"
                  onPress={dismissExternalBrowserOutcome}
                />
              </ConfigRow>
            )}
          </If>
        </If>
      </If>
    </ConfigSection>
  );
}
