import { Canvas, cleanup, computed, createAnimatedValue, effect, lifecycle, Path2D, reduceMotion, signal, Text, View } from "nsh";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { CharacterArt, type CharacterId } from "../../../../design-system/packages/nsh-ui/src/brandArtwork";
import { NavigationItem } from "../../../../design-system/packages/nsh-ui/src/navigation";
import { canonicalHarnessId, HARNESS_IDS, type HarnessId } from "../../../shared/agent-harness/contract.generated";
import { openAgentInspector, type AgentCatalogItem } from "../agentsCatalogStore";
import { designTokens } from "../generated/designTokens";
import { tr } from "../i18n";
import { componentAppearance, palette, radii, resolvedScheme, space, textSize, textStyle, uiFontWeight } from "../theme";
import { Icon, type IconName } from "../ui/icons";
import { ModalDialog } from "../ui/overlays";
import { Button, IconButton } from "../ui/primitives";
import { GalleryGrid, StudioSection, studioCompact } from "../ui/studio";

type Point = readonly [number, number];
const routes: Record<HarnessId, { paths: readonly string[]; nodes: readonly Point[] }> = {
  Minimal: { paths: ["M0 22 H320"], nodes: [[160, 22]] },
  Standard: { paths: ["M0 22 H320"], nodes: [[64, 22], [128, 22], [192, 22], [256, 22]] },
  Ultimate: {
    paths: [
      "M0 22 H48 C68 22 70 7 92 7 H222 C242 7 245 22 267 22 H320",
      "M48 22 C68 22 70 37 92 37 H222 C242 37 245 22 267 22",
    ],
    nodes: [[48, 22], [116, 7], [174, 7], [124, 37], [192, 37], [267, 22]],
  },
  Creative: {
    paths: ["M0 22 C20 22 24 18 48 18 C88 18 96 34 144 34 C184 34 192 10 224 10 C252 10 256 22 280 22 H320"],
    nodes: [[48, 18], [144, 34], [280, 22]],
  },
};

function StrategyRoute(props: { profile: HarnessId; hovered: boolean }) {
  let paths: Path2D[] | undefined;
  return <Canvas accessibilityElementsHidden style={{ width: "100%", height: 36, pointerEvents: "none" }}
    draw={(ctx, size) => {
      if (!size.width) return;
      const route = routes[props.profile];
      paths ??= route.paths.map(path => new Path2D(path));
      const ink = designTokens[resolvedScheme()].harness[props.profile];
      const scaleX = size.width / 320;
      const scaleY = size.height / 44;
      ctx.save();
      ctx.scale(scaleX, scaleY);
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1.3;
      ctx.globalAlpha = 0.45;
      for (const path of paths) ctx.stroke(path);
      ctx.restore();
      ctx.strokeStyle = ink;
      ctx.fillStyle = props.hovered ? palette().surfaceSubtle : palette().panelRaised;
      ctx.lineWidth = 1;
      for (const [x, y] of route.nodes) {
        ctx.beginPath();
        ctx.arc(x * scaleX, y * scaleY, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      if (props.profile === "Minimal") {
        const y = size.height / 2;
        ctx.beginPath();
        ctx.moveTo(size.width - 5, y - 2.5);
        ctx.lineTo(size.width - 2, y);
        ctx.lineTo(size.width - 5, y + 2.5);
        ctx.stroke();
      }
    }} />;
}

function ModeCard(props: { profile: HarnessId; available: boolean; onPreview: () => void }) {
  const hovered = signal(false);
  return <NavigationItem label={tr(`agents.mode${props.profile}`)} testID={`agents-harness-${props.profile}`}
    disabled={!props.available} onPress={props.onPreview} onHover={hovered.set}
    height={studioCompact() ? 152 : 174}
    style={{ paddingHorizontal: 0, backgroundColor: palette().panelRaised, borderWidth: 1,
      borderColor: palette().borderSubtle, borderRadius: radii.lg }}>
    <View style={{ flex: 1, minWidth: 0, height: "100%", padding: space.lg, gap: space.sm, opacity: props.available ? 1 : 0.65 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        <Icon name={props.profile} size={24} />
        <Text style={{ ...textStyle("label"), fontWeight: uiFontWeight("600") }}>{tr(`agents.mode${props.profile}`)}</Text>
      </View>
      <Text style={{ ...textStyle("caption"), flex: 1 }}>{tr(`agents.harness.${props.profile}`)}</Text>
      <StrategyRoute profile={props.profile} hovered={hovered()} />
    </View>
  </NavigationItem>;
}

type ActorTrack = { actor: CharacterId; offsets: number[]; x: number[]; y: number[]; size?: number; disappear?: boolean };
const crew: readonly { actor: CharacterId; at: Point }[] = [
  { actor: "robot-01", at: [168, 118] }, { actor: "robot-02", at: [232, 118] },
  { actor: "robot-06", at: [168, 194] }, { actor: "robot-03", at: [232, 194] },
];
const tracks: Record<HarnessId, readonly ActorTrack[]> = {
  Minimal: [{ actor: "robot-04", offsets: [0, .15, .26, .38, 1], x: [58, 58, 200, 342, 342], y: [156, 156, 60, 156, 156] }],
  Standard: [{ actor: "robot-04", offsets: [0, .095, .19, .285, .38, .475, .57, 1],
    x: [58, 105, 153, 200, 247, 295, 342, 342], y: [156, 112, 156, 112, 156, 112, 156, 156] }],
  Ultimate: crew.map(({ actor, at: [x, y] }) => ({
    actor, size: 38, disappear: true, offsets: [0, .1, .19, .425, .5, .57, 1],
    x: [58, (58 + x) / 2, x, x, (x + 342) / 2, 342, 342],
    y: [156, (156 + y) / 2 - 58, y, y, (y + 156) / 2 - 50, 156, 156],
  })),
  Creative: [{ actor: "robot-04", offsets: [0, .055, .11, .24, .3, .43, .49, 1],
    x: [58, 58, 58, 58, 58, 58, 58, 58], y: [156, 137, 156, 137, 156, 137, 156, 156] }],
};

function PreviewStage(props: { profile: HarnessId }) {
  const clock = createAnimatedValue(0);
  const replay = signal(0);
  const width = signal(400);
  const scale = () => width() / 400;
  const height = () => 248 * scale();
  const color = () => designTokens[resolvedScheme()].harness[props.profile];
  const complete = clock.interpolate({ inputRange: [0, .56, .72, 1], outputRange: [0, 0, 1, 1] });
  const appear = (time: number) => clock.interpolate({ inputRange: [0, time, time + .12, 1], outputRange: [0, 0, 1, 1] });
  effect(() => {
    replay();
    if (reduceMotion() || lifecycle() === "background") {
      clock.set(1);
      return;
    }
    clock.set(0);
    void clock.timing(1, { duration: 2650, easing: "linear" });
  });
  cleanup(() => void clock.stop());

  const tile = (x: number, y: number, icon: IconName, showAt?: number, result = false) => {
    const opacity = showAt === undefined ? null : appear(showAt);
    return <View style={{
      position: "absolute", left: (x - 20) * scale(), top: y * scale(), width: 40 * scale(), height: 40 * scale(),
      alignItems: "center", justifyContent: "center", overflow: "hidden",
      backgroundColor: palette().surfaceSubtle, borderRadius: radii.lg,
    }}>
      <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0,
        backgroundColor: color(), opacity: opacity?.mul(result ? 1 : 0.12) ?? 0.12 }} />
      <View style={{ opacity: opacity ?? 1 }}>
        <Icon name={icon} color={result ? palette().actionPrimaryFg : color()} size={18 * scale()} />
      </View>
    </View>;
  };
  const drawActor = (track: ActorTrack) => {
    const x = clock.interpolate({ inputRange: track.offsets, outputRange: track.x });
    const y = clock.interpolate({ inputRange: track.offsets, outputRange: track.y });
    const size = () => (track.size ?? 52) * scale();
    const visible = track.disappear
      ? clock.interpolate({ inputRange: [0, .08, .52, .58, 1], outputRange: [0.4, 1, 1, 0, 0] }) : 1;
    return <View style={{ position: "absolute", left: 0, top: 0, opacity: visible,
      transform: [{ translateX: x.mul(scale()).sub(size() / 2) }, { translateY: y.mul(scale()).sub(size() * .9375) }] }}>
      <CharacterArt id={track.actor} size={size()} />
    </View>;
  };

  return <NavigationItem label={tr("agents.harness.replay")} testID="harness-preview-replay" onPress={() => replay.update(value => value + 1)}
    height={height()} style={{ width: "100%", maxWidth: 400, alignSelf: "center", paddingHorizontal: 0 }}>
    <View accessibilityElementsHidden onLayout={event => width.set(event.bounds.size.width)}
      style={{ flex: 1, height: "100%", position: "relative", backgroundColor: palette().panelRaised }}>
      {tile(58, 156, "message-circle")}
      <If when={props.profile === "Standard"}>
        {tile(153, 156, "edit", .18)}
        {tile(247, 156, "search", .36)}
      </If>
      <If when={props.profile === "Ultimate"}>
        <Each of={crew}>{member => tile(...member().at, "agent", .19)}</Each>
      </If>
      <If when={props.profile !== "Creative"} else={
        <View style={{ position: "absolute", left: 212 * scale(), top: 93 * scale(), width: 152 * scale(), height: 104 * scale(),
          backgroundColor: palette().surfaceSubtle, borderColor: palette().border, borderWidth: 1, borderRadius: radii.md,
          padding: space.md, gap: space.sm, opacity: appear(.17) }}>
          <Icon name="monitor" color={color()} size={18 * scale()} />
          <View style={{ flex: 1, borderRadius: radii.sm, backgroundColor: palette().accentSoft, opacity: appear(.34) }} />
          <View style={{ height: 10 * scale(), width: 54 * scale(), borderRadius: radii.pill, backgroundColor: color(), opacity: complete }} />
        </View>
      }>
        {tile(342, 156, "check", props.profile === "Minimal" ? .38 : .57, true)}
      </If>
      <Each of={tracks[props.profile]}>{track => drawActor(track())}</Each>
    </View>
  </NavigationItem>;
}

export function AgentHarnessOverview(props: { agents: readonly AgentCatalogItem[]; scope: string; loading: boolean; onManage?: () => void }) {
  const preview = signal<{ profile: HarnessId; scope: string }>();
  const modes = computed(() => new Map(props.agents.flatMap(agent => {
    const id = agent.kind === "mode" && agent.source === "builtin" ? canonicalHarnessId(agent.id) : null;
    return id ? [[id, agent] as const] : [];
  })));
  const profile = computed(() => preview()?.scope === props.scope ? preview()?.profile : undefined);
  const selected = () => profile() ? modes().get(profile()!) : undefined;
  return <UiTheme.Provider value={componentAppearance()}>
    <View style={{ alignItems: "center", gap: space.sm, paddingTop: space.x3l }}>
      <CharacterArt id="robot-04" size={114} />
      <Text role="header" style={{ ...textStyle("sectionTitle"), fontSize: textSize(20) }}>{tr("agents.title")}</Text>
      <Text style={{ ...textStyle("caption"), textAlign: "center", maxWidth: 360 }}>{tr("agents.harness.subtitle")}</Text>
    </View>
    <StudioSection title={tr("agents.harness.title")}>
      <GalleryGrid minColumn={260} gap={space.lg}>
        <Each of={HARNESS_IDS}>
          {profile => <ModeCard profile={profile()} available={!props.loading && modes().has(profile())}
            onPreview={() => preview.set({ profile: profile(), scope: props.scope })} />}
        </Each>
      </GalleryGrid>
    </StudioSection>
    <If when={selected() && profile()}>
      {profile => <ModalDialog open accessibilityLabel="harness-preview-dialog" size="sm"
        backdrop="frosted" bodyPadding={space.xxl} onClose={() => preview.set(undefined)}>
        <View>
          <View style={{ height: 124, alignItems: "center", gap: space.sm }}>
            <CharacterArt id="robot-04" size={64} />
            <Text role="header" style={textStyle("pageTitle")}>{tr(`agents.mode${profile()}`)}</Text>
            <View style={{ position: "absolute", right: 0, top: 0 }}>
              <IconButton icon="close" size="sm" accessibilityLabel={tr("common.close")} onPress={() => preview.set(undefined)} />
            </View>
          </View>
          <PreviewStage profile={profile()} />
          <Text style={{ ...textStyle("micro"), maxWidth: 236, alignSelf: "center", textAlign: "center",
            marginTop: space.lg, marginBottom: space.x3l }}>{tr(`agents.harness.${profile()}`)}</Text>
          <Button label={tr("common.manage")} size="sm" variant="primary" testID="harness-preview-manage" disabled={props.loading}
            style={{ width: "100%" }} onPress={() => {
              const agent = selected();
              if (!agent) return;
              preview.set(undefined);
              props.onManage?.();
              void openAgentInspector(agent);
            }} />
        </View>
      </ModalDialog>}
    </If>
  </UiTheme.Provider>;
}
