const CONTOUR_COUNT = 15;
export const FLOW_CYCLE_MS = 10000;
export const FLOW_STRAND_CYCLE_MS = 7600;
export const FLOW_STRAND_STAGGER_MS = 380;
// A comet rather than a dashes trail: six nested arcs whose opacities ramp from a barely-there
// tail to a brighter head, so the highlight fades in and out along the strand instead of
// chopping a hole in it. Two constraints come from the geometry: the tail stays long because
// the strands are barely more than a pixel wide, and the head stops short of opaque because a
// fully blown-out hairline reads as a break in the ribbon rather than as light on metal.
export const FLOW_LAYERS = [
  { length: 34, opacity: 0.05 },
  { length: 28, opacity: 0.09 },
  { length: 22, opacity: 0.15 },
  { length: 16, opacity: 0.24 },
  { length: 11, opacity: 0.38 },
  { length: 6, opacity: 0.6 },
];

/** The edge contours stay darker than the middle of the ribbon. */
export function strandOpacity(index: number): number {
  return index === 0 || index === CONTOUR_COUNT - 1 ? 0.58 : 0.34;
}

/** Light travels across the ribbon: the middle of the form lifts well above its resting
 * weight and swells slightly, which is what makes the sweep read as gloss on a body rather
 * than as a row of lines fading in and out. */
export const STRAND_LIGHT_PEAK = 2.6;
export const STRAND_REST_WIDTH = 1.15;
export const STRAND_LIT_WIDTH = 1.75;

type Point = [number, number];

function createContour(index: number): string {
  const progress = index / (CONTOUR_COUNT - 1);
  const radius = 79 + 23 * progress;
  // Preserve the original ribbon: flat inner edge, pointed outer crown.
  const angle = (-60 - 30 * progress) * Math.PI / 180;
  const vertices = Array.from({ length: 6 }, (_, vertex): Point => {
    const theta = angle + vertex * Math.PI / 3;
    return [128 + radius * Math.cos(theta), 128 + radius * Math.sin(theta)];
  });
  const corners = vertices.map((vertex, i) => {
    // Both modulo indices stay inside the six vertices created above.
    const previous = vertices[(i + 5) % 6]!;
    const next = vertices[(i + 1) % 6]!;
    const toward = (target: Point): Point => [
      vertex[0] + (target[0] - vertex[0]) * 0.16,
      vertex[1] + (target[1] - vertex[1]) * 0.16,
    ];
    return {
      entry: toward(previous),
      exit: toward(next),
      vertex,
    };
  });
  const point = (values: number[]) => values.map(value => value.toFixed(3)).join(' ');
  return corners.map((corner, i) =>
    `${i === 0 ? 'M' : 'L'} ${point(corner.entry)} Q ${point(corner.vertex)} ${point(corner.exit)}`,
  ).join(' ') + ' Z';
}

export const contours = Array.from({ length: CONTOUR_COUNT }, (_, index) => createContour(index));
