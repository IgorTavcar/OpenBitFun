import { downloadUrl, loginUrl, MarketApiError, marketApi } from "./api";
import { applyTheme, saveTheme } from "./browserPreferences";
import type { MarketListingSummary } from "./types";
import type { MarketAction, MarketFailure, MarketFileKind, MarketPage, MarketResponse } from "../identity/marketContracts";

export function marketPage(url: URL): MarketPage | undefined {
  const path = url.pathname.replace(/\/$/u, "");
  if (path === "/miniapp") return { kind: "catalog" };
  if (path === "/miniapp/submit") return {
    kind: "submit", listingId: url.searchParams.get("listingId") || undefined,
    slug: url.searchParams.get("slug") || "", release: url.searchParams.get("release") || "1",
  };
  if (path === "/miniapp/submissions") return { kind: "submissions" };
  if (path === "/miniapp/admin") return { kind: "admin" };
  if (path.startsWith("/miniapp/apps/")) {
    const slug = /^\/miniapp\/apps\/([a-z0-9-]+)$/u.exec(path)?.[1];
    return slug ? { kind: "listing", slug } : { kind: "catalog" };
  }
}

function imageUrl(value: string): string {
  if (!value) return "";
  try {
    const target = new URL(value, window.location.origin);
    return !target.username && !target.password &&
      (target.origin === window.location.origin || target.origin === "https://avatars.githubusercontent.com") ? target.href : "";
  } catch { return ""; }
}

function displayListing<T extends MarketListingSummary>(value: T): T {
  return { ...value, screenshotUrls: value.screenshotUrls.map(imageUrl).filter(Boolean) };
}

function failure(error: unknown): MarketFailure {
  return {
    code: error instanceof MarketApiError ? error.code : "",
    message: error instanceof Error ? error.message : String(error),
  };
}

function pickFiles(kind: MarketFileKind): Promise<File[] | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.hidden = true;
    input.multiple = kind === "screenshots";
    input.accept = kind === "screenshots" ? "image/png,image/jpeg,image/webp" : ".bfminiapp,application/zip";
    const finish = (files: File[] | null) => { input.remove(); resolve(files); };
    input.addEventListener("cancel", () => finish(null), { once: true });
    input.addEventListener("change", () => finish(Array.from(input.files ?? [])), { once: true });
    document.body.append(input);
    try { input.click(); }
    catch (error) { input.remove(); reject(error); }
  });
}

export function createMarketHost() {
  const files: Record<MarketFileKind, File[]> = { package: [], screenshots: [] };
  let pending: { id: string; request: string; package: File; screenshots: File[] } | null = null;

  async function submit(draft: Record<string, unknown>) {
    const packageFile = files.package[0];
    if (!packageFile?.size || !files.screenshots.length) throw new MarketApiError("missing_review_bundle", "Missing review bundle");
    const screenshots = files.screenshots.slice(0, 5);
    const request = JSON.stringify(draft);
    if (pending?.request !== request || pending.package !== packageFile ||
        pending.screenshots.length !== screenshots.length || pending.screenshots.some((file, index) => file !== screenshots[index])) {
      const { submissionId } = await marketApi.createSubmission(draft);
      pending = { id: submissionId, request, package: packageFile, screenshots };
    }
    const id = pending.id;
    try {
      await marketApi.uploadPackage(id, packageFile);
      for (const [index, screenshot] of screenshots.entries()) await marketApi.uploadScreenshot(id, index, screenshot);
      const result = await marketApi.submit(id);
      pending = null;
      return result;
    } catch (error) {
      // Retry a partially uploaded draft. If the final response was lost, check
      // its recorded state before starting another upload.
      const existing = await marketApi.submissions().then(page => page.items.find(item => item.submissionId === id), () => undefined);
      if (existing && ["submitted", "approved", "rejected"].includes(existing.status)) {
        pending = null;
        return existing;
      }
      throw error;
    }
  }

  return async function marketCall(action: MarketAction): Promise<MarketResponse<unknown>> {
  try {
    switch (action.name) {
      case "config": return { data: await marketApi.config() };
      case "me": {
        try {
          const me = await marketApi.me();
          return { data: { ...me, user: { ...me.user, avatarUrl: imageUrl(me.user.avatarUrl) } } };
        } catch (error) {
          if (error instanceof MarketApiError && error.code === "unauthorized") return { data: null };
          throw error;
        }
      }
      case "list": {
        const params = new URLSearchParams({ sort: action.sort, limit: "20" });
        if (action.query.trim()) params.set("q", action.query.trim());
        if (action.category) params.set("category", action.category);
        if (action.cursor) params.set("cursor", action.cursor);
        const page = await marketApi.list(params);
        return { data: { ...page, items: page.items.map(displayListing) } };
      }
      case "detail": return { data: displayListing(await marketApi.detail(action.slug)) };
      case "favorite": return { data: await marketApi.favorite(action.slug, action.active) };
      case "rate": return { data: await (action.value === null ? marketApi.deleteRating(action.slug) : marketApi.rate(action.slug, action.value)) };
      case "yank": return { data: await marketApi.yankRelease(action.id, action.reason) ?? null };
      case "unpublish": return { data: await marketApi.unpublishListing(action.id, action.reason) ?? null };
      case "logout": return { data: await marketApi.logout() ?? null };
      case "submissions": return { data: await marketApi.submissions() };
      case "withdraw": return { data: await marketApi.withdrawSubmission(action.id) ?? null };
      case "queue": return { data: await marketApi.adminSubmissions() };
      case "evidence": {
        const evidence = await marketApi.adminDetail(action.id);
        return { data: { ...evidence, submission: { ...evidence.submission,
          screenshotUrls: evidence.submission.screenshotUrls.map(imageUrl).filter(Boolean) } } };
      }
      case "review": return { data: await marketApi.review(action.id, action.decision, action.reason) };
      case "selection": {
        const chosen = await pickFiles(action.kind);
        if (chosen) files[action.kind] = chosen;
        return { data: files[action.kind].map(file => file.name) };
      }
      case "submit": return { data: await submit(action.draft) };
      case "download": return { data: downloadUrl(action.slug, action.release) };
      case "links": return { data: { login: loginUrl() } };
      case "theme":
        saveTheme(action.theme);
        applyTheme(action.theme);
        return { data: null };
      case "navigate": {
        const target = new URL(action.href, window.location.origin);
        if (!target.username && !target.password &&
          ((target.origin === window.location.origin && target.pathname.startsWith("/miniapp/")) ||
          (target.origin === "https://auth.openbitfun.com" && target.pathname === "/sign-in"))) {
          window.location.assign(target.href);
        }
        return { data: null };
      }
    }
  } catch (error) {
    return { error: failure(error) };
  }
  };
}
