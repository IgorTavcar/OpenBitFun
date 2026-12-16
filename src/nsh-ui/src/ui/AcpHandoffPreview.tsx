import { Scroll, Text, View, signal, type Signal } from "nsh";
import type { AcpHandoffDraft } from "../acpHandoff";
import { previewAcpHandoff } from "../acpSessionStore";
import { agentLabel } from "../agentModeStore";
import { formatCount } from "../format";
import { tr } from "../i18n";
import { palette, radii, space, textStyle } from "../theme";
import { ChoiceCheckbox } from "./ChoiceIndicator";
import { Button, IconButton } from "./primitives";
import { desktopWheelLineHeight } from "./motion";

/** Review the host's exact excerpts without adding them to the editable message. */
export function AcpHandoffPreview(props: {
  draft: Signal<AcpHandoffDraft | undefined>;
  message: () => string;
  busy: () => boolean;
}) {
  const expanded = signal(false);
  const command = () => props.message().trimStart().startsWith("/");
  const select = (ids: string[]) => props.draft.update(draft => draft && { ...draft, selected: ids });
  const toggle = (draft: AcpHandoffDraft, id: string, checked: boolean) => {
    const selected = new Set(draft.selected);
    if (checked) selected.add(id);
    else selected.delete(id);
    select(draft.excerpts.map(item => item.turnId).filter(turnId => selected.has(turnId)));
  };
  const summary = (draft: AcpHandoffDraft) => {
    if (draft.status === "loading") return tr("sessions.handoffLoading");
    if (command()) return tr("sessions.handoffCommand");
    if (!draft.selected.length) return tr("sessions.handoffNone");
    if (draft.selected.length === 1) return tr("sessions.handoffOne");
    return tr("sessions.handoffIncluded", { count: formatCount(draft.selected.length) });
  };
  const reviewable = (draft: AcpHandoffDraft) =>
    draft.status === "ready" && draft.excerpts.length > 0 && !command();
  return <If when={props.draft()}>{draft =>
    <View testID="acp-handoff-preview" style={{
      gap: space.xs, paddingVertical: space.xs, paddingHorizontal: space.sm,
      backgroundColor: palette().surfaceSubtle, borderRadius: radii.md, minWidth: 0,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 }}>
        <Text style={{ ...textStyle("label"), flex: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
          {tr("sessions.handoffRoute", { from: draft().fromLabel, to: draft().toLabel })}
        </Text>
        <If when={draft().status === "failed"} else={
          <Button size="xs" variant="quiet" testID="acp-handoff-context"
            label={summary(draft())} expanded={expanded()}
            disabled={!reviewable(draft()) || props.busy()}
            trailingIcon={reviewable(draft()) ? expanded() ? "chevron-up" : "chevron-down" : undefined}
            onPress={() => expanded.update(value => !value)} />
        }>
          <Button size="xs" variant="quiet" label={tr("common.retry")} disabled={props.busy()}
            onPress={() => void previewAcpHandoff(draft())} />
        </If>
        <IconButton icon="undo" variant="quiet" size="sm" testID="acp-handoff-undo"
          accessibilityLabel={tr("sessions.handoffUndo")} tooltip={tr("sessions.handoffUndo")}
          disabled={props.busy()} onPress={() => props.draft.set(undefined)} />
      </View>
      <If when={draft().status === "failed"}>
        <Text style={textStyle("caption")}>{draft().error || tr("sessions.handoffFailed")}</Text>
      </If>
      <If when={expanded() && reviewable(draft())}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <ChoiceCheckbox testID="acp-handoff-all" accessibilityLabel={tr("sessions.handoffAll")}
            disabled={props.busy()} checked={draft().selected.length === draft().excerpts.length}
            indeterminate={draft().selected.length > 0 && draft().selected.length < draft().excerpts.length}
            onChange={checked => select(checked ? draft().excerpts.map(item => item.turnId) : [])}>
            <Text style={textStyle("label")}>{tr("sessions.handoffAll")}</Text>
          </ChoiceCheckbox>
          <Text style={{ ...textStyle("caption"), flex: 1, minWidth: 0 }}>
            {tr("sessions.handoffScope", { name: draft().toLabel })}
          </Text>
        </View>
        <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel scrollbar style={{ maxHeight: 180, minHeight: 0 }}>
          <Each of={draft().excerpts} key={item => item.turnId}>{item =>
            <ChoiceCheckbox testID={"acp-handoff-turn-" + item().turnId} accessibilityLabel={item().question}
              style={{ paddingVertical: space.xs, alignItems: "flex-start" }}
              checked={draft().selected.includes(item().turnId)} disabled={props.busy()}
              onChange={checked => toggle(draft(), item().turnId, checked)}>
              <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
                <Text style={textStyle("label")}>{item().question}</Text>
                <Text style={textStyle("caption", { color: palette().accent })}>
                  {agentLabel("acp:" + item().clientId)}
                </Text>
                <Text style={textStyle("smallBody", { color: palette().textSecondary })}>{item().answer}</Text>
              </View>
            </ChoiceCheckbox>
          }</Each>
        </Scroll>
      </If>
    </View>
  }</If>;
}
