import silver from "../../../../packages/ui/src/brand/assets/openbitfun-app-mark.png?url";
import outline from "../../../../packages/ui/src/brand/assets/openbitfun-mark.svg?url";
import appPng from "../../../../../assets/brand/exports/openbitfun-app-icon-512.png?url";
import appIco from "../../../../../assets/brand/exports/openbitfun-app-icon.ico?url";
import appIcns from "../../../../../assets/brand/exports/openbitfun-app-icon.icns?url";
import wordmark from "../../../../../png/openbitfun-wordmark.png?url";
import { SUBAGENT_AVATAR_CATALOG } from "./subagentAvatars";

const downloads = new Map<string, string>([
  ["openbitfun-silver-mark.png", silver], ["openbitfun-mark.svg", outline],
  ["openbitfun-app-icon-512.png", appPng], ["openbitfun-app-icon.ico", appIco], ["openbitfun-app-icon.icns", appIcns],
  ["openbitfun-wordmark.png", wordmark], ...SUBAGENT_AVATAR_CATALOG.map(avatar => [`${avatar.id}.svg`, avatar.src] as const),
]);

export function downloadBrandAsset(filename: string | undefined) {
  const url = filename && downloads.get(filename);
  if (!url || !filename) throw new Error("Unknown Design Lab artwork");
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
}
