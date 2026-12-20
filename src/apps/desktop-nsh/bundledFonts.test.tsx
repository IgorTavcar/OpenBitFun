import { expect, test } from "nsh/test";
import "./src/bundledFonts";
import { currentLocale } from "../../nsh-ui/src/i18n";
import {
  componentAppearance,
  fontMono,
  fontSans,
  inputFontSans,
  selectedRowFontWeight,
  textStyle,
  uiFontWeight,
} from "../../nsh-ui/src/theme";
import { createDiffViewStyles, createEditorStyles, createMarkdownStyles } from "../../nsh-ui/src/ui/markdown";

test("registering desktop code fonts leaves controls and body text on the system UI font", () => {
  for (const locale of ["zh-CN", "en-US", "zh-TW"] as const) {
    currentLocale.set(locale);
    const stack = fontSans();
    expect(stack.split(", ")[0]).toBe("system-ui");
    expect(componentAppearance().fontFamily).toBe(stack);
    expect(textStyle("body").fontFamily).toBe(stack);
    expect(stack).toContain(locale === "zh-TW" ? '"Microsoft JhengHei UI"' : '"Microsoft YaHei UI"');
    expect(stack).toContain(locale === "zh-TW" ? '"Noto Sans CJK TC"' : '"Noto Sans CJK SC"');
    expect(stack).not.toMatch(/Sarasa|HarmonyOS|Fira Code/);
  }
});

test("Windows maps 500/600 to native CJK system weights while Linux and macOS keep 500/600", () => {
  for (const locale of ["zh-CN", "en-US", "zh-TW"] as const) {
    currentLocale.set(locale);
    expect(uiFontWeight("400", "windows")).toBe("400");
    expect(uiFontWeight("500", "windows")).toBe("400");
    expect(uiFontWeight("600", "windows")).toBe("700");
    expect(uiFontWeight("700", "windows")).toBe("700");
    expect(selectedRowFontWeight("windows")).toBe("700");
    for (const targetOs of ["linux", "macos"] as const) {
      expect(uiFontWeight("500", targetOs)).toBe("500");
      expect(uiFontWeight("600", targetOs)).toBe("600");
      expect(selectedRowFontWeight(targetOs)).toBe("500");
    }
  }
});

test("Windows RichEdit stays on system fonts while Linux inputs follow the display language", () => {
  for (const locale of ["zh-CN", "en-US", "zh-TW"] as const) {
    currentLocale.set(locale);
    const input = inputFontSans(undefined, "windows");
    expect(input.split(", ")[0]).toBe(locale === "zh-TW" ? '"Microsoft JhengHei UI"' : '"Microsoft YaHei UI"');
    expect(input.includes("HarmonyOS")).toBe(false);
    expect(input.includes("Sarasa")).toBe(false);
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
    expect(family.includes("Sarasa")).toBe(false);
  }
  // Both Chinese locales have CJK typography; their font fallback must still invalidate the cache.
  currentLocale.set("zh-CN");
  const simplified = createMarkdownStyles();
  currentLocale.set("zh-TW");
  expect(createMarkdownStyles() === simplified).toBe(false);
});
