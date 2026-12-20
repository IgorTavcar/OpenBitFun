import type { Locale, MessageKey } from "../src/i18n";
import type { Theme } from "../src/theme";
import type { MarketPage } from "./marketContracts";

export interface IdentityPage {
  locale: Locale;
  theme: Theme;
  complete: boolean;
  returnTo: string | null;
  market?: MarketPage;
}

export interface IdentityFlow {
  ticket: string;
  emailEnabled: boolean;
  githubEnabled: boolean;
}

export interface EmailChallenge {
  challengeId: string;
  retryAfterSeconds: number;
}

export type IdentityResult<T> = { data: T; error?: never } | { data?: never; error: MessageKey };
