import { mount, signal, View } from "nsh";
import { installBackendConnection } from "../../src/bridge";
import { Button } from "../../src/ui/primitives";
import { WorkspaceIndexStatus } from "../../src/ui/WorkspaceIndexStatus";

let complete: (() => void) | undefined;
installBackendConnection({
  kind: "dev",
  ready: async () => ({ version: null, platform: null, dataDir: null }),
  state: () => "connected",
  error: () => "",
  lastSeq: () => null,
  subscribe: () => () => {},
  invoke: async (command, args) => {
    if (command !== "search_get_repo_status") throw new Error(command);
    const request = args?.request as { workspaceId: string };
    if (request.workspaceId === "first") {
      await new Promise<void>(resolve => { complete = resolve; });
      return { repoStatus: { phase: "building" } };
    }
    return { repoStatus: { phase: "ready", snapshotKey: "second" } };
  },
});

function Fixture() {
  const id = signal("first");
  return <View>
    <WorkspaceIndexStatus manage workspace={{ id: id(), rootPath: "/" + id() }} deviceId="local" />
    <Button label="Switch workspace" onPress={() => id.set("second")} />
    <Button label="Finish old request" onPress={() => complete?.()} />
  </View>;
}

mount(Fixture);
