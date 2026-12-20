import { newId } from './id';
import { convertToExcalidrawElements } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { AssistBoardEdit, AssistBoardNewNote, AssistBoardNote } from './types';
import { normalizeLineBreaks } from './textWidths';

type ElementSkeleton = NonNullable<Parameters<typeof convertToExcalidrawElements>[0]>[number];

export const NEW_NOTE_SIZE = { width: 200, height: 136 } as const;
const COLUMN_GAP = 48;
const ROW_GAP = 24;
const CLEARANCE = 80;

export interface Rect { x: number; y: number; width: number; height: number }
export interface Obstacle extends Rect { id: string }
export interface PlannedNote extends Rect { id: string; ref: string; text: string; group?: string }
export interface PlannedArrow { key: string; from: string; to: string; label?: string }
interface Member { id: string; group: string; order: number; index: number; width: number; height: number; existing: boolean }

function intersects(a: Rect, b: Rect) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** Slide an area right, past whatever it would cover, until it sits on empty board. */
export function clearSpot(area: Rect, obstacles: readonly Rect[]): Rect {
  let spot = area;
  for (let attempt = 0; attempt < 200; attempt++) {
    const hits = obstacles.filter(obstacle => intersects(spot, obstacle));
    if (!hits.length) return spot;
    spot = { ...spot, x: Math.max(...hits.map(hit => hit.x + hit.width)) + CLEARANCE };
  }
  return spot;
}

export function boundsOf(rects: readonly Rect[]): Rect | null {
  if (!rects.length) return null;
  const left = Math.min(...rects.map(r => Math.min(r.x, r.x + r.width)));
  const top = Math.min(...rects.map(r => Math.min(r.y, r.y + r.height)));
  const right = Math.max(...rects.map(r => Math.max(r.x, r.x + r.width)));
  const bottom = Math.max(...rects.map(r => Math.max(r.y, r.y + r.height)));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Lay grouped notes out as columns, one per group in first-mention order and
 * sorted by `order` inside it. Existing notes keep their area when they take
 * part; new-only content goes to the right of the material in scope. The
 * whole block then slides right until it covers nothing else on the board.
 */
export function planLayout(input: {
  notes: readonly AssistBoardNote[];
  edits: readonly AssistBoardEdit[];
  newNotes: readonly AssistBoardNewNote[];
  scope: Rect | null;
  obstacles: readonly Obstacle[];
  makeId?: () => string;
}): { patches: AssistBoardEdit[]; notes: PlannedNote[]; area: Rect | null } {
  const makeId = input.makeId ?? (() => newId());
  const byId = new Map(input.notes.map(note => [note.id, note]));
  const members: Member[] = [];
  input.edits.forEach((edit, index) => {
    const note = byId.get(edit.id);
    if (!note) return;
    const group = edit.group !== undefined ? edit.group : edit.order !== undefined ? note.group ?? '' : undefined;
    if (!group) return;
    members.push({ id: edit.id, group, order: edit.order ?? Number.MAX_SAFE_INTEGER, index, width: note.width, height: note.height, existing: true });
  });
  const ids = new Map<string, string>();
  input.newNotes.forEach((note, index) => {
    const id = makeId();
    ids.set(note.ref, id);
    members.push({ id, group: note.group ?? '', order: note.order ?? Number.MAX_SAFE_INTEGER, index: input.edits.length + index, ...NEW_NOTE_SIZE, existing: false });
  });
  const positions = new Map<string, { x: number; y: number }>();
  let area: Rect | null = null;
  if (members.length) {
    const columns = new Map<string, Member[]>();
    for (const member of members) columns.set(member.group, [...(columns.get(member.group) ?? []), member]);
    const sorted = [...columns.values()].map(column => column.sort((a, b) => a.order - b.order || a.index - b.index));
    const widths = sorted.map(column => Math.max(...column.map(member => member.width)));
    const heights = sorted.map(column => column.reduce((sum, member) => sum + member.height, 0) + (column.length - 1) * ROW_GAP);
    const width = widths.reduce((sum, value) => sum + value, 0) + (sorted.length - 1) * COLUMN_GAP;
    const height = Math.max(...heights);
    const anchor = boundsOf(members.filter(member => member.existing).map(member => byId.get(member.id)!));
    const origin = anchor ? { x: anchor.x, y: anchor.y }
      : input.scope ? { x: input.scope.x + input.scope.width + CLEARANCE, y: input.scope.y } : { x: 0, y: 0 };
    const moving = new Set(members.filter(member => member.existing).map(member => member.id));
    area = clearSpot({ ...origin, width, height }, input.obstacles.filter(obstacle => !moving.has(obstacle.id)));
    let x = area.x;
    sorted.forEach((column, columnIndex) => {
      let y = area!.y;
      for (const member of column) {
        positions.set(member.id, { x, y });
        y += member.height + ROW_GAP;
      }
      x += widths[columnIndex] + COLUMN_GAP;
    });
  }
  const patches = input.edits.flatMap(edit => {
    if (!byId.has(edit.id)) return [];
    const patch: AssistBoardEdit = { id: edit.id };
    if (edit.text !== undefined) patch.text = edit.text;
    if (edit.group !== undefined) patch.group = edit.group;
    const position = positions.get(edit.id);
    const before = byId.get(edit.id)!;
    if (position && (position.x !== before.x || position.y !== before.y)) Object.assign(patch, position);
    return Object.keys(patch).length > 1 ? [patch] : [];
  });
  const notes = input.newNotes.map(note => {
    const id = ids.get(note.ref)!;
    return { id, ref: note.ref, text: normalizeLineBreaks(note.text), ...(note.group ? { group: note.group } : {}), ...positions.get(id)!, ...NEW_NOTE_SIZE };
  });
  return { patches, notes, area };
}

function edgePoint(rect: Rect & { type?: string; angle?: number }, toward: { x: number; y: number }) {
  const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
  const angle = rect.angle ?? 0, cos = Math.cos(angle), sin = Math.sin(angle);
  const dx = toward.x - cx, dy = toward.y - cy;
  if ((!dx && !dy) || !rect.width || !rect.height) return { x: cx, y: cy };
  // Intersect the ray in the module's own coordinate system, including rotated shapes.
  const u = Math.abs((cos * dx + sin * dy) / (rect.width / 2));
  const v = Math.abs((-sin * dx + cos * dy) / (rect.height / 2));
  const extent = rect.type === 'ellipse' ? Math.hypot(u, v) : rect.type === 'diamond' ? u + v : Math.max(u, v);
  return { x: cx + dx / extent, y: cy + dy / extent };
}

/** Straight bound arrows between the final boxes, with optional labels. */
export function arrowElements(arrows: readonly PlannedArrow[], rectOf: (id: string) => Rect | undefined): ExcalidrawElement[] {
  return arrows.flatMap(arrow => {
    const from = rectOf(arrow.from), to = rectOf(arrow.to);
    if (!from || !to) return [];
    const start = edgePoint(from, { x: to.x + to.width / 2, y: to.y + to.height / 2 });
    const end = edgePoint(to, { x: from.x + from.width / 2, y: from.y + from.height / 2 });
    const converted = convertToExcalidrawElements([{
      type: 'arrow', x: start.x, y: start.y, width: end.x - start.x, height: end.y - start.y,
      points: [[0, 0], [end.x - start.x, end.y - start.y]], endArrowhead: 'arrow',
      ...(arrow.label ? { label: { text: normalizeLineBreaks(arrow.label) } } : {}),
    } as ElementSkeleton], { regenerateIds: true });
    return converted.map(element => element.type === 'arrow' ? {
      ...element,
      startBinding: { elementId: arrow.from, focus: 0, gap: 4 },
      endBinding: { elementId: arrow.to, focus: 0, gap: 4 },
    } as ExcalidrawElement : element);
  });
}

const mermaidDrawingTypes = new Set(['freedraw', 'text', 'line', 'arrow', 'rectangle', 'ellipse', 'diamond', 'frame', 'iframe', 'embeddable', 'magicframe']);

// Mermaid has already spaced the nodes and edges for the breaks. Its adapter
// can still return literal tags in the labels passed to Excalidraw.
export function convertMermaidElements(source: string, elements: ElementSkeleton[]) {
  // The adapter also decodes entities. Leave diagrams with only escaped tags alone.
  if (/<br\b/i.test(source)) {
    for (const el of elements) {
      if (el.type === 'text') el.text = normalizeLineBreaks(el.text);
      if ('label' in el && el.label) el.label.text = normalizeLineBreaks(el.label.text);
    }
  }
  return convertToExcalidrawElements(elements, { regenerateIds: true });
}

/** Convert Mermaid source into board drawings, placed at `at`. Unsupported pieces are dropped. */
export async function mermaidElements(source: string, at: { x: number; y: number }): Promise<ExcalidrawElement[]> {
  const { parseMermaidToExcalidraw } = await import('@excalidraw/mermaid-to-excalidraw');
  const { elements } = await parseMermaidToExcalidraw(source, { themeVariables: { fontSize: '16px' } });
  const converted = convertMermaidElements(source, elements)
    .filter(element => mermaidDrawingTypes.has(element.type));
  const box = boundsOf(converted);
  if (!box) return [];
  return converted.map(element => ({ ...element, x: element.x - box.x + at.x, y: element.y - box.y + at.y }) as ExcalidrawElement);
}
