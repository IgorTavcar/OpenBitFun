import { componentRegistry, type ComponentMeta } from "@openbitfun/nsh-ui/catalog";
import { defaultComponent } from "./componentNavigation";
import { nativeComponentName } from "./nativeComponentNames";

export type LabRoute =
  | { page: "overview" }
  | { page: "foundations" }
  | { page: "getting-started" }
  | { page: "components" }
  | { page: "mobile" }
  | { page: "brand" }
  | { page: "patterns" }
  | { page: "flow-chat" }
  | { page: "flow-chat-mock" }
  | { page: "colors" }
  | { page: "subagent-ip" }
  | { page: "resources" }
  | { page: "tokens"; scope?: string }
  | { componentName: string; page: "component" };

export function routeHash(route: LabRoute): string {
  if (route.page === "component") return `#component/${route.componentName.toLowerCase()}`;
  if (route.page === "tokens") return tokenRoute(route.scope);
  return `#${route.page}`;
}

export function tokenRoute(scope = "all") {
  return scope === "all" ? "#tokens" : `#tokens/${scope.toLowerCase()}`;
}

export function tokenScope(hash: string) {
  return /^#tokens\/([^/]+)$/i.exec(hash)?.[1] ?? "";
}

export function nativeReference(hash: string): ComponentMeta | undefined {
  const slug = hash.toLowerCase().replace(/^#(?:component\/)?/, "");
  if (slug === "mobile") return defaultComponent("mobile");
  if (slug === "flow-chat") return defaultComponent("flow-chat");
  return componentRegistry.find(component => component.name.toLowerCase() === slug);
}

export function nativeTokenScope(slug: string) {
  return nativeComponentName(slug) ?? componentRegistry.find(component => component.name.toLowerCase() === slug.toLowerCase())?.name;
}

export const getNativePage = (hash: string) => {
  const page = hash.slice(1).toLowerCase();
  if (!page || page === "overview") return "overview";
  if (page === "components" || page === "component/button" || page === "button") return "components";
  if (nativeReference(hash)) return "component";
  if (page === "foundations" || page.startsWith("foundations/")) return "foundations";
  if (page === "brand" || page.startsWith("brand/")) return "brand";
  if (page === "tokens" || tokenScope(hash)) return "tokens";
  return page === "getting-started" || page === "resources" || page === "colors" || page === "subagent-ip" || page === "patterns" || page === "flow-chat-mock" ? page : "overview";
};

export type NativePage = ReturnType<typeof getNativePage>;
