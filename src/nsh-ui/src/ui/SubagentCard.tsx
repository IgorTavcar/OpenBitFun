// Minimal matte Subagent cards & responsive 3-column grid with articulated
// IP character motion and crisp specular glint on active Running status.

import {
  computed,
  effect,
  keymap,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type Bounds,
  type ViewRef,
  type ViewStyle,
} from "nsh";
import { HoverCard } from "nsh/base";
import {
  CharacterArt,
  SubagentCharacterCanvas,
  type SubagentCharacterState,
} from "../../../../design-system/packages/nsh-ui/src/brandArtwork";
import { acpClientLabelOnDevice } from "../agentModeStore";
import { contentWidth } from "../contentWidthStore";
import { formatDuration, type ToolCallView } from "../format";
import { tr } from "../i18n";
import { isAcpAgentType } from "../shared/acpIdentity";
import {
  activeSessionDevice,
  activeSessionId,
  activeWorkspaceId,
  deviceIdOfKey,
  secondarySessionDevice,
  secondarySessionId,
  secondaryWorkspaceId,
  sessionIdOfKey,
  splitPaneOpen,
} from "../state";
import {
  resolveSubagentAvatarId,
  resolveAcpSubagent,
  resolveSubagentName,
  resolveSubagentPhaseOffset,
  subagentArguments,
} from "../subagentIdentity";
import {
  childSubagentRuntimeState,
  ensureSessionLineageLoaded,
  lineageEntryForSubagent,
  linkedSubagentForTool,
} from "../subagentLinkStore";
import { openToolSubagent } from "../subagentNavigation";
import {
  compactLayout,
  fontMono,
  palette,
  radii,
  space,
  selectedRowFontWeight,
  textLineHeight,
  textSize,
  textStyle,
  tintedInk,
  uiFontWeight,
} from "../theme";
import { detailedToolCall, loadToolDetail } from "../toolDetailStore";
import { normalizeToolName } from "../toolPresentation";
import { stateBorderColor, stateColor } from "./fleet";
import { Icon } from "./icons";
import { ProductBrandIcon } from "./ProductBrandIcon";
import {
  GlintFlowText,
  MOTION_DURATION,
  MOTION_LINEAR,
  isHeadlessMotionSync,
  liveBlockEnterMotion,
  motionReduced,
  paintTransition,
  desktopWheelLineHeight,
} from "./motion";
import { copyTextToClipboard } from "./overlays";
import { Button, IconButton, focusRingStyle } from "./primitives";
import { SmallCopyButton, SubagentSteps, persistedToolState } from "./toolCards";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstString(record: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!record) return "";
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function extractResultPreview(call: ToolCallView): string {
  if (call.error?.trim()) return call.error.trim();
  const result = call.result;
  if (typeof result === "string" && result.trim()) return result.trim();
  const rec = asRecord(result);
  if (rec) {
    // Skip boilerplate async spawn receipt when no substantive summary exists yet.
    if (rec.status === "started" && !firstString(rec, ["summary", "output", "text", "content", "result"])) {
      return "";
    }
    const direct = firstString(rec, ["summary", "output", "text", "content", "result", "message"]);
    if (direct) return direct;
  }
  if (call.resultForAssistant?.trim()) {
    const text = call.resultForAssistant.trim();
    if (!text.startsWith("Agent started successfully in the background.")) return text;
  }
  return "";
}

interface ResolvedSubagentCardModel {
  linkedSessionId: string;
  followupAgentId: string;
  identitySeed: string;
  avatarId: ReturnType<typeof resolveSubagentAvatarId>;
  acp: ReturnType<typeof resolveAcpSubagent>;
  name: string;
  role: string;
  model: string;
  prompt: string;
  hoverPrompt: string;
  state: SubagentCharacterState;
  durationMs: number | undefined;
  hasInlineDetails: boolean;
}

function resolveSubagentCardModel(
  call: ToolCallView,
  parentSessionKey: string | null,
  deviceId: string,
  live: boolean,
  turnId?: string,
): ResolvedSubagentCardModel {
  const { input, agentId, normalized, isFollowup } = subagentArguments(call);
  const result = asRecord(call.result);
  const toolCallId = call.id?.trim() || "";
  const isBackgroundCall = normalized === "agentspawn" || normalized === "agentfork" || isFollowup;
  const followupAgentId = isFollowup ? agentId : "";

  const inputType = firstString(input, ["agent_type", "agentType", "subagent_type", "subagentType"]);
  const directSessionId =
    call.subagentSessionId?.trim() ||
    firstString(result, ["session_id", "sessionId", "subagent_session_id", "subagentSessionId"]) ||
    firstString(input, ["session_id", "sessionId"]);
  // ACP providers assign their own tool id. The coordinator's MCP link is
  // scoped to the parent turn, so a reused worker alias cannot match another turn.
  const externalId = normalized === "agentspawn" && turnId && agentId && isAcpAgentType(inputType)
    ? `external-${turnId}-${agentId}`
    : undefined;
  const liveLink = linkedSubagentForTool(parentSessionKey, toolCallId)
    ?? (!directSessionId ? linkedSubagentForTool(parentSessionKey, externalId) : null);
  const lineage = lineageEntryForSubagent(
    parentSessionKey,
    toolCallId,
    liveLink?.childSessionId || directSessionId,
    followupAgentId,
  ) ?? (!directSessionId && externalId ? lineageEntryForSubagent(parentSessionKey, externalId) : null);
  const linkedSessionId = liveLink?.childSessionId || lineage?.sessionId || directSessionId || "";

  // The launch call id is already present on the egg and survives history reload.
  // Child links, streaming aliases and display labels may arrive much later.
  // A follow-up awaiting its target (or an older page) must not invent a new character.
  const identitySeed = isFollowup
    ? call.subagentLaunchId ?? ""
    : toolCallId || directSessionId || agentId || call.name;
  const avatarId = resolveSubagentAvatarId(identitySeed);
  const acp = resolveAcpSubagent(inputType, liveLink?.agentType, lineage?.subagentType, lineage?.agentType);
  const name = acp
    ? acp.name || acpClientLabelOnDevice(acp.clientId, deviceId)
    : resolveSubagentName(identitySeed);
  const inputPrompt = typeof input.prompt === "string" ? input.prompt : "";
  const description = firstString(input, ["description"]);
  const prompt = inputPrompt.trim() || description;
  const role = acp
    ? (description || prompt || "ACP").split("\n", 1)[0].trim()
    : liveLink?.focusedReviewDisplayLabel?.trim() ||
      lineage?.subagentType?.trim() ||
      lineage?.agentType?.trim() ||
      liveLink?.agentType?.trim() ||
      inputType ||
      (normalized === "agentfork" ? "Fork" : "") ||
      description ||
      (isFollowup ? prompt : "") ||
      call.detail?.trim() ||
      tr("subagent.unknownAgent");

  const model =
    call.subagentModelDisplayName?.trim() ||
    call.subagentModelId?.trim() ||
    liveLink?.modelId?.trim() ||
    firstString(input, ["model_id", "modelId", "model"]) ||
    "";

  const rawStatus = (call.status ?? "").trim().toLowerCase();
  const toolState = persistedToolState(call);
  const childRuntime = childSubagentRuntimeState(linkedSessionId, deviceId);

  let state: SubagentCharacterState;
  if (
    call.streamingParams ||
    rawStatus === "preparing" ||
    rawStatus === "streaming" ||
    rawStatus === "receiving" ||
    rawStatus === "queued"
  ) {
    state = "incubating";
  } else if (toolState === "confirmation") {
    state = "waiting";
  } else if (toolState === "failed") {
    state = "failed";
  } else if (toolState === "cancelled") {
    state = "cancelled";
  } else if (childRuntime.status) {
    state = childRuntime.status;
  } else if (lineage?.needsUserAttention) {
    state = "waiting";
  } else if (lineage?.unreadCompletion === "error" || lineage?.unreadCompletion === "interrupted") {
    state = "failed";
  } else if (lineage?.activeTurnId) {
    state = "running";
  } else if (lineage?.status === "completed") {
    state = "completed";
  } else if (isBackgroundCall && toolState === "completed" && result?.status === "started") {
    state = live ? "running" : "completed";
  } else if (toolState === "running") {
    state = "running";
  } else {
    state = "completed";
  }

  const durationMs =
    typeof childRuntime.durationMs === "number"
      ? childRuntime.durationMs
      : !isBackgroundCall && typeof call.durationMs === "number"
        ? call.durationMs
        : undefined;

  const hasInlineDetails = Boolean(
    prompt ||
      (call.subagentItems?.length ?? 0) > 0 ||
      call.error ||
      call.detailOmitted ||
      extractResultPreview(call),
  );

  return {
    linkedSessionId,
    followupAgentId,
    identitySeed,
    avatarId,
    acp,
    name,
    role,
    model,
    prompt,
    hoverPrompt: isBackgroundCall && inputPrompt.trim() ? inputPrompt : "",
    state,
    durationMs,
    hasInlineDetails,
  };
}

function statusLabelOf(state: SubagentCharacterState, durationMs: number | undefined): string {
  switch (state) {
    case "incubating":
      return tr("subagent.status.incubating");
    case "running":
      return tr("subagent.status.running");
    case "waiting":
      return tr("subagent.status.waiting");
    case "failed":
      return tr("subagent.status.failed");
    case "cancelled":
      return tr("subagent.status.cancelled");
    case "completed": {
      const formatted = typeof durationMs === "number" && durationMs > 0 ? formatDuration(durationMs) : "";
      return formatted || tr("subagent.status.completed");
    }
  }
}

function SelectablePrompt(props: { text: string }) {
  let body: ViewRef | undefined;
  const selection = signal("");
  const focused = signal(false);
  effect(() => {
    const text = selection();
    if (text && focused()) {
      return keymap.bind("mod+c", () => void copyTextToClipboard(text));
    }
  });
  return (
    <View selectable focusable ref={node => { body = node; }}
      onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
      onSelectionChange={({ text, dragging }) => {
        if (dragging) return;
        selection.set(text);
        // Keep keyboard focus on the selection when the user copies an excerpt.
        if (text) body?.focus();
      }}>
      <Text style={{ ...textStyle("label", { color: palette().text }), userSelect: "text" }}>
        {props.text}
      </Text>
    </View>
  );
}

function AcpSubagentIcon(props: { productId?: string; detail?: boolean }) {
  const size = props.detail ? 22 : 34;
  const prefix = props.detail ? "subagent-detail" : "subagent";
  return (
    <If when={props.productId} else={
      <View testID={`${prefix}-acp-terminal`} style={{
        width: size, height: size, borderRadius: props.detail ? radii.sm : radii.md,
        backgroundColor: palette().surfaceSubtle, alignItems: "center", justifyContent: "center",
      }}>
        <Icon name="terminal" size={props.detail ? 15 : 22} color={palette().textSecondary} />
      </View>
    }>
      {id => <ProductBrandIcon productId={id()} size={props.detail ? 22 : 30} testID={`${prefix}-logo-${id()}`} />}
    </If>
  );
}

function SubagentCardItem(props: {
  call: () => ToolCallView;
  turnId?: string;
  index: number;
  cardId: string;
  parentSessionKey: string | null;
  deviceId: string;
  live: boolean;
  selected: () => boolean;
  onActivate: (model: ResolvedSubagentCardModel) => void;
}) {
  const hovered = signal(false);
  const pressed = signal(false);
  const nodSeq = signal(0);
  const promptOpen = signal(false);
  const cardWidth = signal(0);

  const model = computed(() =>
    resolveSubagentCardModel(props.call(), props.parentSessionKey, props.deviceId, props.live, props.turnId),
  );

  const initialSeed = untracked(() => model().identitySeed);
  const phaseOffset = resolveSubagentPhaseOffset(initialSeed, props.index);
  const enterMotion =
    props.live && !isHeadlessMotionSync()
      ? liveBlockEnterMotion({ travel: 6, duration: 240, delay: Math.min(props.index, 6) * 45 })
      : null;

  const isRunningGlint = computed(() => {
    const s = model().state;
    return s === "running" || s === "incubating";
  });

  const borderColor = computed(() => {
    const s = model().state;
    if (s === "waiting") return stateBorderColor("needs_you");
    if (s === "failed") return stateBorderColor("failed");
    if (hovered() || props.selected()) return palette().borderStrong;
    if (s === "running" || s === "incubating") return palette().border;
    return palette().borderSubtle;
  });

  const backgroundColor = computed(() =>
    hovered() || props.selected() ? palette().surfaceSubtle : palette().panelRaised,
  );

  const nameColor = computed(() => {
    if (model().state === "completed" && !hovered() && !props.selected()) {
      return palette().textSecondary;
    }
    return palette().text;
  });

  const interactive = computed(() => Boolean(
    model().linkedSessionId || model().followupAgentId || model().hasInlineDetails,
  ));
  const showOpenArrow = computed(() => hovered() && interactive());
  const statusText = computed(() =>
    model().state === "incubating" && normalizeToolName(props.call().name) === "agentsendinput"
      ? tr("common.sending")
      : statusLabelOf(model().state, model().durationMs),
  );
  const suppressCharMotion = () => isHeadlessMotionSync() || motionReduced();

  const cardStyle = (): ViewStyle => ({
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingVertical: space.md,
    paddingLeft: space.md,
    paddingRight: space.md,
    borderRadius: radii.md,
    borderCurve: "continuous",
    borderWidth: 1,
    borderColor: borderColor(),
    backgroundColor: backgroundColor(),
    overflow: "visible",
    cursor: interactive() ? "pointer" : "default",
    userSelect: "none",
    ...paintTransition(MOTION_DURATION.fast),
  });

  const statusTextStyle = () => ({
    fontSize: textSize(12),
    lineHeight: textLineHeight(12, 1.15),
    fontWeight: isRunningGlint() || model().state === "waiting" || model().state === "failed" ? selectedRowFontWeight() : "400",
    fontVariant: ["tabular-nums"] as ("tabular-nums")[],
    numberOfLines: 1,
  });

  const handlePress = () => {
    if (!interactive()) return;
    promptOpen.set(false);
    nodSeq.update(n => n + 1);
    props.onActivate(untracked(model));
  };

  const card = () => (
    <View
      role="button"
      testID={`subagent-card-${props.cardId}`}
      accessibilityLabel={`subagent-card-${props.call().id || props.index}`}
      onLayout={({ bounds }) => cardWidth.set(bounds.size.width)}
      onPress={handlePress}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => {
        hovered.set(false);
        pressed.set(false);
      }}
      onTouchStart={() => {
        if (interactive()) pressed.set(true);
      }}
      onTouchEnd={() => pressed.set(false)}
      onTouchCancel={() => pressed.set(false)}
      focusVisibleStyle={focusRingStyle()}
      style={[cardStyle(), enterMotion?.style]}
    >
      <View
        testID={model().acp || !model().identitySeed ? undefined : `subagent-avatar-${model().avatarId}`}
        style={{
          width: 40,
          height: 40,
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
          overflow: "visible",
        }}
      >
        <If when={model().acp} else={
          <If when={model().identitySeed} else={<Icon name="message-circle" size={22} testID="subagent-followup" />}>
            <SubagentCharacterCanvas
              id={() => model().avatarId}
              size={40}
              state={() => model().state}
              phaseOffset={phaseOffset}
              hovered={hovered}
              pressed={pressed}
              nodSeq={nodSeq}
              suppressMotion={suppressCharMotion}
              overflowPad={6}
            />
          </If>
        }>
          {acp => <AcpSubagentIcon productId={acp().productId} />}
        </If>
      </View>

      <View style={{ flex: 1, flexBasis: 0, minWidth: 0, gap: space.hair + 1 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            minWidth: 0,
            minHeight: 18,
          }}
        >
          <Text
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: textSize(13),
              lineHeight: textLineHeight(13, 1.3),
              fontWeight: uiFontWeight("600"),
              color: nameColor(),
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {model().name}
          </Text>

          <View
            style={{
              position: "relative",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "flex-end",
              flexShrink: 0,
              minHeight: 16,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.xs,
                opacity: showOpenArrow() ? 0 : 1,
                transitionProperty: motionReduced() ? "none" : "opacity",
                transitionDuration: motionReduced() ? 0 : MOTION_DURATION.fast,
                transitionTimingFunction: MOTION_LINEAR,
              }}
            >
              <If when={model().state === "waiting"}>
                <View
                  style={{
                    width: 5,
                    height: 5,
                    borderRadius: radii.pill,
                    backgroundColor: stateColor("needs_you"),
                    flexShrink: 0,
                  }}
                />
              </If>
              <If when={model().state === "completed"}>
                <Icon name="check" size={11} color={stateColor("done")} />
              </If>
              <If
                when={isRunningGlint()}
                else={
                  <Text
                    style={{
                      ...statusTextStyle(),
                      color:
                        model().state === "waiting"
                          ? stateColor("needs_you")
                          : model().state === "failed"
                            ? stateColor("failed")
                            : palette().textMuted,
                    }}
                  >
                    {statusText()}
                  </Text>
                }
              >
                <GlintFlowText
                  active={isRunningGlint}
                  text={statusText}
                  phaseOffset={phaseOffset}
                  style={statusTextStyle()}
                />
              </If>
            </View>

            <View
              style={{
                position: "absolute",
                right: 0,
                top: 0,
                bottom: 0,
                justifyContent: "center",
                alignItems: "center",
                pointerEvents: "none",
                opacity: showOpenArrow() ? 1 : 0,
                transitionProperty: motionReduced() ? "none" : "opacity",
                transitionDuration: motionReduced() ? 0 : MOTION_DURATION.fast,
                transitionTimingFunction: MOTION_LINEAR,
              }}
            >
              <Icon name="arrow-up-right" size={13} color={palette().textSecondary} />
            </View>
          </View>
        </View>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            minWidth: 0,
          }}
        >
          <Text
            style={{
              flexGrow: 2,
              flexBasis: 0,
              flexShrink: 1,
              minWidth: 0,
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.3),
              color: palette().textMuted,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {model().role}
          </Text>
          <If when={model().model}>
            {modelText => (
              <Text
                style={{
                  flexGrow: 1,
                  flexBasis: 0,
                  flexShrink: 1,
                  minWidth: 0,
                  fontSize: textSize(12),
                  lineHeight: textLineHeight(12, 1.3),
                  color: tintedInk(palette().textMuted, 0.85),
                  textAlign: "right",
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {modelText()}
              </Text>
            )}
          </If>
        </View>
      </View>
    </View>
  );

  return (
    <If when={!compactLayout() && Boolean(model().hoverPrompt)} else={card()}>
      <HoverCard style={{ flex: 1, minWidth: 0 }} trigger={card()} placement="bottom" align="start"
        open={promptOpen()} openDelay={420} offset={space.xs}
        onOpenChange={event => promptOpen.set(event.open)}
        popupStyle={{ width: cardWidth() }}>
        <View testID={`subagent-prompt-${props.cardId}`} style={{
          padding: space.md, gap: space.sm, borderWidth: 1, borderRadius: radii.md,
          borderColor: palette().border, backgroundColor: palette().popoverBg, boxShadow: palette().shadowTooltip,
        }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ ...textStyle("micro", { color: palette().textMuted }), fontWeight: uiFontWeight("600") }}>
              {tr("subagent.promptHeading")}
            </Text>
            <SmallCopyButton copyKey={`${props.cardId}-prompt`} text={model().hoverPrompt} />
          </View>
          <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel scrollbar style={{ maxHeight: 240, minHeight: 0 }}>
            <SelectablePrompt text={model().hoverPrompt} />
          </Scroll>
        </View>
      </HoverCard>
    </If>
  );
}

/** Quiet inline detail panel opened on click when a card has inline steps/prompt or no split session. */
function SubagentDetailDrawer(props: {
  call: () => ToolCallView;
  cardId: string;
  model: () => ResolvedSubagentCardModel;
  onOpenSession?: (sessionId: string) => void;
  onClose: () => void;
}) {
  effect(() => {
    const call = props.call();
    if (call.detailOmitted) untracked(() => void loadToolDetail(call));
  });

  const detailed = computed(() => detailedToolCall(props.call()));
  const resultText = computed(() => extractResultPreview(detailed()));
  const enter = isHeadlessMotionSync() ? null : liveBlockEnterMotion({ travel: 4, duration: 170 });

  return (
    <View
      testID={`subagent-inspector-${props.cardId}`}
      style={[
        {
          borderRadius: radii.md,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: palette().borderSubtle,
          backgroundColor: palette().surfaceSubtle,
          padding: space.md,
          gap: space.sm,
        },
        enter?.style,
      ]}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
          <If when={props.model().acp} else={
            <If when={props.model().identitySeed} else={<Icon name="message-circle" size={15} />}>
              <CharacterArt id={props.model().avatarId} size={22} />
            </If>
          }>
            {acp => <AcpSubagentIcon productId={acp().productId} detail />}
          </If>
          <Text
            style={{
              ...textStyle("label", { color: palette().text }),
              fontWeight: uiFontWeight("600"),
              flexShrink: 0,
            }}
          >
            {props.model().name}
          </Text>
          <Text
            style={{
              ...textStyle("caption", { color: palette().textMuted }),
              flex: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {[props.model().acp ? "ACP" : props.model().role, props.model().model].filter(Boolean).join(" · ")}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
          <If when={props.model().linkedSessionId && props.onOpenSession ? props.model().linkedSessionId : ""}>
            {sessionId => (
              <Button
                label={compactLayout() ? tr("chat.tool.openSession") : tr("subagent.openInSplit")}
                variant="secondary"
                size="xs"
                leadingIcon="arrow-up-right"
                accessibilityLabel={`open-subagent-${sessionId()}`}
                onPress={() => props.onOpenSession?.(sessionId())}
              />
            )}
          </If>
          <IconButton
            icon="xmark"
            size="xs"
            accessibilityLabel="subagent-inspector-close"
            tooltip={tr("subagent.closeDetails")}
            onPress={props.onClose}
          />
        </View>
      </View>

      <If when={props.model().prompt}>
        {prompt => (
          <View style={{ gap: space.hair }}>
            <Text style={textStyle("micro", { color: palette().textMuted })}>
              {tr("subagent.promptLabel")}
            </Text>
            <Text
              style={{
                color: palette().textSecondary,
                fontSize: textSize(13),
                lineHeight: textLineHeight(13, 1.5),
                numberOfLines: 6,
                textOverflow: "ellipsis",
                userSelect: "text",
              }}
            >
              {prompt()}
            </Text>
          </View>
        )}
      </If>

      <If when={(detailed().subagentItems?.length ?? 0) > 0}>
        <SubagentSteps call={detailed()} cardId={props.cardId} />
      </If>

      <If when={resultText()}>
        {text => (
          <View
            style={{
              borderRadius: radii.sm,
              borderWidth: 1,
              borderColor: props.model().state === "failed" ? stateBorderColor("failed") : palette().borderSubtle,
              backgroundColor: palette().panelRaised,
              paddingHorizontal: space.md,
              paddingVertical: space.sm,
            }}
          >
            <Text
              style={{
                color: props.model().state === "failed" ? stateColor("failed") : palette().textSecondary,
                fontFamily: props.model().state === "failed" ? fontMono() : undefined,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.45),
                numberOfLines: 8,
                textOverflow: "ellipsis",
                userSelect: "text",
              }}
            >
              {text()}
            </Text>
          </View>
        )}
      </If>
    </View>
  );
}

/**
 * Responsive 3-column (2-column narrow, 1-column mobile) grid of minimal matte
 * Subagent cards rendered directly in FlowChat.
 */
export function SubagentCardGrid(props: {
  calls: readonly ToolCallView[];
  turnId?: string;
  groupKey: string;
  sessionKey: string | null;
  pane?: 0 | 1;
  live?: boolean;
  ephemeral?: boolean;
}) {
  const pane = props.pane ?? 0;
  const measuredWidth = signal<number>(0);
  const inspectedId = signal<string | null>(null);

  const resolvedDeviceId = computed(() => {
    if (props.sessionKey) return deviceIdOfKey(props.sessionKey);
    return pane === 1 ? secondarySessionDevice() : activeSessionDevice();
  });

  const resolvedParentSessionId = computed(() => {
    if (props.sessionKey) return sessionIdOfKey(props.sessionKey);
    return pane === 1 ? secondarySessionId() : activeSessionId();
  });

  const resolvedWorkspaceId = computed(() =>
    pane === 1 ? secondaryWorkspaceId() : activeWorkspaceId(),
  );

  // Hydrate persisted lineage once per parent session so reopened sessions show
  // real child session links and live active status.
  effect(() => {
    if (props.ephemeral) return;
    ensureSessionLineageLoaded(
      props.sessionKey,
      resolvedParentSessionId(),
      resolvedDeviceId(),
      resolvedWorkspaceId(),
    );
  });

  const effectiveWidth = computed(() => {
    const measured = measuredWidth();
    if (measured > 0) return measured;
    return compactLayout() ? 320 : contentWidth();
  });

  const columns = computed<1 | 2 | 3>(() => {
    if (compactLayout()) return 1;
    const w = effectiveWidth();
    if (w >= 560) return 3;
    if (w >= 360) return 2;
    return 1;
  });

  const entries = computed(() =>
    props.calls.map((call, index) => ({
      key: call.id || `${props.groupKey}:${index}`,
      cardId: `${props.groupKey}|${call.id || index}`,
      index,
      call,
    })),
  );

  const rows = computed(() => {
    const cols = columns();
    const list = entries();
    const out: Array<{ key: string; items: typeof list; spacers: number[] }> = [];
    for (let i = 0; i < list.length; i += cols) {
      const slice = list.slice(i, i + cols);
      const missing = Math.max(0, cols - slice.length);
      out.push({
        key: `${cols}:${slice[0]?.key ?? i}`,
        items: slice,
        spacers: Array.from({ length: missing }, (_, idx) => idx),
      });
    }
    return out;
  });

  const openChildSession = (call: ToolCallView, childSessionId: string) => {
    void openToolSubagent({ ...call, subagentSessionId: childSessionId }, pane, props.sessionKey, resolvedWorkspaceId());
  };

  const inspectedEntry = computed(() => {
    const id = inspectedId();
    if (!id) return null;
    return entries().find(entry => entry.cardId === id) ?? null;
  });

  const inspectedModel = computed(() => {
    const entry = inspectedEntry();
    if (!entry) return null;
    return resolveSubagentCardModel(entry.call, props.sessionKey, resolvedDeviceId(), Boolean(props.live), props.turnId);
  });

  const handleLayout = (event: { bounds: Bounds }) => {
    const next = Math.round(event.bounds.size.width);
    if (next > 0 && Math.abs(next - untracked(measuredWidth)) > 2) {
      measuredWidth.set(next);
    }
  };

  const isCardSelected = (entryKey: string, call: ToolCallView): boolean => {
    if (inspectedId() === entryKey) return true;
    if (!splitPaneOpen() || pane !== 0) return false;
    const secondary = secondarySessionId();
    if (!secondary) return false;
    const model = resolveSubagentCardModel(call, props.sessionKey, resolvedDeviceId(), Boolean(props.live), props.turnId);
    return Boolean(model.linkedSessionId && model.linkedSessionId === secondary);
  };

  return (
    <View
      testID={`subagent-grid-${props.groupKey}`}
      onLayout={handleLayout}
      style={{
        width: "100%",
        gap: space.sm + space.hair,
        paddingVertical: space.hair,
        overflow: "visible",
      }}
    >
      <Each of={rows()} key={row => row.key}>
        {row => (
          <View
            style={{
              flexDirection: "row",
              alignItems: "stretch",
              gap: space.sm + space.hair,
              width: "100%",
              overflow: "visible",
            }}
          >
            <Each of={row().items} key={entry => entry.key}>
              {entry => (
                <View style={{ flex: 1, flexBasis: 0, minWidth: 0 }}>
                  <SubagentCardItem
                    call={() => entry().call}
                    turnId={props.turnId}
                    index={entry().index}
                    cardId={entry().cardId}
                    parentSessionKey={props.sessionKey}
                    deviceId={resolvedDeviceId()}
                    live={Boolean(props.live)}
                    selected={() => isCardSelected(entry().cardId, entry().call)}
                    onActivate={model => {
                      const current = entry();
                      const hasInlineSteps = (current.call.subagentItems?.length ?? 0) > 0;
                      const canOpenChild = model.linkedSessionId || (model.followupAgentId && model.state !== "failed");
                      if (canOpenChild && !hasInlineSteps && !props.ephemeral) {
                        openChildSession(current.call, model.linkedSessionId);
                        return;
                      }
                      inspectedId.update(prev => (prev === current.cardId ? null : current.cardId));
                    }}
                  />
                </View>
              )}
            </Each>
            <Each of={row().spacers} key={s => `spacer-${s}`}>
              {() => <View style={{ flex: 1, flexBasis: 0, minWidth: 0 }} />}
            </Each>
          </View>
        )}
      </Each>

      <If when={inspectedEntry() && inspectedModel() ? { entry: inspectedEntry()!, model: inspectedModel()! } : null}>
        {active => (
          <SubagentDetailDrawer
            call={() => active().entry.call}
            cardId={active().entry.cardId}
            model={() => active().model}
            onOpenSession={active().model.linkedSessionId && !props.ephemeral
              ? sessionId => openChildSession(active().entry.call, sessionId)
              : undefined}
            onClose={() => inspectedId.set(null)}
          />
        )}
      </If>
    </View>
  );
}
