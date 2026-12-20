import { cleanup, computed, effect, signal, Text, untracked, View, type JSX } from "nsh";
import { invokeCommand } from "../bridge";
import { isCommandMissing, workspaceFields } from "../externalImportStore";
import { tr } from "../i18n";
import { skillsCatalogContextKey } from "../skillsCatalogStore";
import { activeWorkspace } from "../state";
import { space, textStyle } from "../theme";
import { Badge, Button, ConfigRow, ConfigSection, InlineBanner } from "../ui/primitives";
import { matchesExternalResource, type ExternalResourceStatus } from "./ExternalResourceOverview";
import { ExternalResourceDetails, ExternalResourceTable, ExternalResourceTableRow } from "./ExternalResourceTable";

interface InstructionSource {
  ecosystemId: string;
  name: string;
  path: string;
  scope: "user" | "project";
  pathPatterns: string[];
}

interface InstructionCatalog {
  schemaVersion: number;
  entries: InstructionSource[];
  failedEcosystems: string[];
}

type CatalogState =
  | { kind: "loading" | "error" | "unsupported" }
  | { kind: "ready"; catalog: InstructionCatalog };

const command = "get_instruction_source_catalog";

function readCatalog(value: InstructionCatalog): InstructionCatalog {
  if (value?.schemaVersion !== 1 || !Array.isArray(value.failedEcosystems)
    || !value.failedEcosystems.every(id => typeof id === "string")
    || !Array.isArray(value.entries) || !value.entries.every(entry => entry
      && typeof entry.ecosystemId === "string" && typeof entry.name === "string" && typeof entry.path === "string"
      && (entry.scope === "user" || entry.scope === "project") && Array.isArray(entry.pathPatterns)
      && entry.pathPatterns.every(pattern => typeof pattern === "string"))) {
    throw new Error("invalid_response");
  }
  return value;
}

function sourceId(source: InstructionSource): string {
  return JSON.stringify([source.ecosystemId, source.scope, source.path]);
}

function scopeLabel(source: InstructionSource): string {
  return tr(source.scope === "project" ? "settings.externalImports.scope.project" : "settings.externalImports.scope.user");
}

function applicationLabel(source: InstructionSource): string {
  return tr(source.pathPatterns.length > 0 ? "settings.externalImports.instructions.conditional" : "settings.externalImports.instructions.startup");
}

export function ExternalAppInstructions(props: {
  ecosystemId: string;
  appName: string;
  refreshVersion: number;
  visible: boolean;
  query: string;
  renderCatalog: (content: JSX.Element) => JSX.Element;
  onSummaryChange: (id: string, status: ExternalResourceStatus) => void;
}) {
  const result = signal<{ scope: string; state: CatalogState } | null>(null);
  const detail = signal<InstructionSource | null>(null);
  const state = () => {
    const response = result();
    return response?.scope === skillsCatalogContextKey() ? response.state : null;
  };
  let loadTicket = 0;
  async function load(forceRefresh: boolean) {
    const scope = skillsCatalogContextKey();
    const ticket = ++loadTicket;
    const publish = (state: CatalogState) => {
      if (ticket === loadTicket && scope === skillsCatalogContextKey()) result.set({ scope, state });
    };
    publish({ kind: "loading" });
    try {
      const response = await invokeCommand<InstructionCatalog>(command, { ...workspaceFields(activeWorkspace()), forceRefresh });
      publish({ kind: "ready", catalog: readCatalog(response) });
    } catch (error) {
      publish({ kind: isCommandMissing(command, error) ? "unsupported" : "error" });
    }
  }
  let lastRefresh = props.refreshVersion;
  effect(() => {
    skillsCatalogContextKey();
    const refresh = props.refreshVersion;
    const force = refresh !== lastRefresh;
    lastRefresh = refresh;
    untracked(() => void load(force));
  });
  effect(() => {
    skillsCatalogContextKey();
    void props.ecosystemId;
    void props.visible;
    detail.set(null);
  });
  cleanup(() => { loadTicket += 1; });

  const belongsToApp = (id: string) => id === "shared" || id === props.ecosystemId;
  const sourceLabel = (source: InstructionSource) => source.ecosystemId === "shared"
    ? tr("settings.externalImports.instructions.shared") : props.appName;
  const catalog = () => { const value = state(); return value?.kind === "ready" ? value.catalog : null; };
  const rows = computed(() => catalog()?.entries.filter(entry => belongsToApp(entry.ecosystemId)) ?? []);
  const visibleRows = computed(() => rows().filter(row => matchesExternalResource(props.query, row.name, row.path,
    sourceLabel(row), scopeLabel(row), applicationLabel(row))));
  const partial = () => catalog()?.failedEcosystems.some(belongsToApp) ?? false;
  effect(() => {
    const id = props.ecosystemId;
    const current = state();
    const summary: ExternalResourceStatus = current?.kind === "ready"
      ? partial() && rows().length === 0 ? { state: "failed" } : { state: "ready", count: rows().length }
      : { state: current?.kind === "error" ? "failed" : current?.kind ?? "loading" };
    untracked(() => props.onSummaryChange(id, summary));
  });
  const empty = () => {
    if (state()?.kind === "unsupported") return tr("settings.externalImports.instructions.unsupported");
    if (state()?.kind === "error" || partial()) return tr("settings.externalImports.instructions.loadFailed");
    if (state()?.kind !== "ready") return tr("common.loading");
    return tr("settings.externalImports.instructions.empty");
  };
  return <If when={props.visible}>{() => props.renderCatalog(
    <ConfigSection title="" inline
      extra={<If when={state()?.kind === "error" || partial()}>
        <Button label={tr("common.retry")} size="sm" variant="ghost" accessibilityLabel="external-instructions-retry"
          onPress={() => void load(true)} />
      </If>}>
      <If when={partial() && rows().length > 0}><InlineBanner tone="warning" message={tr("settings.externalImports.instructions.loadFailed")} /></If>
      <If when={visibleRows().length > 0} else={<ConfigRow label={rows().length > 0 ? tr("common.noMatchingOptions") : empty()} divider={false} />}>
        <ExternalResourceTable>
          <Each of={visibleRows()} key={sourceId}>
            {(source, index) => <ExternalResourceTableRow title={source().name} source={sourceLabel(source())} location={source().path}
              sourceMeta={[scopeLabel(source()), applicationLabel(source())].join(" · ")}
              status={<Badge label={tr("settings.externalImports.runtimeInventory.discovered")} />}
              actions={<Button label={tr("settings.externalImports.catalog.view")} variant="ghost" size="sm"
                accessibilityLabel={`external-instruction-details-${index()}`} onPress={() => detail.set(source())} />} />}
          </Each>
        </ExternalResourceTable>
      </If>
      <If when={detail()}>{source => <ExternalResourceDetails title={source().name} source={sourceLabel(source())}
        location={source().path} accessibilityLabel="external-instruction-details" onClose={() => detail.set(null)} metadata={
        <ConfigSection title="" flush>
          <ConfigRow label={tr("settings.externalImports.instructions.scope")} description={scopeLabel(source())} />
          <ConfigRow label={tr("settings.externalImports.instructions.application")} description={applicationLabel(source())}
            divider={source().pathPatterns.length > 0} />
          <If when={source().pathPatterns.length > 0}>
            <View style={{ padding: space.md, gap: space.xs }}>
              <Text style={textStyle("label")}>{tr("settings.externalImports.instructions.patterns")}</Text>
              <Each of={source().pathPatterns}>{pattern => <Text style={{ ...textStyle("mono"), userSelect: "text" }}>{pattern()}</Text>}</Each>
            </View>
          </If>
        </ConfigSection>} />}</If>
    </ConfigSection>
  )}</If>;
}
