export type ComponentMaturity = "experimental" | "beta" | "stable" | "deprecated";
export type ComponentPlatform = "web" | "mobile" | "tablet" | "desktop" | "watch";

export interface ComponentPropMeta {
  defaultValue?: string;
  name: string;
  type: string;
}

export interface ComponentMeta {
  name: string;
  category: "primitive" | "action" | "form" | "feedback" | "navigation" | "flow-chat" | "mobile" | "brand";
  description: string;
  maturity: ComponentMaturity;
  platforms?: readonly ComponentPlatform[];
  props: readonly ComponentPropMeta[];
  states: readonly string[];
  tokens: readonly string[];
}

export const componentRegistry: readonly ComponentMeta[];

export function componentPlatforms(component: Pick<ComponentMeta, "category" | "platforms">): readonly ComponentPlatform[];
export function isComponentForPlatform(component: Pick<ComponentMeta, "category" | "platforms">, platform: ComponentPlatform): boolean;
