import { cleanup, computed, effect, host, keymap, mount, Scroll, signal, Text, View, windowSize, type ScrollRef } from "nsh";
import { IconButton, UiTheme, token } from "@openbitfun/nsh-ui";
import { interpolateMessage, type TranslateParams } from "../src/i18n/core.mjs";
import type { MessageKey } from "../src/i18n/messages";
import { getNativePage, nativeReference, nativeTokenScope, tokenScope } from "../src/labRouting";
import { themeDataName, type NativeLabBoot, type NativeLabState } from "../src/nativeLabContract";
import type { TokenDrafts } from "../src/token-editor/model";
import { icons, size, space, Wordmark, type LabNavigationProps } from "./chrome";
import { PrimaryNav, SectionNav } from "./Navigation";
import { GettingStarted, Resources } from "./Documentation";
import { NavigationSheet, SearchDialog, SettingsDialog } from "./Dialogs";
import { Colors } from "./Colors";
import { Foundations } from "./Foundations";
import { TokenWorkbench } from "./TokenWorkbench";
import { SubagentIp } from "./SubagentIp";
import { BrandGallery } from "./BrandGallery";
import { Overview } from "./Overview";
import { Patterns } from "./Patterns";
import { Conversation } from "./Conversation";
import { CatalogReference } from "./CatalogReference";
import { ButtonWorkbench } from "./ButtonWorkbench";
import { DraftTheme } from "./TokenEffectPreview";
import { getFoundationChapter, type FoundationSectionId } from "../src/foundationChapters";

const stack = () => windowSize().width <= 860;
const narrow = () => windowSize().width <= 600;
const inset = () => Math.max(0, (windowSize().width - 1296) / 2);

function Lab(props: { boot: NativeLabBoot }) {
  const state = signal(props.boot.state);
  const page = signal(props.boot.page);
  const routeHash = signal(props.boot.hash ?? "");
  const navigationRevision = signal(0);
  const chapter = signal<FoundationSectionId>(getFoundationChapter(routeHash()) ?? "colors");
  const popup = signal<"settings" | "search" | "navigation" | null>(null);
  const failure = signal("");
  const tokenDrafts = signal<TokenDrafts>(props.boot.tokenDrafts ?? {});
  const draftFailure = signal("");
  const overviewScroll = signal(0);
  const fullscreen = signal(false);
  let scroll: ScrollRef | undefined;

  function t(key: MessageKey, params?: TranslateParams) {
    return interpolateMessage(state().text[key] ?? key, params);
  }

  function navigate(hash: string) {
    popup.set(null);
    if (!hash.startsWith("#brand/")) scroll?.scrollTo({ y: 0, animated: false });
    void host.call("lab.navigate", { hash });
  }

  function setFullscreen(next: boolean) {
    if (next === fullscreen()) return;
    fullscreen.set(next);
    if (next) scroll?.scrollTo({ y: 0, animated: false });
    void host.call("lab.fullscreen", { fullscreen: next }).catch(() => {});
  }

  let revision = 0;
  let appearance = props.boot.state.appearance;
  function change(name: string, args?: Record<string, unknown>) {
    const request = ++revision;
    failure.set("");
    void host.call<NativeLabState>(name, args).then(next => {
      if (request !== revision) return;
      appearance = next.appearance;
      state.set(next);
    }, error => {
      if (request === revision) failure.set(String(error));
    });
  }
  function changeAppearance(partial: Partial<NativeLabState["appearance"]>) {
    appearance = { ...appearance, ...partial };
    change("lab.appearance", { appearance });
  }

  let draftsRevision = 0;
  function changeDrafts(drafts: TokenDrafts) {
    const request = ++draftsRevision;
    tokenDrafts.set(drafts);
    draftFailure.set("");
    void host.call("lab.tokens.update", { drafts }).catch(error => {
      if (draftsRevision === request) draftFailure.set(String(error));
    });
  }
  const nav: LabNavigationProps = {
    url: props.boot.url, get page() { return page(); }, get chapter() { return chapter(); }, t, navigate,
    get component() { return page() === "components" ? "Button" : nativeReference(routeHash())?.name; },
  };
  const theme = computed(() => ({
    tokens: state().tokens, fontFamily: state().tokens["type.body.md.fontFamily"],
    monospace: state().tokens["type.code.sm.fontFamily"],
  }));

  cleanup(host.on<string>("lab.route", hash => {
    const next = getNativePage(hash);
    const changedPage = next !== page();
    page.set(next);
    if (changedPage) setFullscreen(false);
    routeHash.set(hash);
    navigationRevision.update(value => value + 1);
    popup.set(null);
    if (changedPage && next !== "foundations") scroll?.scrollTo({ y: 0, animated: false });
  }));
  cleanup(host.on("lab.exit-fullscreen", () => fullscreen.set(false)));
  cleanup(keymap.bind("mod+k", () => popup.update(open => open === "search" ? null : "search"), { when: "always" }));
  effect(() => {
    if (popup()) cleanup(keymap.bind("escape", () => popup.set(null), { when: "always", overFocused: true }));
    else if (fullscreen()) cleanup(keymap.bind("escape", () => setFullscreen(false), { when: "always", overFocused: true }));
  });

  const directory = () => page() === "components" || page() === "component";
  function contentTop() {
    if (page() === "brand") return space(narrow() ? 5 : 6);
    if (page() === "foundations") return space(8);
    return space(narrow() || directory() ? 6 : 8);
  }
  const contentPadding = () => ({
    paddingHorizontal: space(narrow() ? 4 : 6),
    paddingTop: contentTop(),
    paddingBottom: space(narrow() ? 8 : 12),
  });

  return (
    <UiTheme.Provider value={theme()}>
      <View style={{ flex: 1, backgroundColor: token("color.surface.canvas") }}>
        <View style={{
          display: fullscreen() ? "none" : "flex", height: space(16), flexDirection: "row", alignItems: "center", justifyContent: "space-between",
          paddingHorizontal: inset() + space(stack() ? 4 : 6), gap: space(stack() ? 2 : 6), flexShrink: 0,
        }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), minWidth: 0, flexShrink: 1 }}>
            <If when={stack()}>
              <IconButton label={t("app.openNavigation")} paths={icons.menu} onPress={() => popup.set("navigation")}
                expanded={popup() === "navigation"} size={size("control.iconButton.standardSize")} />
            </If>
            <Wordmark nav={nav} />
          </View>
          <If when={!stack()}>
            <View style={{
              position: "absolute", left: 0, right: 0, alignItems: "center", justifyContent: "center", pointerEvents: "box-none",
            }}>
              <PrimaryNav nav={nav} />
            </View>
          </If>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(narrow() ? 1 : 2), flexShrink: 0 }}>
            <IconButton label={t("search.label")} paths={icons.search} onPress={() => popup.set("search")}
              expanded={popup() === "search"} size={size("control.iconButton.standardSize")} />
            <IconButton label={t(state().appearance.colorScheme === "light" ? "theme.switchToDark" : "theme.switchToLight")}
              paths={state().appearance.colorScheme === "light" ? icons.sun : icons.moon}
              onPress={() => changeAppearance({ colorScheme: appearance.colorScheme === "light" ? "dark" : "light" })}
              size={size("control.iconButton.standardSize")} />
            <IconButton label={t("settings.label")} paths={icons.settings} onPress={() => popup.set("settings")}
              expanded={popup() === "settings"} size={size("control.iconButton.standardSize")} />
          </View>
        </View>
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row", paddingHorizontal: page() === "overview" || fullscreen() ? 0 : inset() }}>
          <If when={!stack() && page() !== "overview" && !fullscreen()}>
            <Scroll scrollbar={true} style={{ width: (directory() ? 256 : windowSize().width <= 1100 ? 176 : 216) + space(6), flexShrink: 0 }}
              contentStyle={{ paddingLeft: space(6), paddingRight: space(4), paddingTop: space(6), paddingBottom: space(10) }}>
              <SectionNav nav={nav} />
            </Scroll>
          </If>
          <If when={page() === "foundations"} else={
            <Scroll ref={ref => { scroll = ref ?? undefined; }} scrollbar={true} style={{ flex: 1, minWidth: 0 }}
              onScroll={event => { if (page() === "overview") overviewScroll.set(event.offset.y); }}
              contentStyle={fullscreen() ? { height: windowSize().height, padding: space(3) } : page() === "overview" ? undefined : contentPadding()}>
              <If when={page() === "overview"}><Overview nav={nav} scrollTop={overviewScroll()} /></If>
              <If when={page() === "getting-started"}>
                <GettingStarted nav={nav} stack={stack()} />
              </If>
              <If when={page() === "resources"}><Resources nav={nav} stack={narrow()} /></If>
              <If when={page() === "colors"}>
                <Colors t={t} appearance={state().appearance} onAppearance={changeAppearance} />
              </If>
              <If when={page() === "tokens"}>
                <TokenWorkbench nav={nav} scope={nativeTokenScope(tokenScope(routeHash())) ?? "all"}
                  state={state()} drafts={tokenDrafts()} failure={draftFailure()} onDrafts={changeDrafts}
                  onScope={hash => { void host.call("lab.tokens.scope", { hash }); }} />
              </If>
              <If when={page() === "subagent-ip"}><SubagentIp nav={nav} /></If>
              <If when={page() === "brand"}><BrandGallery nav={nav} hash={routeHash()} revision={navigationRevision()} /></If>
              <If when={page() === "patterns"}>
                <DraftTheme context={{ density: state().appearance.density, theme: themeDataName(state().appearance) }} drafts={tokenDrafts()}>
                  <Patterns t={t} />
                </DraftTheme>
              </If>
              <If when={page() === "flow-chat-mock"}>
                <DraftTheme context={{ density: state().appearance.density, theme: themeDataName(state().appearance) }} drafts={tokenDrafts()}>
                  <Conversation t={t} locale={state().locale} fullscreen={fullscreen()} onFullscreen={setFullscreen} />
                </DraftTheme>
              </If>
              <If when={page() === "components"}>
                <DraftTheme context={{ density: state().appearance.density, theme: themeDataName(state().appearance) }} drafts={tokenDrafts()}>
                  <ButtonWorkbench nav={nav} appearance={state().appearance} />
                </DraftTheme>
              </If>
              <If when={page() === "component"}>
                <DraftTheme context={{ density: state().appearance.density, theme: themeDataName(state().appearance) }} drafts={tokenDrafts()}>
                  <Each of={[nativeReference(routeHash())].filter(component => component != null)} key={component => component.name}>
                    {component => <CatalogReference meta={component()} nav={nav} appearance={state().appearance} locale={state().locale} />}
                  </Each>
                </DraftTheme>
              </If>
            </Scroll>
          }>
            <Foundations t={t} appearance={state().appearance} hash={routeHash()} navigationRevision={navigationRevision()}
              contentStyle={contentPadding()} navigate={navigate} onAppearance={changeAppearance} onChapter={chapter.set} />
          </If>
        </View>
        <If when={popup() === "search"}>
          <SearchDialog nav={nav} locale={state().locale} onClose={() => popup.set(null)} />
        </If>
        <If when={popup() === "settings"}>
          <SettingsDialog state={{ ...state(), drafts: Object.keys(tokenDrafts()).length }} t={t} changeAppearance={changeAppearance}
            failure={failure() || draftFailure()} setLocale={locale => change("lab.locale", { locale })}
            reset={() => changeDrafts({})} onClose={() => popup.set(null)} />
        </If>
        <If when={popup() === "navigation"}>
          <NavigationSheet nav={nav} onClose={() => popup.set(null)} />
        </If>
      </View>
    </UiTheme.Provider>
  );
}

function App() {
  const loaded = signal<NativeLabBoot | null>(null);
  const failure = signal("");
  effect(() => { void host.call<NativeLabBoot>("lab.load").then(loaded.set, error => failure.set(String(error))); });
  return (
    <If when={loaded()} else={<If when={failure()}>{text => <Text accessibilityLiveRegion="assertive">{text()}</Text>}</If>}>
      {boot => <Lab boot={boot()} />}
    </If>
  );
}

mount(() => <App />);
