import { Storage } from "nsh";

export interface SessionHint {
  deviceId: string;
  workspaceId: string;
  sessionId: string;
}

// The old unscoped browser hint cannot be attributed to an account.
const key = (accountId: string) => `openbitfun.nsh.last-session.v2:${accountId}`;

export function rememberSessionHint(accountId: string, hint: SessionHint): void {
  void Storage.setItem(key(accountId), JSON.stringify(hint)).catch(() => undefined);
}

export function forgetSessionHint(accountId: string): void {
  void Storage.removeItem(key(accountId)).catch(() => undefined);
}

export async function readSessionHint(accountId: string): Promise<SessionHint | null> {
  try {
    const raw = await Storage.getItem(key(accountId));
    if (!raw) return null;
    const hint = JSON.parse(raw);
    return hint && [hint.deviceId, hint.workspaceId, hint.sessionId].every(id => typeof id === "string" && id.length > 0)
      ? hint
      : null;
  } catch {
    return null;
  }
}
