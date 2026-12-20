// Read the cumulative report on demand. The runtime owns all accounting and per-model totals.
import { cleanup, effect, List, signal, Text, View } from "nsh";
import { invokeCommand, type InvokeCommandOptions } from "../bridge";
import { formatCount, formatPercent } from "../format";
import { isCommandUnavailable } from "../hostCommands";
import { localizeHostError, tr } from "../i18n";
import { layout, lineBoxHeight, space, textStyle } from "../theme";
import { ModalDialog } from "./overlays";
import { ConfigRow, ConfigSection, InlineBanner } from "./primitives";
import { desktopWheelLineHeight } from "./motion";

const USAGE_COMMAND = "get_session_usage_report";

type UsageRequest = {
  session_id: string;
  workspace_id?: string;
  workspace_path: string;
  remote_connection_id?: string;
  remote_ssh_host?: string;
};

type TokenCounts = { inputTokens?: number | null; outputTokens?: number | null; totalTokens?: number | null };
type TokenBreakdown = TokenCounts & {
  source?: string;
  cachedTokens?: number | null;
  cacheCoverage?: string;
  cacheHitRate?: number | null;
};
type ModelUsage = TokenCounts & { modelId: string; callCount: number };

type UsageReport = {
  tokens?: TokenBreakdown;
  models?: ModelUsage[];
  sessionId?: string;
  // Earlier summary payloads accepted by the composer.
  summary?: Record<string, unknown>;
  totals?: Record<string, unknown>;
};

function legacyCount(raw: unknown): number | undefined {
  const count = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

function readTokens(report: UsageReport): TokenBreakdown | null {
  if ("tokens" in report) {
    const tokens = report.tokens;
    if (!tokens || typeof tokens !== "object") return null;
    if (tokens.source === "unavailable") return { source: "unavailable" };
    if (["totalTokens", "inputTokens", "outputTokens"].some(key => key in tokens)) return tokens;
    return null;
  }
  const record = report.summary ?? report.totals ?? (report as Record<string, unknown>);
  const inputTokens = legacyCount(record.total_input_tokens ?? record.totalInputTokens ?? record.input_tokens ?? record.inputTokens);
  const outputTokens = legacyCount(record.total_output_tokens ?? record.totalOutputTokens ?? record.output_tokens ?? record.outputTokens);
  const totalTokens = legacyCount(record.total_tokens ?? record.totalTokens)
    ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  return totalTokens !== undefined || inputTokens !== undefined || outputTokens !== undefined
    ? { inputTokens, outputTokens, totalTokens } : null;
}

const dialog = signal<{
  current: () => boolean;
  tokens?: TokenBreakdown;
  models?: ModelUsage[];
  error?: string;
} | null>(null);

export async function openSessionUsage(
  request: UsageRequest,
  route: InvokeCommandOptions | undefined,
  current: () => boolean,
): Promise<void> {
  const pending = { current };
  dialog.set(pending);
  try {
    const report = await invokeCommand<UsageReport>(USAGE_COMMAND, request, route);
    if (dialog() !== pending || !current()) return;
    const tokens = report && typeof report === "object" && (!report.sessionId || report.sessionId === request.session_id)
      ? readTokens(report) : null;
    if (!tokens) {
      dialog.set({ current, error: tr("sessions.usageInvalid") });
      return;
    }
    dialog.set({ current, tokens, models: Array.isArray(report.models) ? report.models : [] });
  } catch (error) {
    if (dialog() !== pending || !current()) return;
    const message = isCommandUnavailable(error, USAGE_COMMAND)
      ? tr("sessions.usageUnavailable") : localizeHostError(error) || tr("sessions.usageInvalid");
    dialog.set({ current, error: message });
  }
}

function countLabel(value?: number | null): string {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? formatCount(value) : tr("common.unavailable");
}

function tokenSummary(tokens: TokenCounts): string {
  return tr("sessions.usageSummary", {
    total: countLabel(tokens.totalTokens), input: countLabel(tokens.inputTokens), output: countLabel(tokens.outputTokens),
  });
}

export function SessionUsageDialog() {
  const modelRowHeight = () => Math.max(layout.touchTarget,
    lineBoxHeight(textStyle("label").lineHeight!) + lineBoxHeight(textStyle("caption").lineHeight!));
  const close = () => dialog.set(null);
  cleanup(close);
  effect(() => {
    const opened = dialog();
    if (opened && !opened.current()) close();
  });

  return <ModalDialog open={dialog() !== null} title={tr("sessions.usageTitle")} size="md"
    accessibilityLabel="session-usage-dialog" onClose={close}>
    <If when={dialog()?.error}>{error => <InlineBanner tone="danger" message={error()} />}</If>
    <If when={dialog() && !dialog()?.error && !dialog()?.tokens}>
      <Text style={textStyle("body")}>{tr("common.loading")}</Text>
    </If>
    <If when={dialog()?.tokens}>{tokens => (
      <View style={{ gap: space.md }}>
        <Text style={{ ...textStyle("body", { tabular: true }), userSelect: "text" }}>
          {tokens().inputTokens == null && tokens().outputTokens == null && tokens().totalTokens == null
            ? tr("sessions.usageNoRecords") : tokenSummary(tokens())}
        </Text>
        <If when={tokens().cacheCoverage !== undefined || tokens().cachedTokens != null}>
          <ConfigSection title="" flush>
            <ConfigRow label={tr(tokens().cacheCoverage === "partial" ? "sessions.usagePartialCache" : "settings.usage.cachedTokens")}>
              <Text style={textStyle("body", { tabular: true })}>{countLabel(tokens().cachedTokens)}</Text>
            </ConfigRow>
            <ConfigRow label={tr("settings.usage.cacheHitRateLabel")} divider={false}>
              <Text style={textStyle("body", { tabular: true })}>
                {tokens().cacheHitRate == null ? tr("common.unavailable") : formatPercent(tokens().cacheHitRate ?? null, 1)}
              </Text>
            </ConfigRow>
          </ConfigSection>
        </If>
        <If when={Boolean(dialog()?.models?.length)}>
          <ConfigSection title={tr("settings.usage.byModel")} flush>
            <List<ModelUsage> wheelLineHeight={desktopWheelLineHeight()} each={dialog()?.models ?? []} keyExtractor={row => row.modelId} estimatedItemSize={modelRowHeight()}
              style={{ height: Math.min(dialog()?.models?.length ?? 0, 5) * modelRowHeight() }}>
              {model => <View style={{ minHeight: modelRowHeight(), justifyContent: "center", paddingHorizontal: space.md }}>
                <Text style={{ ...textStyle("label"), numberOfLines: 1, textOverflow: "ellipsis" }}>{model().modelId}</Text>
                <Text style={textStyle("caption", { tabular: true })}>{tr("settings.usage.summaryRequestsTokens", {
                  requests: countLabel(model().callCount), tokens: countLabel(model().totalTokens),
                })}</Text>
              </View>}
            </List>
          </ConfigSection>
        </If>
      </View>
    )}</If>
  </ModalDialog>;
}
