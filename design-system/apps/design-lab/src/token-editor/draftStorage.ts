import type { TokenDrafts } from "./model";

const STORAGE_KEY = "openbitfun.design-lab.token-drafts.v1";

export function loadTokenDrafts(): TokenDrafts {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (!stored) {
      return {};
    }
    const parsed = JSON.parse(stored) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] =>
        typeof entry[1] === "string"
      ),
    );
  } catch {
    return {};
  }
}

export function persistTokenDrafts(drafts: TokenDrafts): void {
  if (Object.keys(drafts).length === 0) {
    window.localStorage.removeItem(STORAGE_KEY);
    return;
  }
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(drafts));
}
