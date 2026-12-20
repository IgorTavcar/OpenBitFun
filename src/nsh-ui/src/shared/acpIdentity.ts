/** Session and transcript identities share the same host-provided ACP mode id. */
export function acpClientIdOf(agentType: string | null | undefined): string | null {
  const trimmed = (agentType ?? "").trim();
  if (trimmed.length <= 4) return null;
  if (!trimmed.toLowerCase().startsWith("acp:")) return null;
  const clientId = trimmed.slice(4).trim();
  return clientId || null;
}

export function isAcpAgentType(agentType: string | null | undefined): boolean {
  return acpClientIdOf(agentType) !== null;
}
