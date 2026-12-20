import { convertToExcalidrawElements, newElementWith, restoreElements } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import { arrowElements } from './boardCompose';
import { minimumLabelBox, normalizeLineBreaks } from './textWidths';
import type { AssistContext, DrawingEdit, ModuleShape } from './types';

const shapes = new Set<ModuleShape>(['rectangle', 'ellipse', 'diamond']);
const isShape = (type: unknown): type is ModuleShape => shapes.has(type as ModuleShape);
const editableFields = new Set(['id', 'text', 'shape', 'strokeColor', 'backgroundColor', 'from', 'to']);
const color = (v: unknown) => typeof v === 'string' && (v === 'transparent' || /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(v));

export function validateEdits(raw: unknown, context: AssistContext): DrawingEdit[] {
  if (!Array.isArray(raw)) throw new Error('Expected an array of board edits');
  const notes = new Set(context.selectedNotes.map(n => n.id));
  const elements = context.boardSelection?.elements ?? [];
  const byId = new Map(elements.map(el => [el.id, el]));
  const touched = new Set<string>();
  const endpoint = (id: unknown) => typeof id === 'string' && (notes.has(id) || isShape(byId.get(id)?.type));
  return raw.map((edit): DrawingEdit => {
    if (!edit || typeof edit !== 'object' || typeof edit.id !== 'string' || Object.keys(edit).length < 2
      || Object.keys(edit).some(key => !editableFields.has(key))) throw new Error('Invalid board edit fields');
    const el = byId.get(edit.id);
    const note = notes.has(edit.id);
    const module = isShape(el?.type);
    if ((!note && !el) || touched.has(edit.id)) throw new Error('Unknown or repeated board object: ' + edit.id);
    touched.add(edit.id);
    if (edit.text !== undefined) {
      if (typeof edit.text !== 'string' || !(note || module || el?.type === 'arrow' || el?.type === 'text')) throw new Error('Object does not accept text');
      const label = elements.find(other => other.containerId === edit.id && other.type === 'text');
      if (label && touched.has(label.id)) throw new Error('Repeated label edit');
      if (label) touched.add(label.id);
    }
    if (edit.shape !== undefined && (!module || !isShape(edit.shape))) throw new Error('Unsupported module shape');
    if (edit.strokeColor !== undefined && (!el || !color(edit.strokeColor))) throw new Error('Invalid stroke color');
    if (edit.backgroundColor !== undefined && (!module || !color(edit.backgroundColor))) throw new Error('Invalid module fill');
    if ('from' in edit || 'to' in edit) {
      const from = 'from' in edit ? edit.from : el?.startBinding;
      const to = 'to' in edit ? edit.to : el?.endBinding;
      if (el?.type !== 'arrow' || !endpoint(from) || !endpoint(to) || from === to) throw new Error('Select the arrow and both endpoint modules or notes');
      return { ...edit, from, to };
    }
    return { ...edit };
  });
}

export interface DrawingChange {
  edit: DrawingEdit;
  before: ExcalidrawElement[];
  after: ExcalidrawElement[];
}

/** Keep the original IDs, layer order, groups and styling when editing a drawing in place. */
export function planDrawingChanges(scene: readonly ExcalidrawElement[], edits: readonly DrawingEdit[]): DrawingChange[] {
  const byId = new Map(scene.map(el => [el.id, el]));
  return edits.map(edit => {
    const old = byId.get(edit.id);
    if (!old) throw new Error('board_selection_changed');
    let next: ExcalidrawElement = old;
    const before = [old], after: ExcalidrawElement[] = [];
    if (edit.from && edit.to && old.type === 'arrow') {
      const [route] = arrowElements([{ key: old.id, from: edit.from, to: edit.to }], id => byId.get(id));
      if (route?.type !== 'arrow') throw new Error('board_selection_changed');
      // Reconnecting replaces the route with a straight segment between the new bindings.
      next = newElementWith(old, { x: route.x, y: route.y, width: route.width, height: route.height, angle: 0,
        points: route.points, startBinding: route.startBinding, endBinding: route.endBinding, lastCommittedPoint: null,
        ...('elbowed' in old ? { elbowed: false, fixedSegments: null, startIsSpecial: null, endIsSpecial: null } : {}) });
    }
    next = newElementWith<ExcalidrawElement>(next, {
      ...(edit.shape ? { type: edit.shape } : {}),
      ...(edit.strokeColor ? { strokeColor: edit.strokeColor } : {}),
      ...(edit.backgroundColor ? { backgroundColor: edit.backgroundColor } : {}),
    });
    const label = old.type === 'text' ? old : scene.find(el => el.type === 'text' && el.containerId === old.id);
    if (label?.type === 'text' && (edit.text !== undefined || edit.from || edit.shape)) {
      const text = edit.text === undefined ? label.originalText : normalizeLineBreaks(edit.text);
      const revised = newElementWith(label.id === next.id && next.type === 'text' ? next : label, { text, originalText: text });
      const [measured] = restoreElements([revised], null, { repairBindings: true, refreshDimensions: true });
      const width = label.autoResize ? measured?.width ?? revised.width : revised.width;
      const height = measured?.height ?? revised.height;
      let x = revised.x, y = revised.y;
      if (edit.from && next.type === 'arrow') {
        const last = next.points[next.points.length - 1];
        x = next.x + last[0] / 2 - width / 2;
        y = next.y + last[1] / 2 - height / 2;
      } else if (next.type === 'arrow') {
        x += (label.width - width) / 2;
        y += (label.height - height) / 2;
      }
      const updated = newElementWith(revised, { x, y, width, height });
      if (old.id === label.id) next = updated;
      else { before.push(label); after.push(updated); }
    } else if (edit.text && (isShape(next.type) || next.type === 'arrow')) {
      const [label] = convertToExcalidrawElements([{ type: 'text', text: normalizeLineBreaks(edit.text), x: 0, y: 0 }]);
      if (label?.type === 'text') {
        const last = next.type === 'arrow' ? next.points[next.points.length - 1] : null;
        after.push(newElementWith(label, { containerId: next.id, groupIds: next.groupIds, frameId: next.frameId,
          textAlign: 'center', verticalAlign: 'middle', x: next.x + ((last?.[0] ?? next.width) - label.width) / 2,
          y: next.y + ((last?.[1] ?? next.height) - label.height) / 2 }));
      }
    }
    const bound = after[0];
    if (edit.text !== undefined && isShape(next.type) && bound?.type === 'text') {
      const min = minimumLabelBox(next.type, bound.width, bound.height);
      next = newElementWith(next, { width: Math.max(next.width, min.width), height: Math.max(next.height, min.height) });
      after[0] = newElementWith(bound, {
        x: next.x + (next.width - bound.width) / 2,
        y: next.y + (next.height - bound.height) / 2,
      });
    }
    return { edit, before, after: [next, ...after] };
  });
}
