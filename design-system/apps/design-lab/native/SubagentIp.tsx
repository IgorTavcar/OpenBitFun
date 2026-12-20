import type { GlyphArtwork } from "@openbitfun/nsh-ui";
import { cleanup, effect, host, signal, untracked, View, windowSize, type Size, type ViewRef } from "nsh";
import { Button, Glyph, Link, StatusPill, TabGroup, token } from "@openbitfun/nsh-ui";
import { lookMotionClip, pressHoldClip, pressReleaseClip, subagentBasicMotionIds, subagentMotionClips, subagentMotionSequence,
  subagentTransitionIds, type SubagentMotionId } from "./.nsh/subagentMotion";
import type { MessageKey } from "../src/i18n/messages";
import type { LabTranslate } from "../src/nativeLabContract";
import { CharacterArt, characterIds, createCharacterPlayer, SubagentHatch, type CharacterId, type HatchPhase } from "./BrandArtwork";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";
import { condensed, replayGlyph, rule } from "./SpecimenTools";

const narrow = () => windowSize().width <= 560;
const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: space(3) });
const card = () => ({ padding: space(5), borderRadius: size("radius.lg"), backgroundColor: token("color.surface.panel"), gap: space(5), minWidth: 0 });
const name = (t: LabTranslate, id: CharacterId) => t(`design.character.${id}` as MessageKey);
const previewSizes = [20, 28, 40, 64] as const;

export function SubagentIp(props: { nav: LabNavigationProps }) {
  const t = props.nav.t;
  const view = signal<"motion" | "gallery">("gallery");
  const selected = signal<CharacterId>(characterIds[0]);
  const failure = signal("");
  let detail: ViewRef | null = null;
  let motionTab: ViewRef | null = null;

  function selectAvatar(id: CharacterId) {
    selected.set(id);
    void detail?.measure().then(bounds => {
      if (bounds && bounds.pagePosition.y >= windowSize().height) detail?.reveal({ vertical: "start", animated: false });
    });
  }

  function previewMotion() {
    view.set("motion");
    motionTab?.focus();
    motionTab?.reveal({ vertical: "nearest" });
  }

  function download() {
    failure.set("");
    void host.call("lab.brand.download", { filename: selected() + ".svg" }).catch(error => failure.set(String(error)));
  }

  return <View style={{ gap: space(5) }}>
    <LabText role="heading.page" heading={1}>{t("design.characters")}</LabText>
    <TabGroup<"motion" | "gallery"> label={t("subagentMotion.tabs")} value={view()} onChange={view.set} variant="surface"
      tabRef={(value, ref) => { if (value === "motion") motionTab = ref; }}
      items={[{ value: "motion", label: t("subagentMotion.motionTab") }, { value: "gallery", label: t("subagentMotion.galleryTab") }]} />
    <If when={view() === "gallery"} else={<View role="tabpanel" accessibilityLabel={t("subagentMotion.motionTab")}>
      <MotionPreview t={t} id={selected()} select={selected.set} />
    </View>}>
      <View role="tabpanel" accessibilityLabel={t("subagentMotion.galleryTab")}
        style={{ flexDirection: condensed() ? "column" : "row", alignItems: condensed() ? "stretch" : "flex-start", gap: space(6) }}>
        <View role="region" accessibilityLabel={t("subagentIp.galleryLabel")} style={{ flex: condensed() ? undefined : 1, minWidth: 0,
          display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(128px,1fr))", gap: space(3) }}>
          <Each of={characterIds}>{id => <CharacterTile id={id()} label={name(t, id())} selected={selected() === id()} onPress={() => selectAvatar(id())} />}</Each>
        </View>
        <View ref={ref => { detail = ref; }} testID="subagent-detail" role="region" accessibilityLabel={name(t, selected())}
          style={[card(), { width: condensed() ? undefined : 280, position: condensed() ? "relative" : "sticky", top: condensed() ? undefined : space(4) }]}>
          <View accessibilityLiveRegion="polite"><LabText role="heading.panel" heading={2}>{name(t, selected())}</LabText></View>
          <View style={{ display: "grid", gridTemplateColumns: condensed() && !narrow() ? "repeat(2,minmax(0,1fr))" : "minmax(0,1fr)", gap: space(5) }}>
            <View style={{ minHeight: 224, alignItems: "center", justifyContent: "center", borderRadius: size("radius.md"),
              backgroundColor: token("color.surface.subtle") }}>
              <CharacterArt id={selected()} size={192} label={t("subagentIp.avatarAlt", { id: selected() })} />
            </View>
            <View style={{ gap: space(5), minWidth: 0 }}>
              <View style={{ gap: space(4) }}>
                <LabText role="body.sm" heading={3} strong>{t("subagentIp.sizesTitle")}</LabText>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end", gap: space(2), maxWidth: 240 }}>
                  <Each of={previewSizes}>{extent => <View style={{ alignItems: "center", gap: space(2) }}>
                    <CharacterArt id={selected()} size={extent()} /><LabText role="body.xs" tone="secondary">{extent()} px</LabText>
                  </View>}</Each>
                </View>
              </View>
              <Button label={t("subagentMotion.viewMotion")} onPress={previewMotion} />
              <Button label={t("subagentIp.download")} variant="text" onPress={download}>
                <Glyph paths={icons.download} size={16} /><LabText role="label.md">{t("subagentIp.download")}</LabText>
              </Button>
              <If when={failure()}>{message => <View role="alert"><LabText role="body.sm">{message()}</LabText></View>}</If>
              <Link href={props.nav.url + "#flow-chat"} onOpen={() => props.nav.navigate("#flow-chat")}>
                <LabText role="body.sm">{t("design.inConversation")}</LabText>
              </Link>
            </View>
          </View>
        </View>
      </View>
    </If>
  </View>;
}

function CharacterTile(props: { id: CharacterId; label: string; selected: boolean; small?: boolean; onPress: () => void }) {
  return <Button label={props.label} selected={props.selected} variant="quiet" onPress={props.onPress} style={{
    alignSelf: "stretch", width: "100%", flexDirection: "column", justifyContent: "flex-start", minWidth: 0,
    paddingVertical: space(props.small ? 2 : 5), paddingHorizontal: space(props.small ? 1 : 3), gap: space(props.small ? 2 : 3),
    borderColor: token("color.border.subtle"), borderWidth: props.small ? 1 : 0, borderRadius: size(props.small ? "radius.md" : "radius.lg"),
    backgroundColor: token(props.selected ? "color.selection.surface" : props.small ? "color.surface.panel" : "color.surface.subtle"),
  }}>
    <CharacterArt id={props.id} size={props.small ? narrow() ? 40 : 48 : 96} />
    <LabText role="body.xs" tone={props.selected ? undefined : "secondary"}>{props.label}</LabText>
  </Button>;
}

function HatchPreview(props: { t: LabTranslate; id: CharacterId }) {
  const phase = signal<HatchPhase>("incubating");
  const t = props.t;
  return <View style={[card(), rule()]}>
    <View style={[row(), { justifyContent: "space-between" }]}>
      <View style={{ minWidth: 0, flexShrink: 1, gap: space(2) }}>
        <LabText role="body.sm" heading={3} strong>{t("subagentMotion.hatch.title")}</LabText>
        <LabText role="body.xs" tone="secondary">{t("subagentMotion.hatch.hint")}</LabText>
      </View>
      <View style={row()}>
        <Button size="sm" label={t("subagentMotion.hatch.begin")} onPress={() => phase.set("incubating")} />
        <Button size="sm" label={t("subagentMotion.hatch.reveal")} disabled={phase() !== "incubating"} onPress={() => phase.set("ready")} />
        <Button size="sm" label={t("subagentMotion.hatch.stop")} disabled={phase() !== "incubating"} onPress={() => phase.set("stopped")} />
      </View>
    </View>
    <View style={[row(), { alignItems: "flex-end", justifyContent: "space-around" }]}>
      <Each of={[112, 28, 32, 40]}>{extent => <View style={{ alignItems: "center", gap: space(2) }}>
        <SubagentHatch id={props.id} size={extent()} phase={phase()} /><LabText role="body.xs" tone="secondary">{extent()} px</LabText>
      </View>}</Each>
    </View>
  </View>;
}

function MotionPreview(props: { t: LabTranslate; id: CharacterId; select: (id: CharacterId) => void }) {
  const selected = signal<SubagentMotionId>("idle");
  const playback = signal<"playing" | "paused" | "finished">("playing");
  const speed = signal("1");
  const sequenceStep = signal(-1);
  const stage = signal<Size>({ width: 0, height: 0 });
  let sequenceCursor: number | undefined;
  let pressing = false;
  let pointerFrame: number | undefined;
  const t = props.t;
  const label = (id: SubagentMotionId) => t(`subagentMotion.${id}.label`);
  const status = () => playback() === "paused" ? "paused" : playback() === "finished" ? "held"
    : subagentMotionClips[selected()].loop && sequenceCursor === undefined ? "looping" : "playing";

  const player = createCharacterPlayer(() => {
    if (sequenceCursor !== undefined) {
      const next = sequenceCursor + 1;
      sequenceStep.set(next);
      const nextClip = subagentMotionSequence[next];
      if (nextClip) { sequenceCursor = next; play(nextClip, true); return; }
      sequenceCursor = undefined;
    }
    playback.set("finished");
  });

  function cancelPointer() {
    if (pointerFrame !== undefined) cancelAnimationFrame(pointerFrame);
    pointerFrame = undefined;
  }

  function play(id: SubagentMotionId, sequence = false, fromCurrent = id !== "enter") {
    selected.set(id);
    playback.set("playing");
    player.pause(false);
    const clip = subagentMotionClips[id];
    void player.play(clip, { repeat: !sequence && Boolean(clip.loop), fromCurrent });
  }

  function choose(id: SubagentMotionId, fromCurrent = id !== "enter") {
    cancelPointer();
    pressing = false;
    sequenceCursor = undefined;
    sequenceStep.set(-1);
    play(id, false, fromCurrent);
  }

  effect(() => {
    void props.id;
    untracked(() => choose(selected(), false));
  });
  cleanup(cancelPointer);

  function startSequence() {
    cancelPointer();
    pressing = false;
    sequenceCursor = 0;
    sequenceStep.set(0);
    play(subagentMotionSequence[0], true);
  }

  function look(x: number, y: number) {
    if (selected() !== "look" || sequenceCursor !== undefined || playback() === "paused") return;
    cancelPointer();
    pointerFrame = requestAnimationFrame(() => {
      playback.set("playing");
      void player.play(lookMotionClip(x, y), { notify: false });
    });
  }

  function beginPress() {
    if (selected() !== "press" || sequenceCursor !== undefined || pressing) return;
    pressing = true;
    playback.set("playing");
    player.pause(false);
    void player.play(pressHoldClip, { notify: false });
  }

  function releasePress(cancelled = false) {
    if (!pressing) return;
    pressing = false;
    void player.play(cancelled ? subagentMotionClips.settle : pressReleaseClip);
  }

  function leave() {
    cancelPointer();
    if (selected() === "look" && sequenceCursor === undefined && playback() !== "paused") void player.play(subagentMotionClips.settle);
  }

  const between = () => ({ ...row(), justifyContent: "space-between" as const });
  const clamp = (value: number) => Math.max(-1, Math.min(1, value));
  const motionStage = () => t(selected() === "look" ? "subagentMotion.lookHint" : selected() === "press" ? "subagentMotion.pressHint" : "subagentMotion.stageHint");

  return <View style={{ gap: space(6) }}>
    <View style={{ gap: space(3) }}>
      <LabText role="body.sm" heading={3} strong>{t("subagentMotion.characters")}</LabText>
      <View style={{ display: "grid", gridTemplateColumns: `repeat(${narrow() ? 4 : condensed() ? 5 : 10},minmax(0,1fr))`, gap: space(2) }}>
        <Each of={characterIds}>{id => <CharacterTile small id={id()} label={name(t, id())} selected={props.id === id()} onPress={() => props.select(id())} />}</Each>
      </View>
    </View>
    <HatchPreview t={t} id={props.id} />
    <View style={{ flexDirection: condensed() ? "column" : "row", gap: space(6), alignItems: condensed() ? "stretch" : "flex-start" }}>
      <View style={[card(), rule(), { flex: condensed() ? undefined : 1 }]}>
        <View style={between()}>
          <View style={{ gap: space(2) }}><LabText role="code.sm" tone="muted">{props.id}</LabText>
            <LabText role="heading.panel" heading={2}>{name(t, props.id)}</LabText></View>
          <StatusPill live label={t(`subagentMotion.status.${status()}`)} />
        </View>
        <View onFocusIn={() => look(0, -0.7)} onFocusOut={() => { releasePress(true); leave(); }}
          onMouseMove={event => {
            const { width, height } = stage();
            if (width && height) look(clamp(event.position.x / width * 2 - 1), clamp(event.position.y / height * 2 - 1));
          }} onMouseLeave={() => { releasePress(true); leave(); }} onLayout={event => stage.set(event.bounds.size)}>
          <Button label={t("subagentMotion.interact", { name: name(t, props.id) })} variant="soft" onPressDown={beginPress} onPressUp={() => releasePress()}
            onPress={() => { if (selected() !== "press" && selected() !== "look" && sequenceCursor === undefined) choose(selected()); }}
            style={{ width: "100%", alignSelf: "stretch", minHeight: 316, borderWidth: 0, padding: 0, borderRadius: size("radius.md") }}>
            <CharacterArt id={props.id} size={224} pose={player.pose()} />
          </Button>
        </View>
        <View style={{ alignItems: "center" }}><LabText role="body.xs" tone="secondary">{motionStage()}</LabText></View>
        <View style={[row(), { alignItems: "flex-end", justifyContent: "space-between", paddingVertical: space(5),
          borderBottomWidth: size("border.width.default"), borderColor: token("color.border.subtle") }]}>
          <LabText role="body.xs" tone="secondary">{t("subagentMotion.sizes")}</LabText>
          <Each of={[28, 40, 64]}>{extent => <View style={{ gap: space(3), alignItems: "center" }}>
            <CharacterArt id={props.id} size={extent()} pose={player.pose()} /><LabText role="body.xs">{extent()} px</LabText>
          </View>}</Each>
        </View>
        <View style={between()}>
          <View style={row()}>
            <MotionButton label={t("subagentMotion.replay")} glyph={replayGlyph} onPress={() => choose(selected())} />
            <MotionButton label={t(playback() === "paused" ? "subagentMotion.resume" : "subagentMotion.pause")}
              disabled={playback() === "finished"} glyph={playback() === "paused" ? icons.play : icons.pause} onPress={() => {
                const paused = playback() !== "paused";
                playback.set(paused ? "paused" : "playing");
                player.pause(paused);
              }} />
            <MotionButton label={t("subagentMotion.reset")} glyph={icons.stop} onPress={() => choose("settle")} />
          </View>
          <TabGroup label={t("subagentMotion.speed")} value={speed()} onChange={value => { speed.set(value); player.rate(Number(value)); }}
            variant="compact" items={[{ value: "0.5", label: "0.5×" }, { value: "1", label: "1×" }, { value: "1.5", label: "1.5×" }]} />
        </View>
      </View>
      <View role="region" accessibilityLabel={t("subagentMotion.actions")} style={{ width: condensed() ? undefined : 360, minWidth: 0, gap: space(3) }}>
        <LabText role="body.sm" heading={3} strong>{t("subagentMotion.actions")}</LabText>
        <View style={{ display: "grid", gridTemplateColumns: `repeat(${condensed() && !narrow() ? 4 : 2},minmax(0,1fr))`, gap: space(2) }}>
          <Each of={subagentBasicMotionIds}>{(id, index) => <Button label={label(id())} selected={selected() === id()} onPress={() => choose(id())}
            style={{ width: "100%", alignSelf: "stretch", alignItems: "flex-start", justifyContent: "flex-start", flexDirection: "column", gap: space(1),
              minWidth: 0, minHeight: 96, padding: space(3), backgroundColor: token(selected() === id() ? "color.selection.surface" : "color.surface.panel") }}>
            <LabText role="code.sm" tone="muted">{String(index() + 1).padStart(2, "0")}</LabText>
            <LabText role="body.sm" strong>{label(id())}</LabText>
            <LabText role="body.xs" tone="secondary">{t(`subagentMotion.${id()}.hint`)}</LabText>
          </Button>}</Each>
        </View>
        <LabText role="body.sm" heading={3} strong>{t("subagentMotion.transitions")}</LabText>
        <View style={row()}><Each of={subagentTransitionIds}>{id => <Button label={label(id())} size="sm" selected={selected() === id()} onPress={() => choose(id())} />}</Each></View>
        <View accessibilityLiveRegion="polite" style={{ minHeight: 88, borderRadius: size("radius.md"), padding: space(4), gap: space(2), backgroundColor: token("color.surface.subtle") }}>
          <LabText role="body.sm" strong>{label(selected())}</LabText>
          <LabText role="body.xs" tone="secondary">{t(`subagentMotion.${selected()}.description`)}</LabText>
        </View>
      </View>
    </View>
    <View role="region" accessibilityLabel={t("subagentMotion.sequence")} style={[card(), rule()]}>
      <View style={between()}>
        <View style={{ gap: space(2), minWidth: 0, flexShrink: 1 }}>
          <LabText role="body.sm" heading={3} strong>{t("subagentMotion.sequence")}</LabText>
          <LabText role="body.xs" tone="secondary">{t("subagentMotion.sequenceHint")}</LabText>
        </View>
        <MotionButton label={t(sequenceStep() >= 0 && playback() !== "finished" ? "subagentMotion.restartSequence" : "subagentMotion.playSequence")}
          glyph={icons.play} onPress={startSequence} />
      </View>
      <View role="list" style={row()}>
        <Each of={subagentMotionSequence}>{(id, index) => <View accessibilityState={{ current: index() === sequenceStep() ? "step" : undefined }}
          style={[row(), rule(), { padding: space(2), borderRadius: size("radius.md"), backgroundColor: token(index() === sequenceStep()
            ? "color.action.quiet.pressed" : index() < sequenceStep() ? "color.surface.subtle" : "color.surface.panel") }]}>
          <LabText role="body.xs" tone="muted">{index() + 1}</LabText><LabText role="body.xs" tone="secondary">{label(id())}</LabText>
        </View>}</Each>
      </View>
    </View>
  </View>;
}

function MotionButton(props: { label: string; glyph: GlyphArtwork; disabled?: boolean; onPress: () => void }) {
  return <Button label={props.label} size="sm" disabled={props.disabled} onPress={props.onPress}>
    <Glyph paths={props.glyph} size={14} /><LabText role="label.sm">{props.label}</LabText>
  </Button>;
}
