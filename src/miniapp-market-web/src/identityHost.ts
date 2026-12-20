import { marketApi, MarketApiError } from "./api";
import { parseNativeAuthReturnTo, rememberNativeAuthReturnTo, takeNativeAuthReturnTo } from "./authReturnTo";
import { resolveMarketLocale, type MessageKey } from "./i18n";
import { applyLocale, applyTheme, initialLocale, initialTheme, replaceLocale, watchTheme } from "./browserPreferences";
import type { IdentityFlow, IdentityPage, IdentityResult } from "../identity/contracts";
import type { MarketAction } from "../identity/marketContracts";
import { createMarketHost, marketPage } from "./marketHost";

function signInError(cause: unknown): MessageKey {
  switch (cause instanceof MarketApiError ? cause.code : "") {
    case "login_flow_expired":
    case "desktop_auth_expired": return "emailFlowExpired";
    case "email_rate_limit": return "emailRateLimited";
    case "auth_rate_limit":
    case "auth_capacity": return "emailAuthBusy";
    case "email_delivery_failed": return "emailDeliveryFailed";
    case "invalid_email_code": return "emailCodeInvalid";
    case "invalid_email": return "emailInvalid";
    default: return "emailStartFailed";
  }
}

async function result<T>(action: () => Promise<T>): Promise<IdentityResult<T>> {
  try { return { data: await action() }; }
  catch (cause) { return { error: signInError(cause) }; }
}

async function begin(): Promise<IdentityFlow> {
  const url = new URL(window.location.href);
  const requestedReturnTo = url.searchParams.get("returnTo");
  const nativeReturnTo = rememberNativeAuthReturnTo(requestedReturnTo);
  const ticket = new URLSearchParams(url.hash.slice(1)).get("ticket");
  if (ticket) {
    const config = await marketApi.config();
    return { ticket, emailEnabled: config.emailAuthConfigured === true, githubEnabled: config.githubAuthConfigured };
  }
  const flow = await marketApi.startLogin(nativeReturnTo || requestedReturnTo || "/miniapp/");
  const current = new URL(window.location.href);
  current.hash = new URLSearchParams({ ticket: flow.ticket }).toString();
  window.history.replaceState(null, "", current);
  return flow;
}

export function createHost(player: { hostEvent: (name: string, data: unknown) => void }) {
  if (typeof window === "undefined") {
    return { call(name: string) { throw new Error(`No browser host for ${name}`); } };
  }
  const complete = window.location.pathname.endsWith("/complete") || window.location.pathname.endsWith("/desktop-complete");
  const market = marketPage(new URL(window.location.href));
  const marketCall = createMarketHost();
  const returnTo = complete ? takeNativeAuthReturnTo() : null;
  const stopTheme = watchTheme(theme => {
    applyTheme(theme);
    player.hostEvent("identity.theme", theme);
  });
  window.addEventListener("pagehide", event => { if (!event.persisted) stopTheme(); });
  let flow: Promise<IdentityResult<IdentityFlow>> | undefined;
  return {
    async call(name: string, args: {
      locale?: string; ticket?: string; email?: string; challenge?: string; code?: string; target?: string; market?: MarketAction;
    } = {}) {
      switch (name) {
        case "identity.page": {
          const locale = initialLocale();
          const theme = initialTheme();
          applyLocale(locale);
          applyTheme(theme);
          return { locale, theme, complete, returnTo, market } satisfies IdentityPage;
        }
        case "identity.locale": {
          const locale = resolveMarketLocale(args.locale ?? null);
          if (locale) {
            replaceLocale(locale);
            applyLocale(locale);
          }
          return null;
        }
        case "identity.begin": return flow ??= result(begin);
        case "identity.send": return result(async () => {
          const input = document.createElement("input");
          input.type = "email";
          input.required = true;
          input.value = args.email ?? "";
          if (!input.validity.valid || input.value.length > 254) throw new MarketApiError("invalid_email", "Invalid email");
          return marketApi.sendEmailCode(args.ticket ?? "", input.value, resolveMarketLocale(args.locale ?? null) ?? initialLocale());
        });
        case "identity.verify": return result(async () => {
          const { redirectUrl } = await marketApi.verifyEmailCode(args.ticket ?? "", args.challenge ?? "", args.code ?? "");
          const target = new URL(redirectUrl, window.location.origin);
          if (target.username || target.password ||
              ![window.location.origin, "https://auth.openbitfun.com", "https://market.openbitfun.com"].includes(target.origin)) {
            throw new Error("Untrusted return URL");
          }
          const locale = resolveMarketLocale(args.locale ?? null);
          if (locale && target.origin === "https://auth.openbitfun.com" && target.pathname === "/complete") {
            target.searchParams.set("locale", locale);
          }
          window.location.assign(target.href);
          return null;
        });
        case "identity.github": return result(async () => {
          const { authorizationUrl } = await marketApi.loginGithub(args.ticket ?? "");
          const target = new URL(authorizationUrl);
          if (target.origin !== "https://github.com" || target.pathname !== "/login/oauth/authorize" ||
              target.username || target.password) throw new Error("Untrusted authorization URL");
          window.location.assign(target.href);
          return null;
        });
        case "identity.return": {
          const target = parseNativeAuthReturnTo(args.target ?? null);
          if (target && target === returnTo) window.location.replace(target);
          return null;
        }
        case "market.call":
          if (market && args.market) return marketCall(args.market);
          throw new Error("The market account window has no catalog commands");
        default: throw new Error(`Unknown account host command ${name}`);
      }
    },
  };
}
