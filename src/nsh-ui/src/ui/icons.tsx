import { Canvas, Path2D, View, type CanvasRenderingContext2D, type StyleProp, type ViewStyle } from "nsh";
import { Icon as LibraryIcon, type LibraryIconName } from "../../../../design-system/packages/nsh-ui/src/icon";
import { canonicalHarnessId, isHarnessId, type HarnessId } from "../../../shared/agent-harness/contract.generated";
import { designTokens } from "../generated/designTokens";
import { isLightAppearance, palette, radii, resolvedScheme } from "../theme";

export type IconName = LibraryIconName;
export { isLibraryIconName as isIconName } from "../../../../design-system/packages/nsh-ui/src/icon";

export interface IconProps {
  name: IconName;
  size?: number;
  color?: string;
  strokeWidth?: number;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}

export function agentModeIcon(id: string): HarnessId | "agent" | "user" {
  if (id.trim().toLowerCase().startsWith("acp:")) return "agent";
  return canonicalHarnessId(id) ?? "user";
}

export function Icon(props: IconProps) {
  const ink = () => isHarnessId(props.name)
    ? designTokens[resolvedScheme()].harness[props.name]
    : props.color ?? palette().textSecondary;
  return <LibraryIcon name={props.name} size={props.size ?? 18} tint={ink()} strokeWidth={props.strokeWidth}
    testID={props.testID} style={props.style} />;
}

function fillCircle(cx: CanvasRenderingContext2D, x: number, y: number, radius: number): void {
  cx.beginPath();
  cx.arc(x, y, radius, 0, Math.PI * 2);
  cx.fill();
}

export type BotVariant = "grok" | "muse" | "amber" | "mint" | "violet";

const BOT_VARIANTS: ReadonlyArray<BotVariant> = ["grok", "muse", "amber", "mint", "violet"];

function pickVariant(seed?: string, explicit?: BotVariant): BotVariant {
  if (explicit) return explicit;
  const text = (seed ?? "").trim();
  if (!text) return "grok";
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return BOT_VARIANTS[hash % BOT_VARIANTS.length] ?? "grok";
}

function characterStatusColor(status: string): string {
  const key = status.trim().toLowerCase();
  if (key === "online" || key === "ready" || key === "active") return palette().success;
  if (key === "running" || key === "busy" || key === "working") return palette().accent;
  // Idle is a neutral state, never a warning (visual spec §2.4).
  if (key === "approval" || key === "warning" || key === "waiting") {
    return palette().warning;
  }
  if (key === "failed" || key === "error") return palette().danger;
  return palette().textMuted;
}

function drawPillEye(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  color: string,
  withCatchlight = true,
): void {
  cx.fillStyle = color;
  cx.beginPath();
  cx.roundRect(x - w / 2, y - h / 2, w, h, w / 2);
  cx.fill();
  if (withCatchlight) {
    cx.fillStyle = "rgba(255, 255, 255, 0.78)";
    fillCircle(cx, x - w * 0.16, y - h * 0.24, Math.max(0.42, w * 0.2));
  }
}

function drawAmbientHalo(
  cx: CanvasRenderingContext2D,
  glowRgb: string,
): void {
  const light = isLightAppearance();
  // Soft atmospheric halo that integrates the companion into Dark & Light canvases
  // so the sculptural orb never floats like an ungrounded sticker.
  const halo = cx.createRadialGradient(12, 12, 5.2, 12, 12, 11.8);
  halo.addColorStop(0, `rgba(${glowRgb}, ${light ? 0.14 : 0.22})`);
  halo.addColorStop(0.62, `rgba(${glowRgb}, ${light ? 0.05 : 0.08})`);
  halo.addColorStop(1, `rgba(${glowRgb}, 0)`);
  cx.fillStyle = halo;
  fillCircle(cx, 12, 12, 11.8);

  // Delicate architectural medallion saucer & rim ring.
  cx.fillStyle = light ? "rgba(15, 23, 42, 0.032)" : "rgba(255, 255, 255, 0.042)";
  fillCircle(cx, 12, 12, 10.65);

  cx.beginPath();
  cx.arc(12, 12, 10.65, 0, Math.PI * 2);
  cx.strokeStyle = light ? "rgba(15, 23, 42, 0.085)" : "rgba(255, 255, 255, 0.11)";
  cx.lineWidth = 0.55;
  cx.stroke();
}

function fillShadedOrb(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  hi: string,
  mid: string,
  lo: string,
  rimColor: string,
): void {
  // Soft contact grounding shadow beneath the sculptural orb.
  cx.fillStyle = isLightAppearance() ? "rgba(15, 23, 42, 0.10)" : "rgba(0, 0, 0, 0.36)";
  cx.beginPath();
  cx.ellipse(x, y + r * 0.9, r * 0.64, r * 0.15, 0, 0, Math.PI * 2);
  cx.fill();

  const grad = cx.createRadialGradient(x - r * 0.28, y - r * 0.34, r * 0.1, x, y, r);
  grad.addColorStop(0, hi);
  grad.addColorStop(0.62, mid);
  grad.addColorStop(1, lo);
  cx.fillStyle = grad;
  cx.beginPath();
  cx.arc(x, y, r, 0, Math.PI * 2);
  cx.fill();

  // Crisp architectural rim bevel so the orb holds clean edge definition on both Light & Dark canvases.
  cx.beginPath();
  cx.arc(x, y, r - 0.3, 0, Math.PI * 2);
  cx.strokeStyle = rimColor;
  cx.lineWidth = 0.6;
  cx.stroke();

  // Delicate top specular arc
  cx.fillStyle = isLightAppearance() ? "rgba(255, 255, 255, 0.48)" : "rgba(255, 255, 255, 0.32)";
  cx.beginPath();
  cx.ellipse(x - r * 0.12, y - r * 0.56, r * 0.38, r * 0.14, -0.18, 0, Math.PI * 2);
  cx.fill();
}

function drawCharacterFace(cx: CanvasRenderingContext2D, variant: BotVariant): void {
  const light = isLightAppearance();

  if (variant === "grok") {
    drawAmbientHalo(cx, light ? "59, 130, 246" : "147, 197, 253");
    fillShadedOrb(
      cx,
      12,
      11.8,
      8.2,
      light ? "#ffffff" : "#eef2f8",
      light ? "#f0f3f9" : "#d6dfec",
      light ? "#d2dbe7" : "#adb9cc",
      light ? "rgba(15, 23, 42, 0.14)" : "rgba(255, 255, 255, 0.28)",
    );

    // Sculpted obsidian visor with vertical glass gradient.
    const visorGrad = cx.createLinearGradient(12, 8.6, 12, 14.8);
    visorGrad.addColorStop(0, "#242936");
    visorGrad.addColorStop(0.55, "#141720");
    visorGrad.addColorStop(1, "#0d1017");
    cx.fillStyle = visorGrad;
    cx.beginPath();
    cx.roundRect(6.4, 8.6, 11.2, 6.1, 3.05);
    cx.fill();

    // Subtle inner visor optical rim & upper glass reflection.
    cx.strokeStyle = "rgba(255, 255, 255, 0.16)";
    cx.lineWidth = 0.48;
    cx.beginPath();
    cx.roundRect(6.7, 8.9, 10.6, 5.5, 2.75);
    cx.stroke();

    cx.fillStyle = "rgba(255, 255, 255, 0.08)";
    cx.beginPath();
    cx.roundRect(7.4, 9.2, 9.2, 1.55, 0.8);
    cx.fill();

    // Soft ambient halo behind companion eyes for optical depth.
    const leftGlow = cx.createRadialGradient(9.8, 11.65, 0.2, 9.8, 11.65, 2.1);
    leftGlow.addColorStop(0, "rgba(147, 197, 253, 0.34)");
    leftGlow.addColorStop(1, "rgba(147, 197, 253, 0)");
    cx.fillStyle = leftGlow;
    fillCircle(cx, 9.8, 11.65, 2.1);

    const rightGlow = cx.createRadialGradient(14.2, 11.65, 0.2, 14.2, 11.65, 2.1);
    rightGlow.addColorStop(0, "rgba(147, 197, 253, 0.34)");
    rightGlow.addColorStop(1, "rgba(147, 197, 253, 0)");
    cx.fillStyle = rightGlow;
    fillCircle(cx, 14.2, 11.65, 2.1);

    // Crisp luminous pill eyes inside visor.
    drawPillEye(cx, 9.8, 11.65, 1.7, 2.8, "#f0f6ff", true);
    drawPillEye(cx, 14.2, 11.65, 1.7, 2.8, "#f0f6ff", true);

    // Minimal understated smile curve below visor.
    cx.strokeStyle = "rgba(24, 24, 30, 0.32)";
    cx.lineWidth = 0.75;
    cx.lineCap = "round";
    cx.stroke(new Path2D("M10.6 16.5 Q12.0 17.3 13.4 16.5"));
    return;
  }

  if (variant === "amber") {
    drawAmbientHalo(cx, "245, 158, 11");
    fillShadedOrb(
      cx,
      12,
      12.9,
      7.7,
      "#ff9d5c",
      "#eb7131",
      "#be4b16",
      "rgba(255, 196, 150, 0.28)",
    );

    cx.strokeStyle = "#3f6a34";
    cx.lineWidth = 1.45;
    cx.lineCap = "round";
    cx.stroke(new Path2D("M12 5.3 C12.4 3.7 13.8 3.0 15.2 3.4"));
    cx.fillStyle = "#5ba048";
    cx.beginPath();
    cx.ellipse(14.8, 3.6, 1.9, 1.0, -0.35, 0, Math.PI * 2);
    cx.fill();

    cx.save();
    cx.translate(9.6, 12.5);
    cx.rotate(0.2);
    drawPillEye(cx, 0, 0, 1.9, 3.5, "#1c120d");
    cx.restore();

    cx.save();
    cx.translate(14.4, 12.5);
    cx.rotate(-0.2);
    drawPillEye(cx, 0, 0, 1.9, 3.5, "#1c120d");
    cx.restore();
    return;
  }

  if (variant === "muse") {
    drawAmbientHalo(cx, "244, 114, 182");
    fillShadedOrb(
      cx,
      12,
      13.1,
      7.4,
      "#fce3d4",
      "#f2cdba",
      "#dba78f",
      "rgba(201, 74, 74, 0.24)",
    );

    cx.fillStyle = "rgba(214, 108, 98, 0.34)";
    fillCircle(cx, 8.0, 14.5, 1.2);
    fillCircle(cx, 16.0, 14.5, 1.2);

    drawPillEye(cx, 9.9, 13.0, 1.85, 3.2, "#1f1918");
    drawPillEye(cx, 14.1, 13.0, 1.85, 3.2, "#1f1918");

    const capGrad = cx.createLinearGradient(5, 4.2, 19, 11.4);
    capGrad.addColorStop(0, "#df5c5c");
    capGrad.addColorStop(1, "#a93535");
    cx.fillStyle = capGrad;
    cx.fill(
      new Path2D(
        "M4.6 11.4 C5.0 6.0 8.4 4.1 12.2 4.2 C16.2 4.3 19.1 6.8 19.3 11.2 C16.3 9.4 7.8 9.4 4.6 11.4 Z",
      ),
    );
    fillCircle(cx, 12.2, 3.9, 1.2);
    return;
  }

  if (variant === "mint") {
    drawAmbientHalo(cx, "52, 211, 153");
    fillShadedOrb(
      cx,
      12,
      12.0,
      8.2,
      "#86dfc0",
      "#4db894",
      "#2d8c6e",
      "rgba(134, 223, 192, 0.30)",
    );
    drawPillEye(cx, 9.8, 11.6, 1.95, 3.6, "#12211b");
    drawPillEye(cx, 14.2, 11.6, 1.95, 3.6, "#12211b");
    cx.strokeStyle = "rgba(18, 33, 27, 0.48)";
    cx.lineWidth = 0.85;
    cx.lineCap = "round";
    cx.stroke(new Path2D("M10.5 15.4 Q12.0 16.3 13.5 15.4"));
    return;
  }

  drawAmbientHalo(cx, "167, 139, 250");
  fillShadedOrb(
    cx,
    12,
    12.0,
    8.2,
    "#b3a1f7",
    "#856fe0",
    "#5d47b5",
    "rgba(179, 161, 247, 0.30)",
  );
  drawPillEye(cx, 9.8, 11.5, 1.95, 3.5, "#161226");
  drawPillEye(cx, 14.2, 11.5, 1.95, 3.5, "#161226");
  cx.strokeStyle = "rgba(22, 18, 38, 0.45)";
  cx.lineWidth = 0.85;
  cx.lineCap = "round";
  cx.stroke(new Path2D("M10.5 15.4 Q12.0 16.3 13.5 15.4"));
}

export interface BotCharacterProps {
  seed?: string;
  variant?: BotVariant;
  size?: number;
  status?: string;
  /** Cutout ring color around the status badge; defaults to `palette().canvas` (safe on Monochrome). */
  ringColor?: string;
}

export function BotCharacter(props: BotCharacterProps) {
  return (
    <View
      style={{
        position: "relative",
        width: props.size ?? 34,
        height: props.size ?? 34,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Canvas
        style={{
          width: props.size ?? 34,
          height: props.size ?? 34,
          flexShrink: 0,
          pointerEvents: "none",
        }}
        draw={(cx, size) => {
          if (size.width <= 0 || size.height <= 0) return;
          cx.save();
          cx.scale(size.width / 24, size.height / 24);
          drawCharacterFace(cx, pickVariant(props.seed, props.variant));
          cx.restore();
        }}
      />
      <If when={(props.status ?? "").trim()}>
        {status => (
          <View
            style={{
              position: "absolute",
              right: -1,
              bottom: -1,
              width: Math.max(8, Math.round((props.size ?? 34) * 0.26)),
              height: Math.max(8, Math.round((props.size ?? 34) * 0.26)),
              borderRadius: radii.pill,
              borderWidth: 2,
              borderColor: props.ringColor ?? palette().canvas,
              backgroundColor: characterStatusColor(status()),
            }}
          />
        )}
      </If>
    </View>
  );
}
