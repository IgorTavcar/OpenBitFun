import { expect, test } from "nsh/test";
import type { BackendConnection } from "../src/backendConnection";
import { backendConnection, installBackendConnection } from "../src/bridge";
import { activeSessionId, activeWorkspaceKey, clearError, lastError, loadTurns } from "../src/state";
import { newWorkspaceError, setNewWorkspaceSource, workspaceDockerScan } from "../src/sshRemoteStore";

function holdCommand(command: string) {
  const previous = backendConnection();
  let arrived!: () => void;
  let reject!: (error: Error) => void;
  const requested = new Promise<void>(resolve => { arrived = resolve; });
  const response = new Promise<never>((_resolve, fail) => { reject = fail; });
  const invoke: BackendConnection["invoke"] = async name => {
    if (name === command) {
      arrived();
      return response;
    }
    return [];
  };
  installBackendConnection({
    kind: "websocket", invoke, ready: async () => ({ platform: "linux", version: "2.0", dataDir: null }),
    state: () => "connected", error: () => "", lastSeq: () => null, subscribe: () => () => {},
  });
  return { requested, fail: () => reject(new Error("Expired request")), restore: () => installBackendConnection(previous) };
}

test("only the selected session reports a transcript read error", async () => {
  const host = holdCommand("get_session_transcript_view");
  const workspace = activeWorkspaceKey();
  const session = activeSessionId();
  try {
    activeWorkspaceKey.set({ workspaceId: "workspace", deviceId: "" });
    activeSessionId.set("first");
    const read = loadTurns("first");
    await host.requested;
    activeSessionId.set("second");
    host.fail();
    await read;
    expect(lastError()).toBe(null);

    await loadTurns("second");
    expect(lastError()).toBe("Expired request");
  } finally {
    clearError();
    activeSessionId.set(session);
    activeWorkspaceKey.set(workspace);
    host.restore();
  }
});

test("a Docker scan that finishes after leaving the container picker cannot publish an error", async () => {
  const host = holdCommand("ssh_list_docker_containers");
  try {
    setNewWorkspaceSource("localDocker");
    await host.requested;
    setNewWorkspaceSource("host");
    host.fail();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(workspaceDockerScan.hint()).toBe("");
    expect(workspaceDockerScan.loading()).toBe(false);
    expect(newWorkspaceError()).toBe("");
  } finally {
    setNewWorkspaceSource("host");
    host.restore();
  }
});
