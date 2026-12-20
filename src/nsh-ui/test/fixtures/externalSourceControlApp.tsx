import { effect, mount, Text, untracked, View } from "nsh";
import { fleetHandshakePending, installWindowShell, openHostEventChannel, settleFleetHandshake } from "../../src/bridge";
import {
  changeExternalSourceControl, externalSourceControl, externalSourceControlBusy, externalSourceControlError,
  revealExternalSource, syncExternalImportScope,
} from "../../src/externalImportStore";
import { createNshDesktopShell } from "../../src/nshDesktopShell";
import { ExternalRuntimePolicySection } from "../../src/scenes/ExternalRuntimePolicy";
import { activeWorkspace, loadWorkspaces, selectWorkspace } from "../../src/state";
import { palette, space } from "../../src/theme";
import { Button } from "../../src/ui/primitives";

const appId = "claude-code";
const sourceKey = "claude-code:user";

if (fleetHandshakePending()) {
  void settleFleetHandshake().then(() => selectWorkspace("ws-b", { deviceId: "dev-b", loadSessions: false }));
} else {
  installWindowShell(createNshDesktopShell());
  openHostEventChannel();
  void loadWorkspaces();
}

// Exercise the retained source and policy adapters without a settings route.
mount(() => {
  effect(() => {
    if (activeWorkspace()) untracked(() => syncExternalImportScope());
  });
  const enabled = () => externalSourceControl()?.sources.get(sourceKey)?.enabled;
  const busy = () => Boolean(externalSourceControlBusy());
  return <View style={{ flex: 1, minHeight: 0, padding: space.md, gap: space.md, backgroundColor: palette().canvas }}>
    <Button label="Disable fixture source" disabled={enabled() !== true || busy()}
      onPress={() => void changeExternalSourceControl({ type: "set_source_enabled", sourceKey, enabled: false })} />
    <Button label="Pause external calls" disabled={!externalSourceControl()?.canSetSafeMode || busy()}
      onPress={() => void changeExternalSourceControl({ type: "set_safe_mode", enabled: true })} />
    <Button label="Reveal fixture source" disabled={enabled() === undefined || busy()}
      onPress={() => void revealExternalSource(sourceKey)} />
    <If when={enabled() === false}><Text>Source disabled</Text></If>
    <If when={externalSourceControl()?.safeMode}><Text>External calls paused</Text></If>
    <If when={externalSourceControlError()?.key === "changed"}><Text>Stale source settings</Text></If>
    <ExternalRuntimePolicySection ecosystemId={appId} />
  </View>;
});
