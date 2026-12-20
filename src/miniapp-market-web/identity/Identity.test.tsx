import { expect, open, test } from "nsh/test";
import { marketText, type MessageKey } from "../src/i18n";
import type { IdentityPage } from "./contracts";

function fixture(options: { sendError?: MessageKey; complete?: boolean } = {}) {
  const requests: Array<{ action: string; fields: Record<string, unknown> }> = [];
  const track = (action: string, fields: Record<string, unknown>) => requests.push({ action, fields });
  return {
    requests,
    handlers: {
      "identity.page": (): IdentityPage => ({
        locale: "en-US", theme: "light", complete: options.complete ?? false,
        returnTo: options.complete ? "openbitfun://auth/callback" : null,
      }),
      "identity.begin": () => ({ data: { ticket: "device-ticket", emailEnabled: true, githubEnabled: true } }),
      "identity.locale": (fields: Record<string, unknown>) => { track("locale", fields); return null; },
      "identity.send": (fields: Record<string, unknown>) => {
        track("send", fields);
        return options.sendError ? { error: options.sendError } : { data: { challengeId: "challenge", retryAfterSeconds: 60 } };
      },
      "identity.verify": (fields: Record<string, unknown>) => { track("verify", fields); return { error: "emailCodeInvalid" }; },
      "identity.return": (fields: Record<string, unknown>) => { track("return", fields); return null; },
    },
  };
}

test("email sign-in retains the ticket, locale and eight digits including leading zeroes", async () => {
  const host = fixture();
  const app = await open("./App.tsx", { width: 390, height: 900, host: { handlers: host.handlers } });
  await app.waitFor("id:identity-email");
  await app.type("id:identity-email", "alice@example.com");
  await app.press("id:identity-submit");
  await app.waitFor("id:identity-code");
  expect(host.requests[0]?.fields).toEqual({ locale: "en-US", ticket: "device-ticket", email: "alice@example.com" });
  await app.press("id:identity-submit");
  expect(host.requests.length).toBe(1);
  await app.type("id:identity-code", "00123456");
  await app.press("id:identity-submit");
  expect(host.requests[1]?.fields).toEqual({ locale: "en-US", ticket: "device-ticket", challenge: "challenge", code: "00123456" });
  expect(app.shows("text:Incorrect or expired code. Request a new code if needed.")).toBe(true);
  expect(app.shows("id:identity-code")).toBe(true);
  await app.press("label:Use another email");
  expect(app.shows("id:identity-code")).toBe(false);
});

test("an expired desktop login hides both flows and leaves guidance", async () => {
  const host = fixture({ sendError: "emailFlowExpired" });
  const app = await open("./App.tsx", { width: 500, height: 800, host: { handlers: host.handlers } });
  await app.waitFor("id:identity-email");
  await app.type("id:identity-email", "alice@example.com");
  await app.press("id:identity-submit");
  expect(app.shows("id:identity-email")).toBe(false);
  expect(app.shows("label:Continue with GitHub")).toBe(false);
  expect(app.shows(`text:${marketText("en-US", "emailFlowExpired")}`)).toBe(true);
});

test("the completion view wakes the native app and retains the manual return link", async () => {
  const host = fixture({ complete: true });
  const app = await open("./App.tsx", { width: 500, height: 800, host: { handlers: host.handlers } });
  await app.waitUntil(() => host.requests.some(request => request.fields.target === "openbitfun://auth/callback"));
  expect(app.shows(`text:${marketText("en-US", "authReturnToApp")}`)).toBe(true);
  expect(app.shows("id:identity-email")).toBe(false);
});
