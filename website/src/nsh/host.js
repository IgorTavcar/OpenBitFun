const languageKey = "openbitfun-playbook-language";
const themeKey = "openbitfun-playbook-theme";
const sidebarKey = "openbitfun-playbook-sidebar-scroll";
const themes = ["system", "light", "dark"];

function read(storage, key) {
  try { return window[storage].getItem(key); }
  catch { return null; }
}

function save(storage, key, value) {
  try { window[storage].setItem(key, String(value)); }
  catch { /* The active page still retains the preference. */ }
}

function browserRoute() {
  const params = new URLSearchParams(location.search);
  const match = location.pathname.match(/^\/capabilities\/([^/]+)\/?$/u);
  const decoded = value => {
    try { return decodeURIComponent(value ?? ""); }
    catch { return ""; }
  };
  return {
    id: decoded(match?.[1]), query: params.get("q") ?? "",
    kind: params.get("kind"), group: params.get("group") ?? "all",
    focus: params.get("focus") ?? "", hash: decoded(location.hash.slice(1)),
  };
}

export function createHost(player) {
  if (typeof window === "undefined") {
    return { call(name) { throw new Error(`No browser host for ${name}`); } };
  }
  let catalog;
  const page = () => JSON.parse(document.getElementById("page-data")?.textContent ?? "{}");
  const notifyRoute = () => player.hostEvent("playbook.route", browserRoute());
  window.addEventListener("popstate", notifyRoute);
  window.addEventListener("hashchange", notifyRoute);
  window.addEventListener("pagehide", event => {
    if (!event.persisted) {
      window.removeEventListener("popstate", notifyRoute);
      window.removeEventListener("hashchange", notifyRoute);
    }
  });

  return {
    async call(name, args) {
      switch (name) {
        case "playbook.load": {
          const manifest = page();
          if (!catalog) {
            const response = await fetch(`/data/capabilities.json?v=${encodeURIComponent(manifest.digest ?? "")}`);
            if (!response.ok) throw new Error("Could not load the Playbook catalog");
            catalog = await response.json();
            if (manifest.digest && catalog.digest !== manifest.digest) {
              catalog = undefined;
              throw new Error("The page and catalog belong to different releases");
            }
          }
          const language = read("localStorage", languageKey);
          const theme = read("localStorage", themeKey);
          return {
            catalog, route: browserRoute(),
            language: language === "en" || language === "zh" ? language : navigator.language.startsWith("zh") ? "zh" : "en",
            theme: themes.includes(theme) ? theme : "system",
            sidebar: Number(read("sessionStorage", sidebarKey) ?? 0) || 0,
          };
        }
        case "playbook.appearance": {
          if (args.language !== "zh" && args.language !== "en") return null;
          if (!themes.includes(args.theme)) return null;
          document.documentElement.lang = args.language === "zh" ? "zh-CN" : "en";
          document.documentElement.dataset.colorScheme = args.scheme === "dark" ? "dark" : "light";
          document.documentElement.style.colorScheme = args.scheme === "dark" ? "dark" : "light";
          const themeColor = getComputedStyle(document.documentElement).getPropertyValue("--openbitfun-color-surface-canvas").trim();
          if (themeColor) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", themeColor);
          if (typeof args.title === "string") document.title = args.title;
          save("localStorage", languageKey, args.language);
          save("localStorage", themeKey, args.theme);
          return null;
        }
        case "playbook.sidebar":
          if (Number.isFinite(args.offset)) save("sessionStorage", sidebarKey, Math.max(0, args.offset));
          return null;
        case "playbook.filter": {
          if (location.pathname !== "/") return null;
          const url = new URL(location.href);
          for (const key of ["q", "kind", "group"]) {
            if (typeof args[key] === "string" && args[key] && (key === "q" || args[key] !== "all")) {
              url.searchParams.set(key, args[key]);
            } else url.searchParams.delete(key);
          }
          if (url.href !== location.href) history[args.push ? "pushState" : "replaceState"](null, "", url);
          return null;
        }
        case "playbook.section": {
          if (typeof args.hash !== "string" || !args.hash) return null;
          const url = new URL(location.href);
          url.hash = args.hash;
          if (url.href !== location.href) history.pushState(null, "", url);
          return null;
        }
        case "playbook.navigate": {
          const url = new URL(args.href, location.origin);
          if (url.origin === location.origin) location.assign(url.href);
          return null;
        }
        case "playbook.copy":
          if (typeof args.text === "string") await navigator.clipboard.writeText(args.text);
          return null;
        default:
          throw new Error(`Unknown Playbook host command ${name}`);
      }
    },
  };
}
