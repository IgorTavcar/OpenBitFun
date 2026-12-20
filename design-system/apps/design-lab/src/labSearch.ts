import { componentRegistry } from "@openbitfun/nsh-ui/catalog";
import { SUBAGENT_AVATAR_CATALOG } from "./assets/subagentAvatars";
import { getComponentCategoryLabel, getComponentDescription } from "./i18n/componentMetadata";
import type { TranslateParams } from "./i18n/core.mjs";
import type { MessageKey } from "./i18n/messages";
import type { LabRoute } from "./labRouting";
import { colorTokenCatalog, nonColorTokenCatalog } from "./token-editor/catalog";

type Translate = (key: MessageKey, params?: TranslateParams) => string;

type SearchIcon = "blocks" | "book" | "bot" | "braces" | "chat" | "file" | "house" | "palette"
  | "panels" | "phone" | "pointer" | "spark" | "switch" | "tabs" | "terminal" | "window";

interface SearchDestination {
  detail: string;
  icon: SearchIcon;
  keywords: string;
  label: string;
  route: LabRoute;
}

const componentIcons: Partial<Record<string, SearchIcon>> = {
  AmbientToolCard: "terminal",
  Button: "pointer",
  Dialog: "window",
  Sheet: "window",
  ProminentToolCard: "terminal",
  Switch: "switch",
  TabGroup: "tabs",
};

const flowChatComponents = componentRegistry.filter(
  (component) => component.category === "flow-chat",
);
const mobileComponents = componentRegistry.filter(
  (component) => component.category === "mobile",
);
export function searchDestinations(t: Translate): SearchDestination[] {
  return [
    { detail: t("design.foundationsIntro"), icon: "palette", keywords: "foundations typography spacing motion 规范 排版 间距", label: t("design.foundations"), route: { page: "foundations" } },
    {
      detail: t("search.overviewDetail"),
      icon: "house",
      keywords: `home start overview ${t("nav.overview")}`,
      label: t("nav.overview"),
      route: { page: "overview" },
    },
    {
      detail: t("search.gettingStartedDetail"),
      icon: "book",
      keywords: `install packages quick start ${t("nav.gettingStarted")}`,
      label: t("nav.gettingStarted"),
      route: { page: "getting-started" },
    },
    {
      detail: t("search.tokensDetail", { count: nonColorTokenCatalog.length }),
      icon: "braces",
      keywords: `design tokens spacing typography radius motion theme ${t("nav.designTokens")}`,
      label: t("nav.designTokens"),
      route: { page: "tokens" },
    },
    {
      detail: t("search.colorsDetail", { count: colorTokenCatalog.length }),
      icon: "palette",
      keywords: `colors semantic palette scale reference theme ${t("nav.colors")}`,
      label: t("nav.colors"),
      route: { page: "colors" },
    },
    {
      detail: t("search.componentsDetail", { count: componentRegistry.length }),
      icon: "blocks",
      keywords: `component library catalog ${t("nav.components")}`,
      label: t("nav.components"),
      route: { page: "components" },
    },
    {
      detail: t("brand.description"),
      icon: "spark",
      keywords: `OpenBitFun brand logo motion ${t("nav.brand")}`,
      label: t("design.brand"),
      route: { page: "brand" },
    },
    {
      detail: t("search.mobileDetail", { count: mobileComponents.length }),
      icon: "phone",
      keywords: `mobile touch phone foldable ${t("nav.mobile")}`,
      label: t("nav.mobile"),
      route: { page: "mobile" },
    },
    {
      detail: t("search.patternsDetail"),
      icon: "panels",
      keywords: `patterns recipes settings navigation search device ${t("nav.patterns")}`,
      label: t("nav.patterns"),
      route: { page: "patterns" },
    },
    {
      detail: t("search.flowChatDetail", { count: flowChatComponents.length }),
      icon: "terminal",
      keywords: `FlowChat tool cards ambient prominent ${t("nav.flowChat")}`,
      label: t("nav.flowChat"),
      route: { page: "flow-chat" },
    },
    {
      detail: t("search.flowChatMockDetail"),
      icon: "chat",
      keywords: `FlowChat conversation thinking exploration replay ${t("nav.flowChatMock")}`,
      label: t("design.conversation"),
      route: { page: "flow-chat-mock" },
    },
    {
      detail: t("search.subagentIpDetail", { count: SUBAGENT_AVATAR_CATALOG.length }),
      icon: "bot",
      keywords: `subagent avatar robot joystick character SVG IP ${t("subagentIp.kicker")}`,
      label: t("nav.subagentIp"),
      route: { page: "subagent-ip" },
    },
    {
      detail: t("search.resourcesDetail"),
      icon: "file",
      keywords: `readme release policy package documentation ${t("nav.resources")}`,
      label: t("nav.resources"),
      route: { page: "resources" },
    },
    ...componentRegistry.map((component) => {
      const category = getComponentCategoryLabel(component.category, t);
      const description = getComponentDescription(component.name, component.description, t);
      return {
        detail: t("search.componentDetail", { category }),
        icon: componentIcons[component.name] ?? "blocks",
        keywords: `${component.name} ${component.category} ${component.description} ${category} ${description}`,
        label: component.name,
        route: { componentName: component.name, page: "component" } as const,
      };
    }),
  ];
}

export function filterSearch(destinations: readonly SearchDestination[], query: string) {
  const match = query.trim().toLowerCase();
  if (!match) return destinations;
  return destinations.filter(destination =>
    [destination.label, destination.detail, destination.keywords].join(" ").toLowerCase().includes(match),
  );
}
