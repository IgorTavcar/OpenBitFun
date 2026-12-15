import { Canvas, cleanup, createAnimatedValue, effect, lifecycle, Path2D, reduceMotion } from "nsh";
import { contours, FLOW_CYCLE_MS, FLOW_LAYERS, FLOW_STRAND_CYCLE_MS, FLOW_STRAND_STAGGER_MS, strandOpacity,
  STRAND_LIGHT_PEAK, STRAND_LIT_WIDTH, STRAND_REST_WIDTH } from "../../ui/src/brand/brandFlowGeometry";
import { BASE_SVG_VIEWBOX, LOGO_PATH } from "../../ui/src/brand/VoiceParticleLogo/voiceLogoGeometry";
import { SILENT_VOICE_AUDIO, VoiceParticleAudioState, type VoiceParticleAudioReader } from "../../ui/src/brand/VoiceParticleLogo/voiceParticleDynamics";

export function FlowMark(props: { size: number; ink: string; active?: boolean }) {
  const sweep = createAnimatedValue(0);
  const wave = createAnimatedValue(0);
  const strands = contours.map((_, index) => {
    const time = wave.add(index * FLOW_STRAND_STAGGER_MS / FLOW_STRAND_CYCLE_MS).mod(1);
    const base = strandOpacity(index);
    return { width: time.interpolate({ inputRange: [0, 0.5, 1], outputRange: [STRAND_REST_WIDTH, STRAND_LIT_WIDTH, STRAND_REST_WIDTH], easing: "linear" }),
      opacity: time.interpolate({ inputRange: [0, 0.5, 1], outputRange: [base, Math.min(1, base * STRAND_LIGHT_PEAK), base], easing: "linear" }) };
  });
  effect(() => {
    sweep.set(0);
    wave.set(0);
    if (!props.active || reduceMotion() || lifecycle() === "background") return;
    void sweep.keyframes([0, 1], { duration: FLOW_CYCLE_MS, iterations: "infinite", easing: "linear" });
    void wave.keyframes([0, 1], { duration: FLOW_STRAND_CYCLE_MS, iterations: "infinite", easing: "linear" });
  });
  cleanup(() => { void sweep.stop(); void wave.stop(); });
  return <Canvas accessibilityElementsHidden style={{ width: props.size, height: props.size, flexShrink: 0 }} draw={(ctx, size) => {
    const scale = Math.min(size.width, size.height) / 256;
    ctx.translate((size.width - 256 * scale) / 2, (size.height - 256 * scale) / 2);
    ctx.scale(scale, scale);
    ctx.strokeStyle = props.ink;
    for (const [index, raw] of contours.entries()) {
      const path = flowPaths[index] ?? (flowPaths[index] = new Path2D(raw));
      const viewBoxPct = contourLengths[index] / 100;
      const strand = strands[index];
      ctx.setLineDash([]);
      ctx.lineWidth = props.active ? strand.width : STRAND_REST_WIDTH;
      ctx.globalAlpha = props.active ? strand.opacity : strandOpacity(index);
      ctx.stroke(path);
      ctx.lineWidth = STRAND_REST_WIDTH;
      const start = -index * 3 * viewBoxPct;
      ctx.lineDashOffset = props.active ? sweep.mul(-100 * viewBoxPct).add(start) : start;
      for (const layer of FLOW_LAYERS) {
        const tail = layer.length * viewBoxPct / 2;
        ctx.globalAlpha = layer.opacity;
        ctx.setLineDash([tail, (100 - layer.length) * viewBoxPct, tail, 0]);
        ctx.stroke(path);
      }
    }
  }} />;
}

const flowPaths: Path2D[] = [];
const contourLengths = contours.map((_, index) => (79 + 23 * index / (contours.length - 1)) * 5.88);

type Point = readonly [x: number, y: number];

function voicePolygons() {
  const polygons: Point[][] = [];
  for (const contour of LOGO_PATH.split("Z").filter(Boolean)) {
    const points: Point[] = [];
    for (const [, command, values] of contour.matchAll(/([MCVLH])([^MCVLH]+)/gu)) {
      const numbers = values.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/giu)?.map(Number) ?? [];
      if ((command === "M" || command === "L") && numbers.length === 2) {
        points.push([numbers[0], numbers[1]]);
        continue;
      }
      const [startX, startY] = points.at(-1) ?? [0, 0];
      if (command === "V" && numbers.length === 1) { points.push([startX, numbers[0]]); continue; }
      if (command === "H" && numbers.length === 1) { points.push([numbers[0], startY]); continue; }
      if (command !== "C" || numbers.length !== 6) throw new Error("Unexpected voice logo contour");
      const [c1x, c1y, c2x, c2y, endX, endY] = numbers;
      for (let step = 1; step <= 12; step++) {
        const t = step / 12;
        const s = 1 - t;
        points.push([s ** 3 * startX + 3 * s ** 2 * t * c1x + 3 * s * t ** 2 * c2x + t ** 3 * endX,
          s ** 3 * startY + 3 * s ** 2 * t * c1y + 3 * s * t ** 2 * c2y + t ** 3 * endY]);
      }
    }
    polygons.push(points);
  }
  return polygons;
}

function scanline(polygon: readonly Point[], y: number) {
  const crossings: number[] = [];
  for (let i = 0; i < polygon.length; i++) {
    const [ax, ay] = polygon[i];
    const [bx, by] = polygon[(i + 1) % polygon.length];
    if ((ay > y) !== (by > y)) crossings.push(ax + (y - ay) * (bx - ax) / (by - ay));
  }
  return crossings.sort((a, b) => a - b);
}

let voicePoints: Path2D[] | undefined;
function particlePaths() {
  if (voicePoints) return voicePoints;
  let seed = 1941;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const layers = Array.from({ length: 12 }, () => new Path2D());
  const [outer, inner] = voicePolygons();
  for (let y = 4; y < BASE_SVG_VIEWBOX.height - 4; y += 6) {
    const [start, end] = scanline(outer, y);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const [innerStart = 0, innerEnd = 0] = scanline(inner, y);
    for (let x = start + 3; x < end - 3; x += 6) {
      if ((x > innerStart && x < innerEnd && random() > 0.08) || random() > 0.82) continue;
      const layer = layers[Math.floor(random() * layers.length)];
      const px = x + random() * 5 - 2.5;
      const py = y + random() * 5 - 2.5;
      const radius = 0.55 + random() ** 2 * 2.6;
      layer.moveTo(px + radius, py);
      layer.arc(px, py, radius, 0, Math.PI * 2);
    }
  }
  voicePoints = layers;
  return voicePoints;
}

export function VoiceParticleMark(props: { size: number; ink: string; active?: boolean; readAudio?: VoiceParticleAudioReader; formation?: number }) {
  const shift = createAnimatedValue(0);
  const formation = createAnimatedValue(Math.max(0, Math.min(1, props.formation ?? 1)));
  const voice = createAnimatedValue(0);
  const audio = new VoiceParticleAudioState();
  const layers = Array.from({ length: 12 }, (_, index) => {
    const amount = shift.add(index / 12).mod(1);
    return {
      x: amount.interpolate({ inputRange: [0, 0.25, 0.5, 0.75, 1], outputRange: [0, 3, 0, -3, 0], easing: "linear" }),
      y: amount.interpolate({ inputRange: [0, 0.25, 0.5, 0.75, 1], outputRange: [2, 0, -2, 0, 2], easing: "linear" }),
      opacity: amount.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.66, 0.92, 0.66], easing: "linear" }),
    };
  });
  effect(() => {
    shift.set(0);
    if (props.active && !reduceMotion() && lifecycle() !== "background") {
      void shift.keyframes([0, 1], { duration: 3500, iterations: "infinite", easing: "linear" });
    }
  });
  effect(() => {
    const amount = Math.max(0, Math.min(1, props.formation ?? 1));
    if (reduceMotion()) formation.set(amount);
    else void formation.timing(amount, { duration: 300, easing: "linear" });
  });
  effect(() => {
    if (!props.active || !props.readAudio || reduceMotion() || lifecycle() === "background") { voice.set(0); return; }
    const timer = setInterval(() => {
      const level = audio.update(props.readAudio?.() ?? SILENT_VOICE_AUDIO, performance.now());
      voice.set(Math.min(1, Math.max(0, level.base, level.ai)));
    }, 50);
    cleanup(() => clearInterval(timer));
  });
  cleanup(() => { void shift.stop(); void formation.stop(); });
  return <Canvas accessibilityElementsHidden style={{ width: props.size, height: props.size, flexShrink: 0 }} draw={(ctx, size) => {
    const scale = Math.min(size.width, size.height) * 0.775 / BASE_SVG_VIEWBOX.height;
    ctx.translate((size.width - BASE_SVG_VIEWBOX.width * scale) / 2, (size.height - BASE_SVG_VIEWBOX.height * scale) / 2);
    ctx.scale(scale, scale);
    ctx.fillStyle = props.ink;
    ctx.globalAlpha = formation.mul(-1).add(1);
    ctx.fill(solidVoiceMark ?? (solidVoiceMark = new Path2D(LOGO_PATH)), "evenodd");
    for (const [index, path] of particlePaths().entries()) {
      const layer = layers[index];
      ctx.save();
      if (props.active) ctx.translate(layer.x.mul(voice.mul(5).add(1)), layer.y.mul(voice.mul(5).add(1)));
      ctx.globalAlpha = formation.mul(props.active ? layer.opacity : 0.75);
      ctx.fill(path);
      ctx.restore();
    }
  }} />;
}
let solidVoiceMark: Path2D | undefined;
