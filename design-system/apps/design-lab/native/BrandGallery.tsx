import { cleanup, effect, host, Image, reduceMotion, Scroll, signal, View, windowSize, type ViewRef } from "nsh";
import { Button, Disclosure, Glyph, IconButton, Link, OpenBitFunAppIcon, OpenBitFunMark, OpenBitFunSolidMark, TabGroup, token, UiTheme, useAppearance } from "@openbitfun/nsh-ui";
import themeData from "@openbitfun/theme-openbitfun/theme-data.json";
import wordmark from "./.nsh/lab-wordmark.png";
import appIcon from "./.nsh/lab-icon.png";
import silverMark from "./.nsh/lab-mark.png";
import { brandChapters as chapters, brandResources as resources, brandScenes as scenes, type Artwork } from "../src/brandCatalog";
import { CharacterArt, characterIds, OutlineMark, SubagentHatch, type HatchPhase } from "./BrandArtwork";
import { FlowMark, VoiceParticleMark } from "./BrandMotion";
import { icons, LabText, size, space, type LabNavigationProps } from "./chrome";
import { compact } from "./SpecimenTools";

type Scheme = "light" | "dark";
type Kind = "silver" | "app" | "outline";
const avatar = "robot-03";
const medium = () => windowSize().width <= 960;
const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: space(2) });

function useTileTheme(scheme: Scheme) {
  const appearance = useAppearance();
  return { ...appearance, tokens: { ...appearance.tokens, ...themeData[scheme] } };
}

function BackgroundPicker(props: { nav: LabNavigationProps; scheme: Scheme; asset: string; onChange: (scheme: Scheme) => void }) {
  const t = props.nav.t;
  return <View role="group" accessibilityLabel={t("brandAssets.backgroundFor", { asset: props.asset })} style={row()}>
    <Each of={["light", "dark"] as const}>{scheme => <Button label={t(`settings.${scheme()}`)} variant="quiet" selected={props.scheme === scheme()}
      onPress={() => props.onChange(scheme())} style={{ width: size("control.height.md"), minHeight: size("control.height.md"), paddingHorizontal: 0,
        borderRadius: size("radius.pill") }}>
      <View style={{ width: space(3), height: space(3), borderRadius: size("radius.pill"), borderWidth: 1,
        borderColor: token("color.content.secondary"), backgroundColor: token(scheme() === "light" ? "color.content.onDark" : "color.content.onLight") }} />
    </Button>}</Each>
  </View>;
}

function ComponentLink(props: { nav: LabNavigationProps; name: string; label: string }) {
  return <IconButton label={props.label + " · " + props.nav.t("design.relatedComponent")} paths={icons.code} size={size("control.iconButton.standardSize")}
    onPress={() => props.nav.navigate("#component/" + props.name.toLowerCase())} />;
}

function AssetActions(props: { nav: LabNavigationProps; resource: Artwork }) {
  const t = props.nav.t;
  const failure = signal("");
  return <View style={row()}>
    <Each of={props.resource.downloads ?? []} key={item => item.filename}>{asset => <Button size="sm" variant="quiet"
      label={t("brandAssets.downloadLabel", { asset: t(props.resource.label), format: asset().format })}
      onPress={() => {
        failure.set("");
        void host.call("lab.brand.download", { filename: asset().filename }).catch(error => failure.set(String(error)));
      }} style={{ minHeight: size("control.height.sm"), borderRadius: size("radius.pill") }}>
      <Glyph paths={icons.download} size={14} /><LabText role="body.xs">{asset().format}</LabText>
    </Button>}</Each>
    <If when={props.resource.name !== "wordmark"}><ComponentLink nav={props.nav} name={props.resource.name} label={t(props.resource.label)} /></If>
    <If when={failure()}>{message => <View role="alert"><LabText role="label.sm">{message()}</LabText></View>}</If>
  </View>;
}

function IdentityTile(props: { kind: Kind; resource: Artwork; nav: LabNavigationProps }) {
  const scheme = signal<Scheme>(props.kind === "silver" ? "dark" : "light");
  const width = signal(0);
  const title = () => props.nav.t(props.resource.label);
  const dark = () => scheme() === "dark";
  const height = () => props.kind === "silver" && !medium() ? 440 + space(4) : 220;
  const artExtent = () => Math.min(height() - 62, width() * 0.82, medium() ? 340 : 440);
  return <UiTheme.Provider value={useTileTheme(scheme())}>
    <View role="group" accessibilityLabel={title()} onLayout={event => width.set(event.bounds.size.width)}
      style={{ gridRow: props.kind === "silver" && !medium() ? "span 2" : undefined,
        gridColumn: props.kind === "silver" && medium() ? "1 / -1" : undefined, height: height(), minWidth: 0,
        backgroundColor: token(dark() ? "color.content.onLight" : props.kind === "outline" ? "color.surface.panel" : "color.surface.subtle"),
        borderRadius: size("radius.xl"), overflow: "hidden" }}>
      <If when={props.kind !== "app"}>
        <View style={{ position: "absolute", zIndex: 1, top: space(4), right: space(4) }}>
          <BackgroundPicker nav={props.nav} scheme={scheme()} asset={title()} onChange={scheme.set} />
        </View>
      </If>
      <View style={{ flex: 1, minHeight: 0, justifyContent: "center", alignItems: "center" }}>
        <If when={props.kind === "silver"}><OpenBitFunSolidMark source={silverMark} size={artExtent()} /></If>
        <If when={props.kind === "app"}><OpenBitFunAppIcon source={appIcon} size={144} /></If>
        <If when={props.kind === "outline"}><OpenBitFunMark size={112} /></If>
      </View>
      <View style={[row(), { paddingHorizontal: space(5), paddingTop: space(3), paddingBottom: space(5), justifyContent: "space-between" }]}>
        <LabText role="heading.panel" heading={2}>{title()}</LabText>
        <AssetActions nav={props.nav} resource={props.resource} />
      </View>
    </View>
  </UiTheme.Provider>;
}

export function useHatchLoop(active: () => boolean) {
  const phase = signal<HatchPhase>("incubating");
  effect(() => {
    if (!active() || reduceMotion()) { phase.set("ready"); return; }
    phase.set("incubating");
    let timer: ReturnType<typeof setTimeout>;
    function schedule(next: HatchPhase, delay: number) {
      timer = setTimeout(() => {
        phase.set(next);
        if (next === "ready") schedule("incubating", 3600);
        else schedule("ready", 1800);
      }, delay);
    }
    schedule("ready", 1800);
    cleanup(() => clearTimeout(timer));
  });
  return phase;
}

function MotionShowcase(props: { nav: LabNavigationProps }) {
  const selected = signal<typeof scenes[number]["value"]>(scenes[0].value);
  const playing = signal(true);
  const background = signal<Scheme>("dark");
  const width = signal(0);
  const character = () => selected() === "SubagentHatch";
  const voice = () => selected() === "VoiceParticleLogo";
  const flow = () => selected() === "OpenBitFunBrandMotion";
  const scheme = () => voice() ? "dark" : background();
  const t = props.nav.t;
  const title = () => t(scenes.find(scene => scene.value === selected())!.label);
  const phase = useHatchLoop(() => character() && playing());
  return <View style={{ gap: space(5) }}>
    <View style={[row(), { justifyContent: "space-between", gap: space(4) }]}>
      <LabText role="heading.panel" heading={2}>{t("brandAssets.motionTitle")}</LabText>
      <Scroll horizontal scrollbar={false} style={{ maxWidth: "100%", height: size("control.tabGroup.itemHeight") + space(2), flexGrow: 0 }}
        contentStyle={{ paddingHorizontal: space(1), alignItems: "center" }}>
        <TabGroup label={t("brandAssets.chooseMotion")} value={selected()} onChange={selected.set} variant="surface" size="sm"
          items={scenes.map(scene => ({ value: scene.value, label: t(scene.label) }))} />
      </Scroll>
    </View>
    <UiTheme.Provider value={useTileTheme(scheme())}>
      <View role="group" accessibilityLabel={title()} onLayout={event => width.set(event.bounds.size.width)} style={{
        minHeight: compact() ? 360 : 400, borderRadius: size("radius.xl"), padding: space(compact() ? 4 : 5), overflow: "hidden",
        gap: space(3), backgroundColor: token(scheme() === "dark" ? "color.content.onLight" : "color.surface.subtle"),
      }}>
        <View style={{ flex: 1, minHeight: compact() ? 280 : 320, justifyContent: "center", alignItems: "center" }}>
          <If when={!character() && !voice()}>
            <View style={{ position: "absolute", opacity: 0.3 }}>
              <If when={flow()} else={<OutlineMark size={width() * 1.32} ink={token("color.content.primary")} />}>
                <FlowMark size={width() * 1.32} ink={token("color.content.primary")} />
              </If>
            </View>
          </If>
          <If when={character()}><SubagentHatch id={avatar} size={256} phase={phase()} active={playing()} /></If>
          <If when={selected() === "OpenBitFunMark"}><OutlineMark size={216} ink={token("color.content.primary")} active={playing()} /></If>
          <If when={flow()}><FlowMark size={Math.min(320, Math.max(160, width() - space(8)))} ink={token("color.content.primary")} active={playing()} /></If>
          <If when={voice()}><VoiceParticleMark size={Math.min(280, Math.max(144, width() - space(8)))} ink={token("color.content.primary")} active={playing()} /></If>
        </View>
        <View style={[row(), { justifyContent: "space-between", gap: space(4) }]}>
          <If when={voice()} else={<BackgroundPicker nav={props.nav} scheme={background()} asset={title()} onChange={background.set} />}>
            <LabText role="body.xs" tone="secondary">{t("brandAssets.voiceIdle")}</LabText>
          </If>
          <View style={row()}>
            <Button label={t(playing() ? "brand.pause" : "brand.play")} size="sm" selected={playing()} style={{ borderRadius: size("radius.pill") }}
              onPress={() => playing.update(value => !value)}>
              <Glyph paths={playing() ? icons.pause : icons.play} size={16} />
            </Button>
            <ComponentLink nav={props.nav} name={selected()} label={title()} />
          </View>
        </View>
      </View>
    </UiTheme.Provider>
  </View>;
}

export function BrandGallery(props: { nav: LabNavigationProps; hash: string; revision: number }) {
  const t = props.nav.t;
  const notes = signal(false);
  const galleryWidth = signal(0);
  const anchors = new Map<string, ViewRef>();
  let frame: number | undefined;
  effect(() => {
    const chapter = /^#brand\/(\w+)$/iu.exec(props.hash)?.[1];
    void props.revision;
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (chapter) frame = requestAnimationFrame(() => anchors.get(chapter)?.reveal({ vertical: "start", animated: false }));
  });
  cleanup(() => { if (frame !== undefined) cancelAnimationFrame(frame); });

  function anchor(id: string, ref: ViewRef | null) {
    if (ref) anchors.set(id, ref);
    else anchors.delete(id);
  }

  return <View onLayout={event => galleryWidth.set(event.bounds.size.width)} style={{ gap: space(compact() ? 8 : 12) }}>
    <View ref={ref => anchor("identity", ref)} style={{ gap: space(4) }}>
      <View style={[row(), { alignItems: "flex-start", justifyContent: "space-between", gap: space(4), marginBottom: space(2) }]}>
        <LabText role="heading.page" heading={1}>{t("design.brand")}</LabText>
        <View role="navigation" accessibilityLabel={t("design.brand")} style={[row(), { gap: space(6) }]}>
          <Each of={chapters}>{section => <Link href={props.nav.url + `#brand/${section().id}`} onOpen={() => props.nav.navigate(`#brand/${section().id}`)}
            style={{ paddingVertical: space(2) }}><LabText role="body.sm" tone="secondary">{t(section().label)}</LabText></Link>}</Each>
        </View>
      </View>
      <View role="region" accessibilityLabel={t("brandAssets.identityTitle")} style={{ display: "grid", gap: space(4), gridTemplateColumns: compact()
        ? "minmax(0,1fr)" : medium() ? "repeat(2,minmax(0,1fr))" : "minmax(0,1.35fr) minmax(0,1fr)" }}>
        <IdentityTile kind="silver" nav={props.nav} resource={resources[0]} />
        <IdentityTile kind="app" nav={props.nav} resource={resources[1]} />
        <IdentityTile kind="outline" nav={props.nav} resource={resources[2]} />
      </View>
      <UiTheme.Provider value={useTileTheme("light")}>
        <View style={{ display: "grid", gridTemplateColumns: compact() ? "minmax(0,1fr) auto" : "minmax(0,1fr) minmax(0,2.4fr) minmax(0,1fr)",
          alignItems: "center", justifyItems: "center", paddingVertical: space(4), paddingHorizontal: space(5), gap: space(6),
          backgroundColor: token("color.surface.panel"), borderRadius: size("radius.xl") }}>
          <LabText role="heading.panel" heading={2}>{t(resources[3].label)}</LabText>
          <Image src={wordmark} accessibilityLabel="OpenBitFun" style={{ width: "100%", maxWidth: 520, objectFit: "contain",
            aspectRatio: 3, gridColumn: compact() ? "1 / -1" : undefined, gridRow: compact() ? 1 : undefined }} />
          <AssetActions nav={props.nav} resource={resources[3]} />
        </View>
      </UiTheme.Provider>
    </View>
    <View ref={ref => anchor("motion", ref)}><MotionShowcase nav={props.nav} /></View>
    <View ref={ref => anchor("characters", ref)}>
      <Link href={props.nav.url + "#subagent-ip"} onOpen={() => props.nav.navigate("#subagent-ip")}
        label={t("design.viewCharacters")} style={{ gap: space(5) }}>
        <View style={[row(), { justifyContent: "space-between", paddingBottom: space(5) }]}>
          <LabText role="heading.panel" heading={2}>{t("brandAssets.charactersTitle")}</LabText><Glyph paths={icons.external} size={18} />
        </View>
        <View style={{ display: "grid", gridTemplateColumns: `repeat(${compact() ? 3 : 6},minmax(0,1fr))`, justifyItems: "center", alignItems: "center",
          gap: space(compact() ? 6 : 4), paddingTop: space(8), paddingBottom: space(10) }}>
          <Each of={characterIds.slice(0, 6)}>{id => <CharacterArt id={id()} size={Math.min(compact() ? 104 : 128,
            Math.max(30, galleryWidth() / (compact() ? 3 : 6) - space(4)))} />}</Each>
        </View>
      </Link>
    </View>
    <View ref={ref => anchor("usage", ref)}>
      <Disclosure label={t("brandAssets.usageTitle")} open={notes()} onChange={notes.set} triggerStyle={{ minHeight: size("control.height.md") }}>
        <View style={{ display: "grid", gridTemplateColumns: `repeat(${compact() ? 1 : medium() ? 2 : 3},minmax(0,1fr))`,
          gap: space(6), paddingBottom: space(5), paddingTop: space(3) }}>
          <Each of={resources} key={resource => resource.name}>{resource => <View style={{ gap: space(2), minWidth: 0 }}>
            <LabText role="label.md" heading={3}>{t(resource().label)}</LabText>
            <LabText role="body.xs" tone="secondary">{t(resource().description)}</LabText>
            <If when={resource().specification}>{description => <LabText role="body.xs" tone="secondary">{description()}</LabText>}</If>
            <If when={resource().name === "OpenBitFunAppIcon"}>
              <View role="group" accessibilityLabel={t("design.actualSize")} style={[row(), { alignItems: "flex-end", gap: space(3) }]}>
                <Each of={[16, 24, 32, 48, 64]}>{extent => <View style={{ gap: space(2), alignItems: "center" }}>
                  <Image src={appIcon} accessibilityElementsHidden style={{ width: extent(), height: extent() }} />
                  <LabText role="body.xs" tone="secondary">{extent()} px</LabText>
                </View>}</Each>
              </View>
            </If>
          </View>}</Each>
          <View style={{ gridColumn: "1 / -1" }}><LabText role="body.xs" tone="secondary">{t("brandAssets.motionVisibility")}</LabText></View>
        </View>
      </Disclosure>
    </View>
  </View>;
}
