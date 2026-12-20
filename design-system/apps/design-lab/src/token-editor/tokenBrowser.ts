import { loadTokenDrafts, persistTokenDrafts } from "./draftStorage";
import { clearSavedTokenDrafts, invalidTokenChanges, serializeTokenChanges, type TokenDrafts } from "./model";

const sourceEndpoint = "/__openbitfun-design-lab/token-source";

export async function canWriteTokenSource() {
  if (!import.meta.env.DEV) return false;
  try {
    const response = await fetch(sourceEndpoint, { headers: { Accept: "application/json" } });
    if (!response.ok) return false;
    const result: { writable?: boolean } = await response.json();
    return result.writable === true;
  } catch {
    return false;
  }
}

export async function saveTokenSource(snapshot: TokenDrafts) {
  if (!import.meta.env.DEV) throw new Error("Token source is read-only");
  const changes = serializeTokenChanges(snapshot);
  if (!changes.length || invalidTokenChanges(changes).length) throw new Error("Token source received invalid changes");
  const response = await fetch(sourceEndpoint, {
    body: JSON.stringify({ changes }),
    headers: { "Content-Type": "application/json" },
    method: "PUT",
  });
  const result: { error?: string; saved?: number } = await response.json();
  if (!response.ok) throw new Error(result.error || "Token source update failed");
  const current = loadTokenDrafts();
  persistTokenDrafts(clearSavedTokenDrafts(current, changes));
  return { count: result.saved ?? changes.length };
}

export function downloadTokenDraft(drafts: TokenDrafts) {
  const changes = serializeTokenChanges(drafts);
  const source = JSON.stringify({ changes, contract: "@openbitfun/token-draft@1" }, null, 2);
  const url = URL.createObjectURL(new Blob([source], { type: "application/json" }));
  const link = document.createElement("a");
  link.download = "openbitfun-token-draft.json";
  link.href = url;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
