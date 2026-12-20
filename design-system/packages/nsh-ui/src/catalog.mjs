import entries from "./catalog-data.json" with { type: "json" };

export const componentRegistry = Object.freeze(entries);

export function componentPlatforms(component) {
  return component.platforms ?? (component.category === "mobile" ? ["mobile"] : ["desktop", "web", "mobile"]);
}

export function isComponentForPlatform(component, platform) {
  return componentPlatforms(component).includes(platform);
}
