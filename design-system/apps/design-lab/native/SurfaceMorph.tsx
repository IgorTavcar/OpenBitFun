import type { GlyphArtwork } from "@openbitfun/nsh-ui";
import { cleanup, computed, createAnimatedValue, effect, Image, lifecycle, reduceMotion, signal, untracked, View, windowSize, type ViewRef } from "nsh";
import { Glyph, KeyHint, StatusPill, token } from "@openbitfun/nsh-ui";
import brandMark from "./.nsh/lab-mark.png";
import type { LabTranslate } from "../src/nativeLabContract";
import { icons, LabText, size, space } from "./chrome";

const devices = ["web", "phone", "watch", "glasses"] as const;
type Device = typeof devices[number];
const hold: Record<Device, number> = { web: 3800, phone: 2400, watch: 2200, glasses: 2600 };
const wave = [26, 58, 40, 82, 100, 62, 36, 88, 54, 28];
const microphone = ["M9 9V4a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0Zm-4 0a7 7 0 0 0 14 0m-7 7v5m-4 0h8"];
const plus = ["M12 5v14M5 12h14"];
const send = ["m5 12 7-7 7 7m-7-7v14"];
const folder = ["M3 6h6l2 2h10v11H3z"];
const mobile = () => windowSize().width <= 860;
const row = () => ({ flexDirection: "row" as const, alignItems: "center" as const, gap: space(2) });
const raise = () => token("color.surface.raised");

function PreviewMark(props: { size: number }) {
  return <Image src={brandMark} accessibilityElementsHidden style={{ width: props.size, height: props.size,
    tintColor: token("color.content.primary"), flexShrink: 0 }} />;
}

function PreviewIcon(props: { paths: GlyphArtwork; main?: boolean; plate?: boolean }) {
  return <View style={{ alignItems: "center", justifyContent: "center", width: 30, height: 30, borderRadius: size("radius.pill"),
    backgroundColor: props.main ? token("color.action.primary.background") : props.plate ? token("color.surface.subtle") : "transparent" }}>
    <Glyph paths={props.paths} size={16} color={token(props.main ? "color.action.primary.content" : "color.content.secondary")} />
  </View>;
}

const navigation = [
  { label: "design.homePreview.assistant", paths: icons.spark }, { label: "design.homePreview.taskBoard", paths: icons.tabs },
  { label: "design.homePreview.miniApp", paths: icons.blocks }, { label: "design.homePreview.extensions", paths: icons.layers },
] as const;

function PreviewSidebar(props: { t: LabTranslate }) {
  const t = props.t;
  const sessions = () => [
    { name: "Claw", paths: icons.bot }, { name: "New Claw Session", child: true },
    { name: "OpenBitFun", paths: folder }, { name: "New Code Session", child: true },
    { name: t("design.homePreview.welcome"), child: true, active: true }, { name: t("design.homePreview.showMore"), count: "+14" },
    { name: "root", paths: icons.terminal, address: "38.47.103.247" }, { name: "New Code Session", child: true },
    { name: "relay-server account", child: true }, { name: t("design.homePreview.showMore"), count: "+10" },
  ];
  return <View style={{ flexShrink: 0, width: size("layout.navigationPanel.inlineSize"), paddingHorizontal: space(2), paddingVertical: space(2), gap: space(2) }}>
    <View style={row()}>
      <View style={[row(), { flex: 1, minWidth: 0, paddingHorizontal: space(2), height: size("control.height.sm"),
        backgroundColor: token("color.field.background"), borderRadius: size("radius.md") }]}>
        <Glyph paths={icons.search} size={14} tone="muted" /><LabText role="body.xs" tone="secondary" lines={1}>{t("design.homePreview.search")}</LabText><KeyHint label="⌘ K" />
      </View>
      <PreviewIcon paths={plus} plate />
    </View>
    <View style={{ flex: 1, minHeight: 0, overflow: "hidden", gap: space(1) }}>
      <Each of={navigation}>{item => <View style={[row(), { minHeight: 24, paddingHorizontal: space(2) }]}>
        <Glyph paths={item().paths} size={14} tone="secondary" /><LabText role="body.xs" tone="secondary">{t(item().label)}</LabText>
      </View>}</Each>
      <View style={{ paddingHorizontal: space(2), paddingTop: space(3) }}><LabText role="body.xs" tone="muted" strong>{t("design.homePreview.sessions")}</LabText></View>
      <Each of={sessions()}>{item => <View style={[row(), { minHeight: 24, paddingLeft: space(item().child ? 6 : 2), paddingRight: space(2),
        borderRadius: size("radius.md"), backgroundColor: item().active ? token("color.selection.surface") : "transparent" }]}>
        <If when={item().paths}>{paths => <Glyph paths={paths()} size={13} tone="secondary" />}</If>
        <View style={{ flex: 1, minWidth: 0 }}><LabText role="body.xs" tone={item().active ? undefined : "secondary"} lines={1}>{item().name}</LabText></View>
        <If when={item().count}>{count => <StatusPill label={count()} />}</If>
        <If when={item().address}>{address => <StatusPill tone="success" label={address()} />}</If>
      </View>}</Each>
    </View>
    <View style={[row(), { justifyContent: "space-between", paddingHorizontal: space(2) }]}>
      <View style={row()}><Glyph paths={icons.window} size={14} tone="muted" /><LabText role="label.sm" tone="secondary">MacBook-Air</LabText></View>
      <PreviewIcon paths={icons.settings} />
    </View>
  </View>;
}

function ComposerPicture(props: { t: LabTranslate; small?: boolean }) {
  const t = props.t;
  return <View style={{ gap: space(2), width: "100%", maxWidth: 760, borderWidth: size("border.width.default"),
    borderColor: token("color.border.subtle"), backgroundColor: raise(), borderRadius: size("radius.xl"), padding: space(3) }}>
    <If when={!props.small}>
      <View style={[row(), { flexWrap: "wrap", justifyContent: "space-between", paddingBottom: space(2) }]}>
        <LabText role="body.xs" tone="secondary" lines={1}>{t("design.homePreview.contextMachine")}  ⌄  ·  OpenBitFun  ⌄  ·  1.0.0-explore  ·  {t("design.homePreview.contextWorkspace")}</LabText>
        <StatusPill tone="success" label={t("design.homePreview.contextAsk")} />
      </View>
    </If>
    <LabText role="body.sm" tone="muted" lines={props.small ? 1 : 2}>{t("design.homePreview.composerPlaceholder")}</LabText>
    <View style={[row(), { justifyContent: "space-between" }]}>
      <View style={row()}><Glyph paths={plus} size={14} tone="secondary" />
        <If when={!props.small}><LabText role="label.sm" tone="secondary">{t("design.homePreview.mode")}</LabText></If></View>
      <View style={row()}>
        <If when={!props.small}><LabText role="label.sm" tone="secondary">deepseek-v4-pro high</LabText><PreviewIcon paths={microphone} plate /></If>
        <PreviewIcon paths={send} main />
      </View>
    </View>
  </View>;
}

function DesktopPicture(props: { t: LabTranslate }) {
  const t = props.t;
  return <View style={{ flexDirection: "row", height: "100%", minWidth: 0 }}>
    <If when={!mobile()}><PreviewSidebar t={t} /></If>
    <View style={{ flex: 1, minWidth: 0, padding: space(3), backgroundColor: token("color.surface.panel") }}>
      <View style={[row(), { alignItems: "center", paddingHorizontal: space(1) }]}>
        <View style={{ borderRadius: size("radius.pill"), paddingHorizontal: space(3), paddingVertical: space(1), backgroundColor: token("color.selection.surface") }}>
          <LabText role="label.sm">{t("design.homePreview.welcome")}</LabText>
        </View>
        <LabText role="label.sm" tone="secondary">{t("design.homePreview.settings")}</LabText>
      </View>
      <View style={{ flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center", gap: space(3), paddingHorizontal: space(4) }}>
        <PreviewMark size={48} /><LabText role="display.sm" strong>{t("design.homePreview.greeting")}</LabText>
        <LabText role="body.md" tone="secondary">{t("design.homePreview.support")}</LabText>
      </View>
      <View style={{ alignItems: "center", paddingHorizontal: space(mobile() ? 2 : 6), paddingBottom: space(3) }}><ComposerPicture t={t} /></View>
    </View>
  </View>;
}

function PhonePicture(props: { t: LabTranslate }) {
  const t = props.t;
  return <View style={{ height: "100%", gap: space(3), padding: space(4) }}>
    <View style={[row(), { paddingBottom: space(3), borderBottomWidth: 1, borderColor: token("color.border.subtle") }]}>
      <PreviewMark size={22} /><View><LabText role="label.md" strong>{t("design.homePreview.assistant")}</LabText><LabText role="body.xs" tone="muted">Claw</LabText></View>
    </View>
    <View style={{ flex: 1, minHeight: 0, gap: space(3) }}>
      <View style={{ padding: space(3), backgroundColor: token("color.selection.surface"), borderRadius: size("radius.lg"), alignSelf: "flex-end", maxWidth: "90%" }}>
        <LabText role="body.sm">{t("design.homePreview.composerPlaceholder")}</LabText>
      </View>
      <LabText role="body.sm" tone="secondary">{t("design.homePreview.support")}</LabText>
    </View>
    <ComposerPicture t={t} small />
    <View style={[row(), { justifyContent: "space-around" }]}>
      <Each of={navigation.slice(0, 3)}>{item => <View style={{ alignItems: "center", gap: space(1) }}>
        <Glyph paths={item().paths} size={16} /><LabText role="body.xs">{t(item().label)}</LabText>
      </View>}</Each>
    </View>
  </View>;
}

function WatchPicture() {
  return <View style={{ height: "100%", gap: space(4), alignItems: "center", justifyContent: "center" }}>
    <View style={{ position: "absolute", top: space(3), bottom: space(3), left: space(3), right: space(3), borderWidth: 1,
      borderRadius: size("radius.pill"), borderColor: token("color.border.subtle") }} />
    <PreviewMark size={28} />
    <View style={[row(), { height: space(12), gap: space(1) / 2 }]}>
      <Each of={wave}>{height => <View style={{ width: 3, height: `${height()}%`, borderRadius: size("radius.pill"), backgroundColor: token("color.content.muted") }} />}</Each>
    </View>
    <PreviewIcon paths={microphone} plate />
  </View>;
}

function GlassesPicture(props: { t: LabTranslate }) {
  return <View style={{ height: "100%", justifyContent: "center", alignItems: "center", padding: space(5), backgroundColor: token("color.surface.subtle") }}>
    <View style={[row(), { width: "100%", maxWidth: 570, padding: space(3), borderRadius: size("radius.pill"), backgroundColor: raise() }]}>
      <PreviewMark size={18} /><View style={{ flex: 1, minWidth: 0 }}><LabText role="body.sm" lines={1}>{props.t("design.homePreview.composerPlaceholder")}</LabText></View>
      <StatusPill tone="success" label={props.t("design.homePreview.contextAsk")} /><Glyph paths={microphone} size={15} tone="secondary" />
    </View>
  </View>;
}

export function SurfaceMorph(props: { t: LabTranslate; scrollTop: number }) {
  const active = signal<Device>("web");
  const stageWidth = signal(0);
  const stageTop = signal(0);
  const stageHeight = () => Math.max(380, Math.min(560, windowSize().height - 552));
  const geometry = signal({ width: 0, height: 0 });
  const radius = signal(0);
  const opacity = { web: createAnimatedValue(1), phone: createAnimatedValue(0), watch: createAnimatedValue(0), glasses: createAnimatedValue(0) };
  const timing = () => size("motion.duration.lazy") * (token("motion.duration.lazy").endsWith("ms") ? 1 : 1000);
  let stage: ViewRef | null = null;
  let frame: ViewRef | null = null;
  let previous: Device | undefined;
  const onScreen = computed(() => stageTop() - props.scrollTop < windowSize().height && stageTop() + stageHeight() >= props.scrollTop);

  function measure() {
    const scrollTop = props.scrollTop;
    void stage?.measure().then(bounds => { if (bounds) stageTop.set(bounds.pagePosition.y + scrollTop); });
  }

  effect(() => {
    const device = active();
    if (!onScreen() || lifecycle() === "background" || reduceMotion()) return;
    const timer = setTimeout(() => active.set(devices[(devices.indexOf(device) + 1) % devices.length]), hold[device]);
    cleanup(() => clearTimeout(timer));
  });

  effect(() => {
    const device = active();
    const box = stageWidth();
    const extent = stageHeight();
    const watch = Math.min(box, extent, 276);
    const w = device === "web" ? Math.min(1120, box) : device === "phone" ? Math.min(300, box) : device === "watch" ? watch : Math.min(780, box);
    const h = device === "watch" ? watch : device === "glasses" ? Math.min(168, extent) : extent;
    const r = device === "watch" ? watch / 2 : size(device === "web" ? "radius.lg" : device === "phone" ? "radius.4xl" : "radius.3xl");
    const changed = previous !== undefined && previous !== device;
    previous = device;
    if (!changed || reduceMotion()) { geometry.set({ width: w, height: h }); radius.set(r); return; }
    const options = { duration: timing(), easing: "easeInOut" as const };
    frame?.animateLayout({ duration: options.duration, type: "easeInEaseOut" });
    geometry.set({ width: w, height: h });
    const from = untracked(radius);
    const start = Date.now();
    let tick: number;
    function roundCorners() {
      const t = Math.min(1, (Date.now() - start) / options.duration);
      radius.set(from + (r - from) * t * t * (3 - 2 * t));
      if (t < 1) tick = requestAnimationFrame(roundCorners);
    }
    tick = requestAnimationFrame(roundCorners);
    cleanup(() => cancelAnimationFrame(tick));
    for (const surface of devices) void opacity[surface].timing(surface === device ? 1 : 0, {
      duration: 400, delay: surface === device ? 400 : 0, easing: "linear",
    });
  });
  cleanup(() => { for (const surface of devices) void opacity[surface].stop(); });

  return <View ref={ref => { stage = ref; }} onLayout={event => { stageWidth.set(event.bounds.size.width); measure(); }} testID="product-surface-morph"
    accessibilityElementsHidden style={{ pointerEvents: "none", height: stageHeight(), minWidth: 0, alignItems: "center", justifyContent: "center" }}>
    <View ref={ref => { frame = ref; }} style={{ ...geometry(), borderRadius: radius(), overflow: "hidden", borderWidth: size("border.width.default"), borderColor: token("color.border.subtle"),
      backgroundColor: token("color.surface.canvas") }}>
      <View style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: Math.min(1120, stageWidth()), opacity: opacity.web }}><DesktopPicture t={props.t} /></View>
      <View style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: Math.min(300, stageWidth()), opacity: opacity.phone }}><PhonePicture t={props.t} /></View>
      <View style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: Math.min(276, stageWidth()), opacity: opacity.watch }}><WatchPicture /></View>
      <View style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, opacity: opacity.glasses }}><GlassesPicture t={props.t} /></View>
    </View>
  </View>;
}
