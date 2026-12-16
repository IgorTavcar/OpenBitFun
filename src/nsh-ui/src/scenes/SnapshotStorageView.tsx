import { Canvas, signal, Text, View } from "nsh";
import type { SnapshotStorageOverview } from "../api";
import { formatBytes, formatCount, formatDate, formatPercent } from "../format";
import { tr } from "../i18n";
import { palette, radii, space, textSize, textStyle, uiFontWeight } from "../theme";
import { Icon } from "../ui/icons";
import { ConfigFormCompactContext, focusRingStyle, InlineBanner } from "../ui/primitives";

// The dial measures the current cleanup estimate against all snapshots on the
// device. It does not represent free disk space or the size of the selected project.
function CleanupDial(props: { fraction: number; scanning: boolean }) {
  const diameter = () => textSize(space.x6l + space.lg);
  return <View style={{ width: diameter(), height: diameter(), flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
    <Canvas accessibilityElementsHidden style={{ position: "absolute", top: 0, left: 0, width: diameter(), height: diameter() }}
      draw={(ctx, size) => {
        const center = size.width / 2;
        const radius = center - space.hair;
        const ticks = 48;
        const active = Math.round(ticks * props.fraction);
        const { accent, border } = palette();
        ctx.lineWidth = space.hair;
        ctx.lineCap = "round";
        for (let i = 0; i < ticks; i++) {
          const angle = (i / ticks - 0.25) * 2 * Math.PI;
          const x = Math.cos(angle);
          const y = Math.sin(angle);
          ctx.strokeStyle = i < active ? accent : border;
          ctx.beginPath();
          ctx.moveTo(center + x * (radius - space.sm), center + y * (radius - space.sm));
          ctx.lineTo(center + x * radius, center + y * radius);
          ctx.stroke();
        }
      }} />
    <Text style={textStyle("label", { tabular: true, color: props.fraction ? palette().accent : palette().textMuted })}>
      {props.scanning ? "—" : formatPercent(props.fraction)}
    </Text>
    <Text style={textStyle("micro")}>{tr("storage.share")}</Text>
  </View>;
}

export function SnapshotMetrics(props: { total: number; estimate: number; scanning: boolean }) {
  const compact = ConfigFormCompactContext();
  return <View style={{ flexDirection: "row", alignItems: "center", gap: compact() ? space.md : space.xl }}>
    <If when={!compact()}>
      <CleanupDial scanning={props.scanning} fraction={props.total && !props.scanning ? Math.min(1, props.estimate / props.total) : 0} />
    </If>
    <View style={{ flex: 1, gap: space.xs }}>
      <Text style={textStyle("label", { color: palette().textSecondary })}>{tr("storage.total")}</Text>
      <Text testID="snapshot-total" style={textStyle(compact() ? "pageTitle" : "display", { tabular: true })}>
        {formatBytes(props.total)}
      </Text>
    </View>
    <View style={{ height: space.x4l, width: 1, backgroundColor: palette().borderSubtle }} />
    <View style={{ flex: 1, gap: space.xs }}>
      <Text style={textStyle("label", { color: palette().textSecondary })}>{tr("storage.estimate")}</Text>
      <Text testID="snapshot-estimate" style={textStyle(compact() ? "pageTitle" : "display", {
        tabular: true, color: props.estimate && !props.scanning ? palette().accent : palette().textMuted,
      })}>{props.scanning ? "—" : formatBytes(props.estimate)}</Text>
    </View>
  </View>;
}

type WorkspaceUsage = SnapshotStorageOverview["workspaces"][number];

const ellipsis = { numberOfLines: 1, textOverflow: "ellipsis" } as const;
const numericWidth = () => textSize(space.x6l + space.xl);
const rowStyle = () => ({
  flexDirection: "row" as const, alignItems: "center" as const, gap: space.md, paddingHorizontal: space.lg,
});
const columnStyle = () => ({ ...textStyle("caption"), textAlign: "right" as const, width: numericWidth() });

export function SnapshotColumns() {
  return <View style={{ ...rowStyle(), paddingVertical: space.md }}>
    <Text style={{ ...textStyle("caption"), flex: 1 }}>{tr("settings.section.workspace")}</Text>
    <Text style={columnStyle()}>{tr("storage.sharedColumn")}</Text>
    <Text style={columnStyle()}>{tr("storage.used")}</Text>
    <Text style={columnStyle()}>{tr("storage.estimate")}</Text>
    <View style={{ width: space.lg }} />
  </View>;
}

function SnapshotUsage(props: { bytes: number; total: number }) {
  return (
    <View style={{ width: numericWidth(), alignItems: "flex-end", gap: space.xs }}>
      <Text style={textStyle("label", { tabular: true })}>{formatBytes(props.bytes)}</Text>
      <View style={{ width: space.x6l, height: space.xs, borderRadius: radii.pill,
        overflow: "hidden", backgroundColor: palette().borderSubtle }}>
        <View style={{ width: `${props.total ? Math.min(100, props.bytes / props.total * 100) : 0}%`,
          height: "100%", borderRadius: radii.pill, backgroundColor: palette().textSecondary }} />
      </View>
    </View>
  );
}

export function UnidentifiedSnapshots(props: { bytes: number; total: number }) {
  const compact = ConfigFormCompactContext();
  return <View style={{ ...rowStyle(), paddingVertical: space.md, borderTopWidth: 1, borderColor: palette().borderSubtle }}>
    <If when={!compact()}>
      <Icon name="help-circle" size={space.lg} color={palette().textMuted} />
    </If>
    <View style={{ flex: 1, gap: space.hair }}>
      <Text style={{ ...textStyle("label"), fontWeight: uiFontWeight("600") }}>{tr("storage.unidentified")}</Text>
      <Text style={textStyle("caption")}>{tr("storage.unidentifiedHint")}</Text>
    </View>
    <SnapshotUsage bytes={props.bytes} total={props.total} />
    <If when={!compact()}><Text style={columnStyle()}>—</Text></If>
    <View style={{ width: space.lg }} />
  </View>;
}

export function SnapshotWorkspaceRow(props: {
  row: WorkspaceUsage;
  total: number;
  included: boolean;
  scanning: boolean;
}) {
  const compact = ConfigFormCompactContext();
  const open = signal(false);
  const row = () => props.row;
  const candidates = () => !props.scanning && props.included && row().candidates.length > 0;
  const shared = () => row().warning ? "—" : formatBytes(row().sharedBytes);
  return <View style={{ borderTopWidth: 1, borderColor: palette().borderSubtle }}>
    <View role="button" accessibilityLabel={"snapshot-candidates-" + row().workspaceId}
      accessibilityState={{ expanded: open() }} onPress={() => open.set(!open())}
      style={{ ...rowStyle(), paddingVertical: space.md, cursor: "pointer",
        backgroundColor: open() ? palette().panelHover : undefined }}
      hoverStyle={{ backgroundColor: palette().panelHover }} focusVisibleStyle={focusRingStyle()}>
      <If when={!compact()}>
        <Icon name={open() ? "folder-open" : "folder"} size={space.lg} color={palette().textMuted} />
      </If>
      <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
        <Text style={{ ...textStyle("label"), fontWeight: uiFontWeight("600"), ...(!open() && ellipsis) }}>{row().name}</Text>
        <Text style={{ ...textStyle("caption"), ...(!open() && ellipsis) }}>{row().location}</Text>
        <If when={compact() && candidates()}>
          <Text style={textStyle("caption", { color: palette().accent })}>
            {tr("storage.compactPreview", { size: formatBytes(row().estimatedBytes), sessions: formatCount(row().candidates.length) })}
          </Text>
        </If>
      </View>
      <If when={!compact()}><Text style={{ ...columnStyle(), fontVariant: ["tabular-nums"] }}>{shared()}</Text></If>
      <SnapshotUsage bytes={row().bytes} total={props.total} />
      <If when={!compact()}>
        <View style={{ width: numericWidth(), alignItems: "flex-end", gap: space.hair }}>
          <Text style={textStyle("label", { tabular: true, color: candidates() ? palette().accent : palette().textMuted })}>
            {candidates() ? formatBytes(row().estimatedBytes) : "—"}
          </Text>
          <If when={candidates()}>
            <Text style={textStyle("caption")}>{tr("storage.sessionCount", { sessions: formatCount(row().candidates.length) })}</Text>
          </If>
        </View>
      </If>
      <Icon name={open() ? "chevron-up" : "chevron-down"} size={space.lg} color={palette().textMuted} />
    </View>
    <If when={!props.scanning && props.included && (row().warning || row().unverifiedReferences)}>
      <InlineBanner tone="warning" message={row().name + " · " + (row().warning ?? tr("storage.unverified"))} />
    </If>
    <If when={open() && !props.scanning}>
      <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm }}>
        <If when={compact()}>
          <Text style={textStyle("caption")}>{tr("storage.sharedColumn")} · {shared()}</Text>
        </If>
        <If when={!props.included || (!candidates() && !row().warning)}>
          <Text style={textStyle("caption")}>{tr(props.included ? "storage.noCandidates" : "storage.outOfScope")}</Text>
        </If>
        <If when={candidates()}>
          <Each of={row().candidates} key={item => item.sessionId}>{item =>
            <View style={{ flexDirection: compact() ? "column" : "row", gap: space.xs, paddingLeft: compact() ? 0 : space.lg + space.md }}>
              <Text style={{ ...textStyle("label"), flexGrow: 1, flexShrink: 1 }}>{item().name || item().sessionId}</Text>
              <Text style={textStyle("caption")}>
                {item().removed ? tr("storage.removedSession") : formatDate(item().activeAt)}
              </Text>
            </View>
          }</Each>
        </If>
      </View>
    </If>
  </View>;
}
