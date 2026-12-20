import { cleanup, effect, host, keymap, List, Scroll, signal, View, windowSize, type JSX, type ListRef } from "nsh";
import { Button, Field, Glyph, IconButton, Modal, Select, TextLabel, token } from "@openbitfun/nsh-ui";
import type { DesignLabLocale, TranslateParams } from "../src/i18n/core.mjs";
import type { MessageKey } from "../src/i18n/messages";
import type { NativeLabState, NativeSearchResult } from "../src/nativeLabContract";
import { icons, LabText, space, type LabNavigationProps } from "./chrome";
import { PrimaryNav, SectionNav } from "./Navigation";

function Title(props: { title: string; close: string; onClose: () => void; description?: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: space(2) }}>
      <View style={{ gap: space(1), minWidth: 0, flex: 1 }}>
        <LabText role="heading.section" heading={2}>{props.title}</LabText>
        <If when={props.description}>{text => <LabText role="body.sm" tone="secondary">{text()}</LabText>}</If>
      </View>
      <IconButton label={props.close} paths={icons.close} size={26} onPress={props.onClose} />
    </View>
  );
}

export function SearchDialog(props: { nav: LabNavigationProps; locale: DesignLabLocale; onClose: () => void }) {
  const query = signal("");
  const results = signal<NativeSearchResult[]>([]);
  const loading = signal(true);
  const failure = signal("");
  const active = signal(-1);
  const composing = signal(false);
  let list: ListRef | undefined;
  const t = props.nav.t;

  effect(() => {
    let cancelled = false;
    const value = query();
    void props.locale;
    loading.set(true);
    failure.set("");
    void host.call<NativeSearchResult[]>("lab.search", { query: value }).then(rows => {
      if (cancelled) return;
      results.set(rows);
      active.set(-1);
      list?.scrollToOffset({ offset: 0, animated: false });
      loading.set(false);
    }, error => {
      if (cancelled) return;
      failure.set(String(error));
      loading.set(false);
    });
    cleanup(() => { cancelled = true; });
  });

  function move(amount: number) {
    const count = results().length;
    if (!count) return;
    const target = active() === -1 ? (amount > 0 ? 0 : count - 1) : (active() + amount + count) % count;
    active.set(target);
    list?.scrollToIndex({ index: target, viewPosition: 0.5, animated: false });
  }
  effect(() => {
    if (composing() || loading()) return;
    cleanup(keymap.bind({ down: () => move(1), up: () => move(-1) }, { when: "always", repeat: true }));
  });

  function submit() {
    const row = results()[Math.max(0, active())];
    if (!loading() && !failure() && row) props.nav.navigate(row.hash);
  }

  return (
    <Modal open label={t("search.label")} onClose={props.onClose}
      style={{ width: Math.min(560, windowSize().width - 32), padding: space(4), gap: space(4) }}>
      <Title title={t("search.label")} close={t("settings.close")} onClose={props.onClose} />
      <Field testID="lab-search-input" autoFocus value={query()} onChange={query.set} onComposition={composing.set} onSubmit={submit}
        label={t("search.label")} placeholder={t("search.placeholder")} prefix={<Glyph paths={icons.search} size={16} />}
        suffix={<View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
          <If when={query()}><IconButton label={t("design.clear")} paths={icons.close} size={24} onPress={() => query.set("")} /></If>
          <TextLabel mono size={12} tone="secondary">⌘K</TextLabel>
        </View>} />
      <If when={!failure()} else={<TextLabel tone="danger">{failure()}</TextLabel>}>
        <List each={results()} ref={ref => { list = ref ?? undefined; }} keyExtractor={result => result.hash}
          role="listbox" accessibilityLabel={t("search.label")} scrollbar={true}
          style={{ minHeight: 32, height: Math.min(windowSize().height * 0.55, 512, Math.max(32, results().length * 52)), flexShrink: 1 }}
          empty={<If when={!loading()}><TextLabel tone="muted">{t("search.noResults").replace("{query}", query())}</TextLabel></If>}>
          {(item, index) => (
            <Button label={item().label} variant="quiet" onPress={() => props.nav.navigate(item().hash)}
              selected={active() === index()} disabled={loading()}
              style={{ alignSelf: "stretch", justifyContent: "flex-start", minHeight: 52 }}>
              <Glyph paths={icons[item().icon]} size={16} />
              <View style={{ flex: 1, minWidth: 0, paddingVertical: space(1) }}>
                <LabText role="label.md" lines={1}>{item().label}</LabText>
                <LabText role="support" lines={1} tone="secondary">{item().detail}</LabText>
              </View>
            </Button>
          )}
        </List>
      </If>
    </Modal>
  );
}

const languages = [
  { value: "zh-CN", title: "简体中文" }, { value: "en-US", title: "English" }, { value: "zh-TW", title: "繁體中文" },
] as const;

function Setting(props: { label: string; children: JSX.Element }) {
  return <View style={{ gap: space(2) }}><LabText role="label.md" tone="secondary">{props.label}</LabText>{props.children}</View>;
}

export function SettingsDialog(props: {
  t: (key: MessageKey, params?: TranslateParams) => string;
  state: NativeLabState;
  changeAppearance: (partial: Partial<NativeLabState["appearance"]>) => void;
  setLocale: (locale: DesignLabLocale) => void;
  reset: () => void;
  failure: string;
  onClose: () => void;
}) {
  const t = props.t;
  return (
    <Modal open label={t("settings.title")} onClose={props.onClose}
      style={{ width: Math.min(420, windowSize().width - 32), padding: space(4), gap: space(4) }}>
      <Title title={t("settings.title")} description={t("settings.subtitle")} close={t("settings.close")} onClose={props.onClose} />
      <Scroll style={{ maxHeight: windowSize().height * 0.7 }} contentStyle={{ gap: space(4) }}>
        <Setting label={t("language.label")}>
          <Select label={t("language.label")} items={languages} value={props.state.locale} onChange={props.setLocale} />
        </Setting>
        <Setting label={t("settings.scheme")}>
          <Select label={t("settings.scheme")} value={props.state.appearance.colorScheme}
            items={[{ value: "light", title: t("settings.light") }, { value: "dark", title: t("settings.dark") }]}
            onChange={colorScheme => props.changeAppearance({ colorScheme })} />
        </Setting>
        <Setting label={t("settings.contrast")}>
          <Select label={t("settings.contrast")} value={props.state.appearance.contrast}
            items={[{ value: "standard", title: t("settings.standard") }, { value: "high", title: t("settings.highContrast") }]}
            onChange={contrast => props.changeAppearance({ contrast })} />
        </Setting>
        <Setting label={t("settings.density")}>
          <Select label={t("settings.density")} value={props.state.appearance.density}
            items={["compact", "comfortable", "touch"].map(value => {
              const density = value as NativeLabState["appearance"]["density"];
              return { value: density, title: t(`settings.${density}`) };
            })}
            onChange={density => props.changeAppearance({ density })} />
        </Setting>
        <Button label={`${t("settings.resetTokenDrafts")} · ${props.state.drafts}`} disabled={!props.state.drafts}
          variant="soft" onPress={props.reset} />
        <If when={props.failure}><TextLabel tone="danger">{props.failure}</TextLabel></If>
      </Scroll>
    </Modal>
  );
}

export function NavigationSheet(props: { nav: LabNavigationProps; onClose: () => void }) {
  return (
    <Modal open label="OpenBitFun Design" onClose={props.onClose} style={{
      width: Math.min(320, windowSize().width - 40), position: "absolute", left: 0, top: 0, height: "100%",
      padding: space(4), borderRadius: 0, gap: space(4), backgroundColor: token("color.surface.canvas"),
    }}>
      <Title title="OpenBitFun Design" close={props.nav.t("app.closeNavigation")} onClose={props.onClose} />
      <Scroll style={{ flex: 1 }} contentStyle={{ gap: space(6) }}>
        <PrimaryNav nav={props.nav} stack />
        <SectionNav nav={props.nav} />
      </Scroll>
    </Modal>
  );
}
