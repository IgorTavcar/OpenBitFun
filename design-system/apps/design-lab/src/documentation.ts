import type { MessageKey } from "./i18n/messages";

export const guideSteps = [
  { icon: "layers", title: "gettingStarted.stepContractTitle", description: "gettingStarted.stepContractDescription" },
  { icon: "palette", title: "gettingStarted.stepThemeTitle", description: "gettingStarted.stepThemeDescription" },
  { icon: "blocks", title: "gettingStarted.stepComponentTitle", description: "gettingStarted.stepComponentDescription" },
] as const satisfies readonly { icon: string; title: MessageKey; description: MessageKey }[];

export const guideSnippet = `import { colorScheme, mount, signal } from "nsh";
import { Button, DesignSystemProvider } from "@openbitfun/nsh-ui";
import systemTokens from "@openbitfun/design-tokens/tokens.json";
import themes from "@openbitfun/theme-openbitfun/theme-data.json";

function App() {
  const continued = signal(false);
  const appearance = () => ({
    tokens: { ...systemTokens, ...(colorScheme() === "dark" ? themes.dark : themes.light) },
    fontFamily: systemTokens["font.family.sans"],
    monospace: systemTokens["font.family.mono"],
  });
  return (
    <DesignSystemProvider appearance={appearance()}>
      <Button
        label={continued() ? "Done" : "Continue"}
        variant="primary"
        onPress={() => continued.set(true)}
      />
    </DesignSystemProvider>
  );
}

mount(() => <App />);`;

const repository = "https://github.com/GCWing/OpenBitFun/blob/openbitfun-rs/design-system";

export const resources = ([
  { icon: "book", path: "README.md", title: "resources.designSystemTitle", description: "resources.designSystemDescription" },
  { icon: "blocks", path: "packages/nsh-ui/README.md", title: "resources.uiTitle", description: "resources.uiDescription" },
  { icon: "code", path: "packages/design-tokens/README.md", title: "resources.tokensTitle", description: "resources.tokensDescription" },
  { icon: "palette", path: "packages/theme-openbitfun/README.md", title: "resources.themeTitle", description: "resources.themeDescription" },
  { icon: "shield", path: "docs/release-policy.md", title: "resources.releaseTitle", description: "resources.releaseDescription" },
  { icon: "file", path: "AGENTS.md", title: "resources.contributorTitle", description: "resources.contributorDescription" },
] as const satisfies readonly { icon: string; path: string; title: MessageKey; description: MessageKey }[])
  .map(({ path, ...resource }) => ({ ...resource, href: `${repository}/${path}` }));
