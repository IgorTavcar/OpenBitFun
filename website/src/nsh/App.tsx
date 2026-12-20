import { colorScheme, computed, effect, host, mount, signal, View } from "nsh";
import { Button, TextLabel, UiTheme, token } from "@openbitfun/nsh-ui";
import systemTokens from "@openbitfun/design-tokens/tokens.json";
import appearance from "@openbitfun/theme-openbitfun/theme-data.json";
import { Directory } from "./Directory";
import { Frame } from "./Frame";
import { Guide } from "./Guide";
import { createPlaybook, type Boot, type Route } from "./model";

const fontFamily = "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif";
const monospace = "'Fira Code', 'Cascadia Mono', 'Cascadia Code', Consolas, 'Liberation Mono', SFMono-Regular, Menlo, Monaco, 'Courier New', monospace";
const themes = {
  light: { tokens: { ...systemTokens, ...appearance.light }, fontFamily, monospace },
  dark: { tokens: { ...systemTokens, ...appearance.dark }, fontFamily, monospace },
};

function Playbook(props: { boot: Boot }) {
  const ui = createPlaybook(props.boot);
  const scheme = computed(() => ui.scheme() === "system" ? colorScheme() : ui.scheme() === "dark" ? "dark" : "light");
  host.on<Route>("playbook.route", ui.applyRoute);
  effect(() => {
    const entry = ui.current();
    const title = entry ? `${ui.local(entry, "title")} — OpenBitFun Playbook`
      : ui.translate("OpenBitFun 使用指南 · Playbook — 功能目录、上手步骤与设置参考", "OpenBitFun Playbook — Practical feature guides & settings reference");
    void host.call("playbook.appearance", { language: ui.language(), theme: ui.scheme(), scheme: scheme(), title });
  });
  return (
    <UiTheme.Provider value={themes[scheme()]}>
      <Frame ui={ui} boot={props.boot}>
        <If when={ui.current()} else={<Directory ui={ui} />}>
          {entry => <Guide ui={ui} entry={entry()} />}
        </If>
      </Frame>
    </UiTheme.Provider>
  );
}

function App() {
  const loaded = signal<Boot | null>(null);
  const failed = signal(false);
  function load() {
    failed.set(false);
    void host.call<Boot>("playbook.load").then(loaded.set, () => failed.set(true));
  }
  load();
  return (
    <If when={loaded()} else={
      <UiTheme.Provider value={themes[colorScheme()]}>
        <View accessibilityLiveRegion="polite" style={{
          flex: 1, padding: 20, alignItems: "center", justifyContent: "center", gap: 15, backgroundColor: token("color.surface.canvas"),
        }}>
          <TextLabel heading={1} size={22} weight="700">OpenBitFun Playbook</TextLabel>
          <If when={failed()} else={<TextLabel tone="muted">Loading Playbook…</TextLabel>}>
            <TextLabel tone="danger">The Playbook catalog could not be loaded.</TextLabel>
            <Button label="Retry" onPress={load} style={{ alignSelf: "center" }} />
          </If>
        </View>
      </UiTheme.Provider>
    }>
      {boot => <Playbook boot={boot()} />}
    </If>
  );
}

mount(() => <App />);
