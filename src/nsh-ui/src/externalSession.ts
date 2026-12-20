/** Stable source labels for read-only session history imported from other tools. */
const EXTERNAL_SESSION_NAMES: Record<string, string> = {
  codex: "Codex",
  cursor: "Cursor",
  zcode: "Zcode",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  pi: "Pi",
  "deepseek-harness": "DeepSeek Harness",
};

export function externalSessionSourceLabel(source: string): string {
  const value = source.trim();
  return EXTERNAL_SESSION_NAMES[value] ?? value;
}
