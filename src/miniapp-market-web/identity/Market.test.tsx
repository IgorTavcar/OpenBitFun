import { expect, open, test } from "nsh/test";
import { marketText } from "../src/i18n";
import type { MarketListingDetail } from "../src/types";
import type { MarketAction, MarketPage } from "./marketContracts";

const sample: MarketListingDetail = {
  listingId: "demo", slug: "notes", name: "Notes Demo", description: "Collect short notes.",
  icon: "FileText", category: "productivity", tags: [], owner: { githubId: 12, login: "publisher", avatarUrl: "" },
  latestRelease: 1, minOpenBitFunVersion: "1.0.0", permissions: {}, screenshotUrls: [],
  ratingAverage: 3, ratingCount: 1, favoriteCount: 2, downloadCount: 1210, publishedAt: 1760350000,
  changelog: "Adds quick search.", license: { spdxExpression: "MIT" }, releases: [],
};

function fixture(page: MarketPage, enabled = false) {
  const actions: MarketAction[] = [];
  const handlers = {
    "identity.page": () => ({ locale: "en-US", theme: "light", complete: false, returnTo: null,
      market: page }),
    "market.call": ({ market }: { market: MarketAction }) => {
      actions.push(market);
      switch (market.name) {
        case "config": return { data: { githubAuthConfigured: true, webSubmissionsEnabled: enabled, publicBrowse: true,
          categories: ["developer", "productivity"] } };
        case "me": return { data: { user: sample.owner, isAdmin: false } };
        case "links": return { data: { login: "https://auth.openbitfun.com/sign-in" } };
        case "list": return { data: { items: market.query === "missing" || market.category === "developer" ? [] : [sample] } };
        case "detail": return { data: sample };
        case "download": return { data: "/miniapp/api/v1/listings/notes/releases/1/download" };
        case "favorite": return { data: { count: 3, isFavorited: market.active } };
        case "rate": return { data: market.value ? { average: 4.5, count: 2, myRating: market.value } : { average: 3, count: 1 } };
        default: return { data: null };
      }
    },
  };
  return { actions, handlers };
}

test("catalog uses the server query and opens the correct application", async () => {
  const host = fixture({ kind: "catalog" });
  const app = await open("./App.tsx", { width: 1440, height: 900, host: { handlers: host.handlers } });
  await app.waitFor("id:market-query");
  await app.type("id:market-query", "missing");
  await app.waitUntil(() => host.actions.some(action => action.name === "list" && action.query === "missing"));
  expect(app.shows("label:Notes Demo, Productivity")).toBe(false);
  await app.clear("id:market-query");
  await app.waitFor("label:Notes Demo, Productivity");
  await app.press("label:Notes Demo, Productivity");
  expect(host.actions.at(-1)).toEqual({ name: "navigate", href: "/miniapp/apps/notes" });
});

test("listing updates authenticated favorites and ratings and hides disabled submission actions", async () => {
  const host = fixture({ kind: "listing", slug: "notes" });
  const app = await open("./App.tsx", { width: 1440, height: 900, host: { handlers: host.handlers } });
  await app.waitFor("text:Notes Demo");
  await app.press("label:Favorite");
  await app.waitFor("label:Favorited");
  await app.press("label:5 stars");
  expect(app.shows("text:4.5 (2)")).toBe(true);
  await app.press("label:5 stars");
  expect(app.shows("text:3.0 (1)")).toBe(true);
  expect(host.actions.at(-1)).toEqual({ name: "rate", slug: "notes", value: null });
});

test("direct submission links honor the server gate and keep update identifiers read-only", async () => {
  const page = { kind: "submit", listingId: "demo", slug: "notes", release: "4" } as const;
  const inactive = fixture(page);
  const disabled = await open("./App.tsx", { width: 390, height: 860, host: { handlers: inactive.handlers } });
  await disabled.waitFor(`text:${marketText("en-US", "webSubmissionDisabledTitle")}`);
  expect(disabled.shows(`label:${marketText("en-US", "slugLabel")}`)).toBe(false);

  const active = fixture(page, true);
  const enabled = await open("./App.tsx", { width: 1280, height: 900, host: { handlers: active.handlers } });
  const slug = `label:${marketText("en-US", "slugLabel")}`;
  const version = `label:${marketText("en-US", "releaseNumberLabel")}`;
  await enabled.waitFor(slug);
  expect(enabled.value(slug)).toBe("notes");
  expect(enabled.value(version)).toBe("4");
  await expect(enabled.type(slug, "edited")).rejects.toThrow("not editable");
  expect(enabled.value(slug)).toBe("notes");
  expect(enabled.shows(`label:${marketText("en-US", "publishForReview")}`)).toBe(true);
});
