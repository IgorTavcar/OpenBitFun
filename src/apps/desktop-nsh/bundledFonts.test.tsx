import { expect, test } from "nsh/test";
import "./src/bundledFonts";
import { currentLocale } from "../../nsh-ui/src/i18n";
import {
  componentAppearance,
  fontMono,
  fontSans,
  hasBundledUiFonts,
  inputFontSans,
  selectedRowFontWeight,
  textStyle,
  uiFontWeight,
} from "../../nsh-ui/src/theme";
import { createDiffViewStyles, createEditorStyles, createMarkdownStyles } from "../../nsh-ui/src/ui/markdown";

test("registering desktop fonts puts unified Sarasa UI SC first across every locale", () => {
  expect(hasBundledUiFonts()).toBe(true);
  for (const locale of ["zh-CN", "en-US", "zh-TW"] as const) {
    currentLocale.set(locale);
    const stack = fontSans();
    expect(stack.split(", ")[0]).toBe('"Sarasa UI SC"');
    expect(componentAppearance().fontFamily).toBe(stack);
    expect(textStyle("body").fontFamily).toBe(stack);
    expect(stack).toContain(locale === "zh-TW" ? '"Microsoft JhengHei UI"' : '"Microsoft YaHei UI"');
    expect(stack).toContain(locale === "zh-TW" ? '"Noto Sans CJK TC"' : '"Noto Sans CJK SC"');
    expect(stack).not.toMatch(/HarmonyOS|Fira Code/);
  }
});

test("Windows and Linux map 500 to Sarasa UI SC SemiBold (600) across all locales while keeping 400/600/700 distinct", () => {
  for (const locale of ["zh-CN", "en-US", "zh-TW"] as const) {
    currentLocale.set(locale);
    for (const targetOs of ["windows", "linux"] as const) {
      expect(uiFontWeight("400", targetOs)).toBe("400");
      expect(uiFontWeight("500", targetOs)).toBe("600");
      expect(uiFontWeight("600", targetOs)).toBe("600");
      expect(uiFontWeight("700", targetOs)).toBe("700");
      expect(selectedRowFontWeight(targetOs)).toBe("600");
    }
    expect(uiFontWeight("500", "macos")).toBe("500");
    expect(selectedRowFontWeight("macos")).toBe("500");
  }
});

test("Windows RichEdit stays on system fonts while Linux inputs follow unified Sarasa UI SC", () => {
  for (const locale of ["zh-CN", "en-US", "zh-TW"] as const) {
    currentLocale.set(locale);
    const input = inputFontSans(undefined, "windows");
    expect(input.split(", ")[0]).toBe(locale === "zh-TW" ? '"Microsoft JhengHei UI"' : '"Microsoft YaHei UI"');
    expect(input.includes("HarmonyOS")).toBe(false);
    expect(inputFontSans(undefined, "linux")).toBe(fontSans(locale));
  }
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
    expect(family.includes("HarmonyOS")).toBe(false);
  }
  // Both Chinese locales have CJK typography; their font fallback must still invalidate the cache.
  currentLocale.set("zh-CN");
  const simplified = createMarkdownStyles();
  currentLocale.set("zh-TW");
  expect(createMarkdownStyles() === simplified).toBe(false);
});
