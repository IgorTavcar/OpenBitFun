import type { Locale, MessageKey } from "./i18n";
import type { MarketListingSummary, MiniAppPermissions } from "./types";

const categories = {
  developer: "categoryDeveloper",
  productivity: "categoryProductivity",
  data: "categoryData",
  creative: "categoryCreative",
  education: "categoryEducation",
  utilities: "categoryUtilities",
  entertainment: "categoryEntertainment",
  other: "categoryOther",
} as const satisfies Record<string, MessageKey>;

export const marketCategories = Object.keys(categories);

export function categoryLabel(value: string, t: (key: MessageKey) => string) {
  const key = (categories as Record<string, MessageKey>)[value];
  return key ? t(key) : value;
}

export function localizedListing(listing: MarketListingSummary, locale: Locale) {
  const fallbacks = locale === "zh-TW" ? ["zh-TW", "zh-CN", "en-US"]
    : locale === "zh-CN" ? ["zh-CN", "en-US"] : ["en-US", "zh-CN"];
  const values = fallbacks.map(candidate => listing.i18n?.locales?.[candidate]).filter(value => value != null);
  return {
    name: values.find(value => value.name)?.name || listing.name,
    description: values.find(value => value.description)?.description || listing.description,
    tags: values.find(value => value.tags?.length)?.tags || listing.tags,
  };
}

export function permissionRows(permissions: MiniAppPermissions, t: (key: MessageKey) => string) {
  const values = [t("permissionPrivateStorage")];
  for (const scope of permissions.fs?.read ?? []) values.push(`${t("permissionReadFiles")}: ${scope}`);
  for (const scope of permissions.fs?.write ?? []) values.push(`${t("permissionWriteFiles")}: ${scope}`);
  for (const command of permissions.shell?.allow ?? []) values.push(`${t("permissionRunCommand")}: ${command}`);
  for (const domain of permissions.net?.allow ?? []) values.push(`${t("permissionNetwork")}: ${domain}`);
  if (permissions.ai?.enabled) values.push(t("permissionAi"));
  if (permissions.agent?.enabled) values.push(t("permissionAgent"));
  if (permissions.notifications?.system) values.push(t("permissionNotifications"));
  return values;
}
