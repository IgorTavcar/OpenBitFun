import type { Theme } from "../src/theme";

export type MarketSort = "newest" | "downloads" | "rating";
export type MarketFileKind = "package" | "screenshots";

export type MarketPage =
  | { kind: "catalog" }
  | { kind: "listing"; slug: string }
  | { kind: "submit"; listingId?: string; slug: string; release: string }
  | { kind: "submissions" | "admin" };

export interface MarketFailure {
  code: string;
  message: string;
}

export type MarketResponse<T> = { data: T; error?: never } | { data?: never; error: MarketFailure };

export type MarketAction =
  | { name: "config" | "me" | "links" | "logout" | "submissions" | "queue" }
  | { name: "list"; query: string; category: string; sort: MarketSort; cursor?: string }
  | { name: "detail"; slug: string }
  | { name: "favorite"; slug: string; active: boolean }
  | { name: "rate"; slug: string; value: number | null }
  | { name: "yank" | "unpublish"; id: string; reason: string }
  | { name: "download"; slug: string; release: number }
  | { name: "theme"; theme: Theme }
  | { name: "selection"; kind: MarketFileKind }
  | { name: "submit"; draft: Record<string, unknown> }
  | { name: "withdraw" | "evidence"; id: string }
  | { name: "review"; id: string; decision: "approve" | "reject"; reason?: string }
  | { name: "navigate"; href: string };
