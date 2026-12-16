import { expect, test } from "nsh/test";
import "./src/bundledFonts";
import { currentLocale } from "../../nsh-ui/src/i18n";
import { componentAppearance, fontMono, fontSans, inputFontSans, textStyle } from "../../nsh-ui/src/theme";
import { createDiffViewStyles, createEditorStyles, createMarkdownStyles } from "../../nsh-ui/src/ui/markdown";

test("the bundled desktop UI switches font families with its display language and keeps Windows inputs sans-serif", () => {
  currentLocale.set("zh-CN");
  const zhStack = fontSans();
  expect(zhStack.split(", ").slice(0, 2)).toEqual(['"HarmonyOS Sans SC"', '"HarmonyOS Sans"']);
  expect(componentAppearance().fontFamily).toBe(zhStack);
  expect(textStyle("body").fontFamily).toBe(zhStack);
  expect(inputFontSans("zh-CN", "windows").split(", ")[0]).toBe('"Microsoft YaHei UI"');
  expect(inputFontSans("zh-CN", "windows").includes("HarmonyOS")).toBe(false);
  expect(inputFontSans("zh-CN", "linux")).toBe(zhStack);

  currentLocale.set("en-US");
  const enStack = fontSans();
  expect(enStack.split(", ").slice(0, 2)).toEqual(['"HarmonyOS Sans"', '"HarmonyOS Sans SC"']);
  expect(componentAppearance().fontFamily).toBe(enStack);
  expect(textStyle("body").fontFamily).toBe(enStack);
  expect(inputFontSans("en-US", "windows").split(", ")[0]).toBe('"Microsoft YaHei UI"');
  expect(inputFontSans("en-US", "windows").includes("HarmonyOS")).toBe(false);
  expect(inputFontSans("en-US", "linux")).toBe(enStack);

  currentLocale.set("zh-TW");
  const tcStack = fontSans();
  expect(tcStack.split(", ")[0]).toBe("system-ui");
  expect(tcStack.includes("HarmonyOS")).toBe(false);
  expect(componentAppearance().fontFamily).toBe(tcStack);
  expect(textStyle("body").fontFamily).toBe(tcStack);
  expect(inputFontSans("zh-TW", "windows").split(", ")[0]).toBe('"Microsoft JhengHei UI"');
  expect(inputFontSans("zh-TW", "linux")).toBe(tcStack);
});

test("code keeps the bundled Latin face and follows the display language for missing glyphs", () => {
  for (const locale of ["zh-CN", "en-US", "zh-TW"] as const) {
    currentLocale.set(locale);
    const family = fontMono();
    expect(family.split(", ")[0]).toBe("'Fira Code'");
    expect(family.includes(fontSans())).toBe(true);
    expect(family.indexOf("Consolas") < family.indexOf(fontSans())).toBe(true);
    for (const options of [undefined, { compact: true }, { baseFontSize: 16 }]) {
      const markdown = createMarkdownStyles(options);
      expect(markdown.root).toMatchObject({ fontFamily: fontSans(locale) });
      expect(markdown.code).toMatchObject({ fontFamily: family });
      expect(markdown.codeBlockCode).toMatchObject({ fontFamily: family });
    }
    expect(createEditorStyles().line).toMatchObject({ fontFamily: family });
    expect(createDiffViewStyles().line).toMatchObject({ fontFamily: family });
    if (locale === "zh-TW") expect(family.includes("HarmonyOS")).toBe(false);
  }
  // Both Chinese locales have CJK typography; their font fallback must still invalidate the cache.
  currentLocale.set("zh-CN");
  const simplified = createMarkdownStyles();
  currentLocale.set("zh-TW");
  expect(createMarkdownStyles() === simplified).toBe(false);
});
