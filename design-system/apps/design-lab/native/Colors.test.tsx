import { expect, open, test } from "nsh/test";
import systemTokens from "@openbitfun/design-tokens/tokens.json";
import themes from "@openbitfun/theme-openbitfun/theme-data.json";
import { messages } from "../src/i18n/messages";
import { modeLabelKeys, sectionTabs } from "../src/colorReference";
import type { NativeLabBoot } from "../src/nativeLabContract";

const tabs = ["colors.semantic.title", "colors.scale.title", "colors.palette.title", "colors.mapping.title"] as const;
const tokens = Object.fromEntries(Object.entries({ ...systemTokens, ...themes.light }).map(([key, value]) => [key, String(value)]));

for (const locale of ["en-US", "zh-CN", "zh-TW"] as const) {
  test(`the Colors route exposes each section with its localized label in ${locale}`, async () => {
    const text = messages[locale];
    const boot: NativeLabBoot = {
      page: "colors", url: "https://design.example/",
      state: { text, locale, drafts: 0, appearance: { colorScheme: "light", contrast: "standard", density: "compact" },
        tokens },
    };
    const app = await open("App.tsx", { width: 1680, height: 960, host: { handlers: { "lab.load": boot } } });
    for (const label of Object.values(modeLabelKeys)) {
      await app.waitFor(`role:columnheader[${text[label]}]`);
    }
    for (const [index, tab] of sectionTabs.entries()) {
      await app.press(`role:tab[${text[tab.label]}]`);
      await app.waitFor(`role:tabpanel[${text[tabs[index]!]}]`);
      expect(app.count("role:tabpanel")).toBe(1);
    }
  });
}
