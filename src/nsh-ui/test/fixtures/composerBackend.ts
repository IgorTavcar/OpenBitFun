// Native NSH tests run the app in a separate process, so install the fixture
// over the same connection boundary as the production desktop host.
import { installBackendConnection } from "../../src/bridge";
import { createBackend } from "../support";

const backend = createBackend();
installBackendConnection({
  kind: "dev",
  async invoke(action, args, options) {
    if (action === "get_mode_skill_configs") {
      return [{ key: "probe", name: "probe", description: "Test skill", enabled: true }];
    }
    const reply = await backend.handlers["openbitfun.invoke"]({
      action, ...(options?.positional ? { raw: args } : { request: args?.request }),
    }) as { ok: boolean; value?: unknown; error?: string };
    if (!reply.ok) throw new Error(reply.error);
    return reply.value;
  },
  async ready() { return { version: null, platform: null, dataDir: null }; },
  state: () => "connected",
  error: () => "",
  lastSeq: () => null,
  subscribe: () => () => {},
});
