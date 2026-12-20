import { computed, effect, host, List, Scroll, signal, View, windowSize, type JSX, type ListRef } from "nsh";
import { componentRegistry } from "@openbitfun/nsh-ui/catalog";
import { Button, Field, Glyph, OptionRow, Select, StatusPill, TabGroup, TextLabel, token } from "@openbitfun/nsh-ui";
import { tokenRoute } from "../src/labRouting";
import { themeDataName, type NativeLabState } from "../src/nativeLabContract";
import { humanizeTokenSegment, nonColorTokenCatalog, type EditableToken } from "../src/token-editor/catalog";
import {
  clearSavedTokenDrafts, getActiveTokenMode, getTokenDraftKey, getTokenValue, invalidTokenChanges,
  serializeTokenChanges, validateTokenValue, type TokenDrafts, type TokenEditorContext,
} from "../src/token-editor/model";
import {
  categoryFilterKeys, categoryFilters, categoryLabel, tokenIdentity, tokenOwners, validationMessageKeys, visibleWorkbenchTokens,
  type CategoryFilter, type CollectionFilter,
} from "../src/token-editor/workbenchCatalog";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";
import { compact, CopyAction, replayGlyph } from "./SpecimenTools";
import { TokenEffectPreview } from "./TokenEffectPreview";

const saveGlyph = ["M5 3h12l4 4v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm2 0v6h10V3M7 21v-7h10v7"];
const downloadGlyph = ["M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4"];
const collections = ["all", "system", "theme"] as const;
const stack = () => windowSize().width <= 1100;
const rowColumns = () => compact() ? "minmax(0,1.5fr) minmax(0,1fr)" : "minmax(0,1.35fr) minmax(0,.95fr) minmax(0,.7fr)";

type Operation = { kind: "writing" } | { kind: "saved"; count: number } | { kind: "exported" } | { kind: "error"; detail?: string };

export function TokenWorkbench(props: {
  nav: LabNavigationProps;
  scope: string;
  state: NativeLabState;
  drafts: TokenDrafts;
  failure: string;
  onDrafts: (drafts: TokenDrafts) => void;
  onScope: (hash: string) => void;
}) {
  const category = signal<CategoryFilter>("all");
  const collection = signal<CollectionFilter>("all");
  const query = signal("");
  const selectedId = signal("");
  const writable = signal<boolean | undefined>(undefined);
  const operation = signal<Operation>();
  const writing = () => operation()?.kind === "writing";
  const t = props.nav.t;
  const context = computed<TokenEditorContext>(() => ({ density: props.state.appearance.density, theme: themeDataName(props.state.appearance) }));
  const visible = computed(() => visibleWorkbenchTokens({ collection: collection(), category: category(), scope: props.scope, query: query() }, t));
  const selected = computed(() => visible().find(item => tokenIdentity(item) === selectedId()) ?? visible()[0]);
  let rows: ListRef | undefined;

  effect(() => { void host.call<boolean>("lab.tokens.status").then(writable.set, () => writable.set(false)); });
  effect(() => {
    void visible();
    rows?.scrollToOffset({ offset: 0, animated: false });
  });

  const changes = computed(() => serializeTokenChanges(props.drafts));
  const invalid = computed(() => invalidTokenChanges(changes()));
  const draftKey = (item: EditableToken) => getTokenDraftKey(item.collection, getActiveTokenMode(item, context()), item.name);
  const edited = (item: EditableToken) => props.drafts[draftKey(item)] !== undefined;
  const value = (item: EditableToken) => getTokenValue(item, context(), props.drafts);

  function changeToken(item: EditableToken, input: string) {
    const key = draftKey(item);
    const drafts = { ...props.drafts };
    if (input === item.values[getActiveTokenMode(item, context())]) delete drafts[key];
    else drafts[key] = input;
    props.onDrafts(drafts);
  }

  function resetToken(item: EditableToken) {
    const drafts = { ...props.drafts };
    delete drafts[draftKey(item)];
    props.onDrafts(drafts);
  }

  async function save() {
    if (writing() || !writable() || !changes().length || invalid().length) return;
    const submitted = changes();
    operation.set({ kind: "writing" });
    try {
      const result = await host.call<{ count: number }>("lab.tokens.save", { drafts: props.drafts });
      props.onDrafts(clearSavedTokenDrafts(props.drafts, submitted));
      operation.set({ kind: "saved", count: result.count });
    } catch (error) {
      operation.set({ kind: "error", detail: error instanceof Error ? error.message : undefined });
    }
  }

  async function exportDrafts() {
    try {
      await host.call("lab.tokens.download", { drafts: props.drafts });
      operation.set({ kind: "exported" });
    } catch {
      operation.set({ kind: "error" });
    }
  }

  function sourceMessage() {
    const status = operation();
    switch (status?.kind) {
      case "writing": return t("tokens.status.writing");
      case "saved": return t("tokens.status.saved", { count: status.count });
      case "exported": return t("tokens.status.exported");
      case "error": return status.detail || t("tokens.status.failed");
      default: return t(writable() ? "tokens.status.ready" : writable() === false ? "tokens.status.draft" : "tokens.status.checking");
    }
  }

  const actionStyle = () => ({ borderRadius: size("radius.pill"), minHeight: size("control.height.sm") });

  return (
    <View style={{ gap: space(5) }}>
      <View style={{ flexDirection: compact() ? "column" : "row", justifyContent: "space-between", alignItems: compact() ? "flex-start" : "flex-end",
        gap: space(4), marginBottom: space(1) }}>
        <LabText role="heading.page" heading={1}>{t("tokens.title")}</LabText>
        <View style={{ gap: space(2), alignItems: compact() ? "flex-start" : "flex-end", minWidth: 0, flexShrink: 1 }}>
          <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", gap: space(2), alignItems: "center" }}>
            <View style={{ width: 7, height: 7, borderRadius: size("radius.pill"),
              backgroundColor: token(writable() ? "color.content.primary" : "color.content.muted") }} />
            <LabText role="body.xs" tone="muted">{props.failure || sourceMessage()}</LabText>
          </View>
          <If when={invalid().length > 0}>
            <TextLabel size={size("type.body.xs.fontSize")} tone="danger" style={{ flexShrink: 1 }}>
              {t("tokens.invalidEdits", { count: invalid().length })}
            </TextLabel>
          </If>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(2), justifyContent: compact() ? "flex-start" : "flex-end" }}>
            <LabText role="body.xs" tone="muted">{t("tokens.editCount", { count: changes().length })}</LabText>
            <Button label={t("tokens.reset")} size="sm" style={actionStyle()} disabled={!changes().length || writing()} onPress={() => props.onDrafts({})}>
              <Glyph size={14} paths={replayGlyph} /><LabText role="label.sm">{t("tokens.reset")}</LabText>
            </Button>
            <Button label={t("tokens.export")} size="sm" style={actionStyle()} disabled={!changes().length || writing()} onPress={() => void exportDrafts()}>
              <Glyph size={14} paths={downloadGlyph} /><LabText role="label.sm">{t("tokens.export")}</LabText>
            </Button>
            <Button label={t(writing() ? "tokens.saving" : "tokens.saveSource")} size="sm" variant="primary" style={actionStyle()}
              busy={writing()} disabled={!writable() || !changes().length || invalid().length > 0 || writing()} onPress={() => void save()}>
              <Glyph size={14} paths={saveGlyph} color={token("color.action.primary.content")} />
              <TextLabel size={size("type.label.sm.fontSize")} style={{ color: token("color.action.primary.content") }}>
                {t(writing() ? "tokens.saving" : "tokens.saveSource")}
              </TextLabel>
            </Button>
          </View>
        </View>
      </View>

      <Scroll horizontal scrollbar={false} style={{ minWidth: 0, height: size("control.tabGroup.itemHeight") + space(2), flexShrink: 0 }}
        contentStyle={{ alignItems: "center", paddingHorizontal: space(1), paddingVertical: space(1) }}>
        <TabGroup label={t("tokens.categoriesLabel")} value={category()} onChange={category.set} variant="surface"
          items={categoryFilters.map(filter => ({ value: filter.id, label: t(categoryFilterKeys[filter.id]) }))} />
      </Scroll>

      <View role="region" accessibilityLabel={t("tokens.catalogLabel")} style={{ flexDirection: stack() ? "column" : "row", gap: space(5),
        alignItems: stack() ? "stretch" : "flex-start", borderRadius: size("radius.lg"), backgroundColor: token("color.surface.panel") }}>
        <View style={{ flex: stack() ? undefined : 1, minWidth: 0 }}>
          <View style={{ display: "grid", gridTemplateColumns: compact() ? "minmax(0,1fr)" : "minmax(0,1fr) minmax(0,.65fr) minmax(0,.85fr)",
            alignItems: "center", gap: space(2), padding: space(4) }}>
            <Field testID="token-search" label={t("tokens.searchLabel")} value={query()} placeholder={t("tokens.searchPlaceholder")} onChange={query.set}
              prefix={<Glyph paths={icons.search} size={16} tone="muted" />} />
            <Select compact label={t("tokens.collectionFilter")} value={collection()} onChange={collection.set}
              items={collections.map(value => ({ value, title: t(`tokens.collection.${value}`) }))} />
            <Select compact label={t("tokens.componentFilter")} value={props.scope} onChange={value => props.onScope(tokenRoute(value))}
              items={[{ value: "all", title: t("tokens.components.all") }, ...componentRegistry.map(item => ({ value: item.name, title: item.name }))]} />
          </View>
          <View style={{ display: "grid", gridTemplateColumns: rowColumns(), minHeight: 40, alignItems: "center",
            paddingHorizontal: space(4), backgroundColor: token("color.surface.tertiary"), borderBottomWidth: 1, borderColor: token("color.border.subtle") }}>
            <LabText role="label.sm" strong tone="muted">{t("tokens.column.token")}</LabText>
            <LabText role="label.sm" strong tone="muted">{t("tokens.column.value")}</LabText>
            <If when={!compact()}><LabText role="label.sm" strong tone="muted">{t("tokens.column.category")}</LabText></If>
          </View>
          <If when={visible().length > 0} else={<View style={{ height: 220, alignItems: "center", justifyContent: "center" }}>
            <LabText role="body.xs" tone="muted">{t("tokens.empty")}</LabText></View>}>
            <List each={visible()} keyExtractor={tokenIdentity} estimatedItemSize={58} role="listbox" accessibilityLabel={t("tokens.listLabel")}
              scrollbar={true} ref={ref => { rows = ref; }} style={{ height: Math.min(610, visible().length * 58), minWidth: 0 }}>
              {item => <OptionRow label={item().name} selected={selected() === item()} onPress={() => selectedId.set(tokenIdentity(item()))}
                style={{ display: "grid", gridTemplateColumns: rowColumns(), alignItems: "center", height: 58, gap: space(2), paddingHorizontal: space(4),
                  borderBottomWidth: size("border.width.default"), borderColor: token("color.border.subtle") }}>
                <View style={{ gap: space(1), minWidth: 0 }}>
                  <LabText role="label.sm" lines={1} strong>{humanizeTokenSegment(item().name.split(".").at(-1) ?? item().name)}</LabText>
                  <LabText role="code.sm" lines={1} tone="muted">{item().name}</LabText>
                </View>
                <LabText role="code.sm" lines={1} tone="muted">{value(item())}</LabText>
                <If when={!compact()}>
                  <LabText role="body.xs" tone="secondary" lines={1}>{categoryLabel(item().category, t)}</LabText>
                </If>
                <If when={edited(item())}><View accessibilityLabel={t("tokens.edited")} style={{ position: "absolute", top: 12, right: 10, width: 6,
                  height: 6, borderRadius: size("radius.pill"), backgroundColor: token("color.content.primary") }} /></If>
              </OptionRow>}
            </List>
          </If>
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: space(2), minHeight: 42,
            alignItems: "center", paddingHorizontal: space(4), backgroundColor: token("color.surface.tertiary") }}>
            <LabText role="body.xs" tone="muted">{t("tokens.showing", { visible: visible().length, total: nonColorTokenCatalog.length })}</LabText>
            <LabText role="body.xs" tone="muted">{context().density} · {context().theme}</LabText>
          </View>
        </View>
        <View role="region" accessibilityLabel={t("tokens.inspectorLabel")} style={{ width: stack() ? undefined : 320, minWidth: 0,
          borderRadius: size("radius.lg"), backgroundColor: token("color.surface.subtle") }}>
          <If when={selected()} else={<View style={{ padding: space(5) }}>
            <LabText role="body.xs" tone="muted">{t("tokens.inspector.empty")}</LabText></View>}>
            {item => <TokenInspector item={item()} t={t} locale={props.state.locale} context={context()} value={value(item())} edited={edited(item())}
              onEdit={input => changeToken(item(), input)} onReset={() => resetToken(item())} />}
          </If>
        </View>
      </View>
      <TokenEffectPreview nav={props.nav} scope={props.scope} context={context()} drafts={props.drafts} locale={props.state.locale} />
    </View>
  );
}

function InspectorSection(props: { children: JSX.Element }) {
  return <View style={{ gap: space(2), paddingHorizontal: space(5), paddingVertical: space(5) }}>{props.children}</View>;
}

function TokenInspector(props: {
  t: LabNavigationProps["t"];
  locale: NativeLabState["locale"];
  item: EditableToken;
  context: TokenEditorContext;
  value: string;
  edited: boolean;
  onEdit: (value: string) => void;
  onReset: () => void;
}) {
  const t = props.t;
  const mode = () => getActiveTokenMode(props.item, props.context);
  const collection = () => t(`tokens.collection.${props.item.collection}`);
  const category = () => categoryLabel(props.item.category, t);
  const error = () => {
    const raw = props.edited ? validateTokenValue(props.item.type, props.value) : undefined;
    const label = raw && validationMessageKeys[raw];
    return label ? t(label) : raw;
  };
  return <>
    <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", padding: space(5), gap: space(3) }}>
      <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
        <LabText role="label.sm" tone="muted">{t("tokens.inspector.collectionToken", { collection: collection() })}</LabText>
        <LabText role="body.lg" heading={2} strong>{props.item.name}</LabText>
      </View>
      <If when={props.edited}><StatusPill label={t("tokens.edited")} /></If>
    </View>
    <InspectorSection>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space(3) }}>
        <LabText role="label.sm" strong>{t("tokens.inspector.value")}</LabText><LabText role="body.xs" tone="muted">{mode()}</LabText>
      </View>
      <Field testID="token-value" label={t("tokens.valueInput", { name: props.item.name })} value={props.value} onChange={props.onEdit} invalid={Boolean(error())}
        keyboardType={props.item.type === "number" ? "decimal-pad" : props.item.type === "fontWeight" ? "number-pad" : "default"} />
      <If when={error()}>{message => <View accessibilityLiveRegion="polite">
        <TextLabel size={size("type.body.xs.fontSize")} tone="danger">{message()}</TextLabel></View>}</If>
      <If when={props.edited}>
        <Button label={t("tokens.inspector.resetToken")} variant="text" size="sm" onPress={props.onReset} />
      </If>
    </InspectorSection>
    <InspectorSection>
      <LabText role="label.sm" strong>{t("tokens.inspector.cssVariable")}</LabText>
      <CopyAction t={t} label={props.item.cssVariable} value={props.item.cssVariable} actionLabel={t("tokens.inspector.copyCssVariable")} stretch />
    </InspectorSection>
    <InspectorSection>
      <LabText role="label.sm" strong>{t("tokens.inspector.description")}</LabText>
      <LabText role="body.xs" tone="secondary">{props.locale === "en-US" && props.item.description ? props.item.description
        : t("tokens.inspector.genericDescription", { collection: collection(), category: category() })}</LabText>
    </InspectorSection>
    <InspectorSection>
      <LabText role="label.sm" strong>{t("tokens.inspector.references")}</LabText>
      <If when={tokenOwners(props.item.name).length > 0} else={<LabText role="body.xs" tone="secondary">{t("tokens.inspector.sharedFoundation")}</LabText>}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(1) }}>
          <Each of={tokenOwners(props.item.name)}>{item => <StatusPill label={item()} />}</Each>
        </View>
      </If>
    </InspectorSection>
    <InspectorSection>
      <InspectorProperty label={t("tokens.inspector.type")} value={props.item.type} />
      <InspectorProperty label={t("tokens.inspector.category")} value={category()} />
      <InspectorProperty label={t("tokens.inspector.mode")} value={mode()} />
    </InspectorSection>
  </>;
}

function InspectorProperty(props: { label: string; value: string }) {
  return <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space(4) }}>
    <LabText role="label.sm" strong>{props.label}</LabText><LabText role="body.xs" tone="secondary">{props.value}</LabText>
  </View>;
}
