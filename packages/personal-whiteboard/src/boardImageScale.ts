/** Longest edge vision models keep without downscaling again, and a pixel budget for square regions. */
const SELECTION_IMAGE_EDGE = 2048;
const SELECTION_IMAGE_PIXELS = 4_000_000;
/** Below this scale, 16 px canvas text renders under 8 px and handwriting is often unreadable. */
export const SELECTION_IMAGE_LEGIBLE_SCALE = 0.5;

export function selectionImageScale(width: number, height: number) {
  const area = Math.max(1, width * height);
  return Math.min(2, SELECTION_IMAGE_EDGE / Math.max(width, height, 1), Math.sqrt(SELECTION_IMAGE_PIXELS / area));
}
