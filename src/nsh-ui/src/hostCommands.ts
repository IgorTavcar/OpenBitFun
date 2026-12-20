import { errorMessageOf, ObpCallError } from "./backendConnection";

/** An OBP or peer host explicitly refused a command absent from its version's registry. */
export class HostCommandUnavailableError extends Error {
  constructor(readonly command: string, message: string, cause: unknown) {
    super(message, { cause });
  }
}

type ReasonData = { reason: unknown; command?: unknown; unknownCommand?: unknown };

function reasonData(error: unknown): ReasonData | undefined {
  const data = error instanceof ObpCallError ? error.data : null;
  return data && typeof data === "object" && "reason" in data ? data : undefined;
}

/** The missing operation, as identified by its host. Older 2.0 hosts only sent text. */
export function commandUnknownToHostVersion(error: unknown): string | undefined {
  const data = reasonData(error);
  if (data) {
    const command = data.command === "fleet_call" ? data.unknownCommand ?? data.command : data.command;
    return data.reason === "unknown_command" && typeof command === "string" ? command : undefined;
  }
  if (error instanceof ObpCallError && error.code !== -32000 && error.code !== -32003) return undefined;
  const text = errorMessageOf(error);
  return /^(?:forbidden_for_scope: )?command '([a-z0-9_]+)' is unknown to this OpenBitFun (?:backend|(?:desktop|CLI|cloud) peer host) version(?:;[^\n]*)?$/i.exec(text)?.[1]
    ?? /^(?:command not found|unknown command|unsupported_in_native_host): ([a-z0-9_]+)$/i.exec(text)?.[1];
}

/**
 * Existing feature-specific fallbacks can keep their older host diagnostics.
 * A structured refusal is authoritative, including one naming another operation.
 */
export function isCommandUnavailable(error: unknown, command?: string, legacy?: RegExp): boolean {
  if (error instanceof HostCommandUnavailableError) return command === undefined || error.command === command;
  const missing = commandUnknownToHostVersion(error);
  if (missing !== undefined) return command === undefined || missing === command;
  if (reasonData(error)) return false;
  const message = errorMessageOf(error);
  if (legacy) return legacy.test(message);
  if (command !== undefined && !message.includes(command)) return false;
  return /not found|unsupported|not supported|not registered|no handler|no answer|unknown command|not available|not implement|no fixture/i.test(message);
}
