// What the composer does with a message written while a turn is still running.
//
// The desktop surface stores this as `app.flow_chat.send_during_turn` and offers
// two policies: queue it until the running turn finishes (the default) or send
// it into the running turn (live steering). The host skips the field while the
// policy is the default, so an absent value means `queue`.
//
// The composer displays the owning device's policy. The host still decides
// how to submit the message.

import { signal } from "nsh";
import { getConfig, setConfig } from "./api";
import { fleetDeviceContext } from "./bridge";
import { runStep } from "./state";

export type MidTurnSendPolicy = "immediate" | "queue";

export const MID_TURN_POLICIES: ReadonlyArray<{
  value: MidTurnSendPolicy;
  label: string;
  hint: string;
}> = [
  { value: "queue", label: "Queue", hint: "A message written during a turn waits until it finishes" },
  { value: "immediate", label: "Steer now", hint: "A message written during a turn reaches that turn" },
];

const CONFIG_PATH = "app.flow_chat.send_during_turn";

const policies = signal<ReadonlyMap<string | null, MidTurnSendPolicy>>(new Map());
export const sendPolicyNotice = signal("");
const reads = new Map<string | null, symbol>();

export function midTurnSendPolicy(device = fleetDeviceContext()): MidTurnSendPolicy | undefined {
  return policies().get(device);
}

function rememberPolicy(device: string | null, policy: MidTurnSendPolicy): void {
  if (policies().get(device) === policy) return;
  policies.update(current => new Map(current).set(device, policy));
}

/** Read on first use for each device, deduplicating Settings and split panes. */
export function ensureSendPolicy(device = fleetDeviceContext()): void {
  if (policies().has(device) || reads.has(device)) return;
  void loadSendPolicy(device);
}

/** Refresh a device in use, including an owner shown in the other split pane. */
export async function refreshSendPolicy(device = fleetDeviceContext()): Promise<void> {
  if (device !== fleetDeviceContext() && !policies().has(device) && !reads.has(device)) return;
  await loadSendPolicy(device);
}

export async function loadSendPolicy(device = fleetDeviceContext()): Promise<void> {
  const ticket = Symbol();
  reads.set(device, ticket);
  try {
    const stored = await getConfig(CONFIG_PATH, true, { target: device });
    if (reads.get(device) === ticket) rememberPolicy(device, stored === "immediate" ? "immediate" : "queue");
  } catch {
    // A failed read must not label a follow-up with a policy we haven't seen.
  } finally {
    if (reads.get(device) === ticket) reads.delete(device);
  }
}

export async function chooseMidTurnSendPolicy(policy: MidTurnSendPolicy): Promise<void> {
  const device = fleetDeviceContext();
  await runStep(async () => {
    try {
      await setConfig(CONFIG_PATH, policy, { target: device });
      reads.delete(device);
      rememberPolicy(device, policy);
      if (device !== fleetDeviceContext()) return;
      const label = MID_TURN_POLICIES.find(entry => entry.value === policy)?.label ?? policy;
      sendPolicyNotice.set(`Saved ${label}`);
    } catch (error) {
      if (device === fleetDeviceContext()) sendPolicyNotice.set(error instanceof Error ? error.message : String(error));
    }
  });
}
