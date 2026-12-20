// Isometric vector artwork ported 1:1 from `assets/figure-renderer/diagramArtwork.tsx`
// and `LayerDiagram.tsx` so native NSH figures match the pre-PR-#4066 visual design.

import { Path2D, type CanvasRenderingContext2D } from "nsh";
import type { Palette } from "../theme";

export type DrawingTone = "face" | "side" | "inset" | "accent" | "solid";

export interface DrawingPath {
  d: string;
  tone: DrawingTone;
}

interface ArtworkGroup {
  matrix?: [number, number, number, number, number, number];
  paths?: DrawingPath[];
  circles?: Array<{ cx: number; cy: number; r: number; tone: DrawingTone }>;
}

const ARTWORK: Record<string, ArtworkGroup[]> = {
  desktop: [
    {
      matrix: [1, 0.21, -0.44, 0.72, 38, 6],
      paths: [
        { tone: "side", d: "M9 65h96l7 5H16Z M105 0l7 5v65l-7-5Z" },
        { tone: "face", d: "M9 0h96v65H9Z" },
        { tone: "side", d: "M16 8h82v10H16Z" },
        { tone: "inset", d: "M16 18h82v39H16Z M38 18v39 M21 25h11m-11 7h8m-8 7h11 M45 28h35m-35 7h22m-22 7h36" },
        { tone: "accent", d: "M45 48h18v4H45Z" },
      ],
    },
    {
      matrix: [1, 0.21, -0.44, 0.72, 57, 66],
      paths: [
        { tone: "side", d: "M0 0h70v9H0Z" },
        { tone: "inset", d: "M9 4h51" },
      ],
    },
  ],
  runtime: [
    {
      matrix: [1, 0.21, -0.44, 0.72, 36, 31],
      paths: [
        { tone: "side", d: "M0 0h96v55H0Z" },
        { tone: "face", d: "M0 0h96v50H0Z" },
      ],
    },
    {
      matrix: [1, 0.21, -0.44, 0.72, 36, 20],
      paths: [
        { tone: "side", d: "M0 0h96v55H0Z" },
        { tone: "face", d: "M0 0h96v50H0Z" },
      ],
    },
    {
      matrix: [1, 0.21, -0.44, 0.72, 36, 9],
      paths: [
        { tone: "side", d: "M0 0h96v55H0Z" },
        { tone: "face", d: "M0 0h96v50H0Z" },
        { tone: "inset", d: "M15 16h24m18 0h23M15 33h24m18 0h23M26 16v17m42-17v17" },
        { tone: "accent", d: "M38 12h20v26H38Z" },
        { tone: "accent", d: "M11 13h7v7h-7z M11 30h7v7h-7z M79 13h7v7h-7z M79 30h7v7h-7z" },
      ],
    },
  ],
  artifacts: [
    {
      matrix: [1, 0.21, -0.44, 0.72, 32, 4],
      paths: [
        { tone: "side", d: "M12 69h95l5 4H17Z M107 0l5 4v69l-5-4Z" },
        { tone: "face", d: "M12 0h95v69H12Z" },
        { tone: "inset", d: "M21 11h78M21 21h31v27H21Z M57 22h42m-42 8h29m-29 8h35m-35 8h22" },
        { tone: "accent", d: "M25 31h23v13H25Z" },
      ],
    },
    {
      matrix: [1, 0.21, -0.44, 0.72, 85, 39],
      paths: [
        { tone: "side", d: "M0 46h58l4 4H4Z M58 0l4 4v46l-4-4Z" },
        { tone: "face", d: "M0 0h58v46H0Z" },
        { tone: "inset", d: "M0 10h58M10 19l5 4-5 4m11 0h15" },
        { tone: "accent", d: "M10 34h30v4H10Z" },
      ],
    },
  ],
  phone: [
    {
      matrix: [1, 0.21, -0.44, 0.72, 68, 6],
      paths: [
        { tone: "side", d: "M0 0h50v96H0Z" },
        { tone: "face", d: "M0 0h46v92H0Z" },
        { tone: "inset", d: "M7 14h32v61H7Z M17 7h12M18 84h10 M12 24h21m-21 8h16m-16 18h21m-21 8h14" },
        { tone: "accent", d: "M12 63h22v6H12Z" },
      ],
    },
  ],
  relay: [
    {
      matrix: [1, 0.21, -0.44, 0.72, 40, 17],
      paths: [
        { tone: "side", d: "M0 0h92v63H0Z" },
        { tone: "face", d: "M0 0h92v57H0Z" },
        { tone: "inset", d: "M10 16h23l11 12h10l11-12h17M10 40h23l11-12m10 0 11 12h17" },
        { tone: "accent", d: "M39 19h20v19H39Z" },
        { tone: "accent", d: "M6 12h8v8H6Z M6 36h8v8H6Z M78 12h8v8h-8Z M78 36h8v8h-8Z" },
      ],
    },
  ],
  server: [
    {
      matrix: [1, 0.21, -0.44, 0.72, 39, 13],
      paths: [
        { tone: "side", d: "M0 71h98l6 4H6Z M98 0l6 4v71l-6-4Z" },
        { tone: "face", d: "M0 0h98v71H0Z" },
        { tone: "side", d: "M8 9h82v13H8Z M8 29h82v13H8Z M8 49h82v13H8Z" },
        { tone: "inset", d: "M26 15h47M26 35h47M26 55h47" },
      ],
      circles: [
        { cx: 16, cy: 15, r: 2.5, tone: "solid" },
        { cx: 16, cy: 35, r: 2.5, tone: "solid" },
        { cx: 16, cy: 55, r: 2.5, tone: "solid" },
      ],
    },
  ],
  workspace: [
    {
      matrix: [1, 0.21, -0.44, 0.72, 40, 9],
      paths: [
        { tone: "side", d: "M0 61h105l5 5H5Z M105 11l5 5v50l-5-5Z" },
        { tone: "face", d: "M0 0h38l10 11h57v50H0Z" },
        { tone: "inset", d: "M0 20h105 M14 31h28v18H14Z M50 32h39m-39 8h27m-27 8h39" },
        { tone: "accent", d: "M20 36h17v8H20Z" },
      ],
    },
  ],
};

export function hasDiagramArtwork(icon: string): boolean {
  return Object.prototype.hasOwnProperty.call(ARTWORK, icon);
}

type CanvasContextLike = CanvasRenderingContext2D;

function paintTone(cx: CanvasContextLike, path: InstanceType<typeof Path2D>, tone: DrawingTone, p: Palette, strokeWidth: number): void {
  cx.lineWidth = strokeWidth;
  cx.lineJoin = "round";
  switch (tone) {
    case "face":
      cx.fillStyle = p.canvas;
      cx.fill(path);
      cx.strokeStyle = p.textSecondary;
      cx.stroke(path);
      break;
    case "side":
      cx.fillStyle = p.surfaceSubtle;
      cx.fill(path);
      cx.strokeStyle = p.textSecondary;
      cx.stroke(path);
      break;
    case "inset":
      cx.strokeStyle = p.borderStrong;
      cx.stroke(path);
      break;
    case "accent":
      cx.fillStyle = p.accentSoft;
      cx.fill(path);
      cx.strokeStyle = p.accent;
      cx.stroke(path);
      break;
    case "solid":
      cx.fillStyle = p.accent;
      cx.fill(path);
      break;
  }
}

/** Draws either a built-in isometric icon or custom 146x95 drawing paths onto a Canvas. */
export function drawIllustration(
  cx: CanvasContextLike,
  width: number,
  height: number,
  p: Palette,
  options: { icon?: string; drawing?: DrawingPath[] },
): void {
  if (width <= 0 || height <= 0) return;
  const scale = Math.min(width / 146, height / 95);
  const offsetX = (width - 146 * scale) / 2;
  const offsetY = (height - 95 * scale) / 2;
  const strokeWidth = 1 / Math.max(0.5, scale);

  cx.save();
  cx.translate(offsetX, offsetY);
  cx.scale(scale, scale);

  if (options.drawing && options.drawing.length > 0) {
    for (const item of options.drawing) {
      if (!item.d) continue;
      paintTone(cx, new Path2D(item.d), item.tone ?? "face", p, strokeWidth);
    }
  } else if (options.icon && ARTWORK[options.icon]) {
    for (const group of ARTWORK[options.icon]) {
      cx.save();
      if (group.matrix) {
        const [a, b, c, d, e, f] = group.matrix;
        cx.transform(a, b, c, d, e, f);
      }
      for (const item of group.paths ?? []) {
        paintTone(cx, new Path2D(item.d), item.tone, p, strokeWidth);
      }
      for (const circle of group.circles ?? []) {
        const path = new Path2D();
        path.arc(circle.cx, circle.cy, circle.r, 0, Math.PI * 2);
        paintTone(cx, path, circle.tone, p, strokeWidth);
      }
      cx.restore();
    }
  }
  cx.restore();
}

/** Draws one isometric 3D layer plate (`viewBox="0 0 156 57"`) matching `LayerDiagram.tsx`. */
export function drawLayerPlate(
  cx: CanvasContextLike,
  width: number,
  height: number,
  p: Palette,
  selected: boolean,
): void {
  if (width <= 0 || height <= 0) return;
  const scale = Math.min(width / 156, height / 57);
  const offsetX = (width - 156 * scale) / 2 + (selected ? 3 : 0);
  const offsetY = (height - 57 * scale) / 2;
  const strokeWidth = 1.1 / Math.max(0.5, scale);

  cx.save();
  cx.translate(offsetX, offsetY);
  cx.scale(scale, scale);
  cx.lineWidth = strokeWidth;
  cx.lineJoin = "round";

  const side = new Path2D("M5 30 55 47 150 23 150 29 55 53 5 37Z");
  const top = new Path2D("M5 30 100 7 150 23 55 47Z");
  const fold = new Path2D("M55 47V53");

  cx.fillStyle = selected ? p.accent : p.border;
  cx.strokeStyle = selected ? p.accent : p.borderStrong;
  cx.fill(side);
  cx.stroke(side);

  cx.fillStyle = selected ? p.accentSoft : p.surfaceSubtle;
  cx.fill(top);
  cx.stroke(top);

  cx.stroke(fold);
  cx.restore();
}
