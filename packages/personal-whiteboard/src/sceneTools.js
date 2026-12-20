// Local scene operations. Only the immutable attachment and this turn's reviewed draft reach this module.
import {
  convertToExcalidrawElements,
  exportToBlob,
  getSceneVersion,
  restoreElements,
} from '@excalidraw/excalidraw';
import { parseMermaidToExcalidraw } from '@excalidraw/mermaid-to-excalidraw';
import { newId } from './id';
import { boundsOf } from './boardCompose';
import { fitTextWidths, minimumLabelBox, normalizeLineBreaks } from './textWidths';
import { generateContent, transformElements, layoutIssues, diagrams, slides } from './sceneGenerators';

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const writable = new Set(
  'type x y width height angle strokeColor backgroundColor fillStyle strokeWidth strokeStyle roughness opacity roundness locked link groupIds frameId containerId text fontSize fontFamily lineHeight textAlign verticalAlign autoResize points startBinding endBinding startArrowhead endArrowhead elbowed name fileId scale'.split(
    ' ',
  ),
);
const types = new Set('rectangle ellipse diamond text arrow line frame freedraw image'.split(' '));
const textFields = new Set('text fontSize fontFamily lineHeight strokeColor textAlign verticalAlign'.split(' '));
// Geometry is measured from typography, never inferred from a model's box height.
const lineHeightFor = (value) => Number.isFinite(value) && value >= 1 && value <= 2 ? value : 1.25;
const list = (value) => {
  if (value == null) return [];
  const items = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(items)) throw Error('Expected an array');
  return items;
};
function required(map, id) {
  const el = map.get(id);
  if (!el) throw Error('Unknown element in the attached scope: ' + id);
  return el;
}
function cleanFields(source) {
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (['id', 'tempId', 'label'].includes(key)) continue;
    if (!writable.has(key)) throw Error('Unsupported element property: ' + key);
    if (
      ['x', 'y', 'width', 'height', 'angle', 'fontSize', 'lineHeight', 'strokeWidth', 'opacity', 'roughness'].includes(
        key,
      ) &&
      !Number.isFinite(value)
    )
      throw Error(key + ' must be numeric');
    out[key] = value;
  }
  if (out.type === 'circle') out.type = 'ellipse';
  if (out.type === 'stickynote') {
    Object.assign(out, {
      type: 'rectangle',
      fillStyle: 'solid',
      backgroundColor: out.backgroundColor ?? '#ffdf6b',
      customData: { stickyNote: true },
    });
  }
  if (out.type && !types.has(out.type)) throw Error('Unsupported element type: ' + out.type);
  if (out.text !== undefined && (typeof out.text !== 'string' || out.text.length > 10000))
    throw Error('Text must be a string of at most 10000 characters');
  if (out.text !== undefined) out.text = normalizeLineBreaks(out.text);
  if (out.fontSize !== undefined && out.fontSize <= 0) throw Error('fontSize must be positive');
  if (out.lineHeight !== undefined && (out.lineHeight < 1 || out.lineHeight > 2))
    throw Error('lineHeight must be between 1 and 2');
  return out;
}
function labelFor(map, el, patch) {
  if (!['rectangle', 'ellipse', 'diamond', 'arrow'].includes(el.type))
    throw Error('Unsupported label container: ' + el.type);
  if (typeof patch === 'string') patch = { text: patch };
  if (!patch || Object.keys(patch).some((k) => !textFields.has(k))) throw Error('Unsupported label property');
  patch = cleanFields(patch);
  const old = [...map.values()].find((e) => e.type === 'text' && e.containerId === el.id);
  const text = patch.text ?? old?.originalText ?? '';
  if (typeof text !== 'string' || text.length > 10000) throw Error('Invalid label text');
  const [measured] = convertToExcalidrawElements([{
    fontFamily: 2, ...old, ...patch, lineHeight: lineHeightFor(patch.lineHeight ?? old?.lineHeight),
    type: 'text', x: 0, y: 0, text,
  }]);
  const label = {
    ...measured,
    ...patch,
    originalText: text,
    text,
    id: old?.id ?? measured.id,
    containerId: el.id,
    groupIds: el.groupIds,
    frameId: el.frameId,
    textAlign: patch.textAlign ?? old?.textAlign ?? 'center',
    verticalAlign: patch.verticalAlign ?? old?.verticalAlign ?? 'middle',
  };
  map.set(label.id, label);
  return label.id;
}
function positionLabel(el, label) {
  let center = [el.width / 2, el.height / 2];
  if (el.type === 'arrow') {
    const lengths = el.points.slice(1).map((p, i) => Math.hypot(p[0] - el.points[i][0], p[1] - el.points[i][1]));
    let remaining = lengths.reduce((sum, length) => sum + length, 0) / 2;
    for (const [i, length] of lengths.entries()) {
      if (remaining <= length) {
        const a = el.points[i], b = el.points[i + 1], ratio = length ? remaining / length : 0;
        center = [a[0] + (b[0] - a[0]) * ratio, a[1] + (b[1] - a[1]) * ratio];
        break;
      }
      remaining -= length;
    }
  }
  label.x = el.x + center[0] - label.width / 2;
  label.y = el.y + center[1] - label.height / 2;
}
function synchronize(map) {
  const refs = new Map();
  function bind(owner, el) {
    if (owner) {
      required(map, owner);
      const bound = refs.get(owner) ?? [];
      if (!bound.some((ref) => ref.id === el.id)) bound.push({ id: el.id, type: el.type });
      refs.set(owner, bound);
    }
  }
  for (const el of map.values()) {
    if (el.frameId && required(map, el.frameId).type !== 'frame')
      throw Error('frameId must reference a frame');
    if (el.type === 'text') bind(el.containerId, el);
    if (el.type === 'arrow') {
      bind(el.startBinding?.elementId, el);
      bind(el.endBinding?.elementId, el);
    }
  }
  for (const el of map.values()) {
    const bound = refs.get(el.id) ?? [];
    if (!equal(bound, el.boundElements ?? [])) el.boundElements = bound;
  }
}
function route(map, arrow) {
  const oldEnd = arrow.points?.at(-1) ?? [arrow.width, arrow.height];
  const start = map.get(arrow.startBinding?.elementId), end = map.get(arrow.endBinding?.elementId);
  let startSide = [1, 0.5], endSide = [0, 0.5];
  if (start && end) {
    const dx = end.x + end.width / 2 - start.x - start.width / 2;
    const dy = end.y + end.height / 2 - start.y - start.height / 2;
    const vertical = Math.abs(dy) / Math.max(1, (start.height + end.height) / 2)
      > Math.abs(dx) / Math.max(1, (start.width + end.width) / 2);
    startSide = vertical ? [0.5, dy >= 0 ? 1 : 0] : [dx >= 0 ? 1 : 0, 0.5];
    endSide = vertical ? [0.5, dy >= 0 ? 0 : 1] : [dx >= 0 ? 0 : 1, 0.5];
  }
  const point = (binding, fallback, defaultSide) => {
    if (!binding) return fallback;
    const target = required(map, binding.elementId);
    if (!['rectangle', 'diamond', 'ellipse', 'text', 'image', 'frame'].includes(target.type))
      throw Error('Invalid arrow target');
    const side = binding.fixedPoint ?? defaultSide;
    if (
      !Array.isArray(side) ||
      side.length !== 2 ||
      !side.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)
    )
      throw Error('fixedPoint must contain two coordinates from zero to one');
    binding.focus ??= 0;
    binding.gap ??= 8;
    if (arrow.elbowed) binding.fixedPoint = side;
    return [target.x + target.width * side[0] + (side[0] === 0 ? -binding.gap : side[0] === 1 ? binding.gap : 0),
      target.y + target.height * side[1] + (side[1] === 0 ? -binding.gap : side[1] === 1 ? binding.gap : 0)];
  };
  const a = point(arrow.startBinding, [arrow.x, arrow.y], startSide);
  const b = point(arrow.endBinding, [arrow.x + oldEnd[0], arrow.y + oldEnd[1]], endSide);
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  let points = [[0, 0], [dx, dy]];
  if (arrow.elbowed && dx && dy) {
    const verticalStart = [0, 1].includes((arrow.startBinding?.fixedPoint ?? startSide)[1]);
    const verticalEnd = [0, 1].includes((arrow.endBinding?.fixedPoint ?? endSide)[1]);
    points = verticalStart && verticalEnd ? [[0, 0], [0, dy / 2], [dx, dy / 2], [dx, dy]]
      : !verticalStart && !verticalEnd ? [[0, 0], [dx / 2, 0], [dx / 2, dy], [dx, dy]]
      : verticalStart ? [[0, 0], [0, dy], [dx, dy]] : [[0, 0], [dx, 0], [dx, dy]];
  }
  Object.assign(arrow, {
    x: a[0],
    y: a[1],
    width: Math.abs(dx),
    height: Math.abs(dy),
    points,
  });
}
// Size the boxes before routing connectors, then position labels on the final paths.
function layoutBoundElements(map, resizedLabels, moved = new Set(resizedLabels), routeIds = new Set()) {
  const needsLayout = (el) => el.type === 'text' && el.containerId &&
    (resizedLabels.has(el.id) || moved.has(el.containerId));
  for (const label of map.values()) {
    if (!needsLayout(label)) continue;
    const owner = required(map, label.containerId);
    if (owner.type === 'arrow') continue;
    const min = minimumLabelBox(owner.type, label.width, label.height);
    if (owner.width < min.width || owner.height < min.height) {
      owner.width = Math.max(owner.width, min.width);
      owner.height = Math.max(owner.height, min.height);
      moved.add(owner.id);
    }
  }
  for (const el of map.values()) {
    if (
      el.type === 'arrow' &&
      (routeIds.has(el.id) || moved.has(el.startBinding?.elementId) || moved.has(el.endBinding?.elementId))
    ) {
      route(map, el);
      moved.add(el.id);
    }
  }
  for (const el of map.values()) {
    if (needsLayout(el)) positionLabel(required(map, el.containerId), el);
  }
}
export function edit(map, a) {
  const add = list(a.add),
    update = list(a.update),
    del = list(a.delete),
    zOrder = list(a.zOrder);
  if (!add.length && !update.length && !del.length && !zOrder.length)
    throw Error('Supply add, update, delete or zOrder');
  if (add.length + update.length + del.length + zOrder.length > 1000)
    throw Error('Split the edit into smaller calls');
  const removed = new Set(del.map((item) => (typeof item === 'string' ? item : item.id)));
  for (const id of removed) required(map, id);
  for (const el of map.values()) {
    if (removed.has(el.containerId)) removed.add(el.id);
    if (removed.has(el.frameId)) el.frameId = null;
    for (const key of ['startBinding', 'endBinding']) if (removed.has(el[key]?.elementId)) el[key] = null;
  }
  for (const id of removed) map.delete(id);
  const refs = new Map(),
    labels = [],
    resizedLabels = new Set(),
    routeIds = new Set(),
    moved = new Set();
  const updated = [];
  for (const patch of update) {
    const el = required(map, patch.id);
    const fields = cleanFields(patch);
    if (
      fields.type &&
      fields.type !== el.type &&
      !(
        ['rectangle', 'ellipse', 'diamond'].includes(fields.type) &&
        ['rectangle', 'ellipse', 'diamond'].includes(el.type)
      )
    )
      throw Error('Incompatible type change');
    Object.assign(el, fields);
    if (el.type === 'text' && ['text', 'fontSize', 'fontFamily', 'lineHeight', 'width', 'height', 'autoResize'].some(k => k in fields)) {
      if (fields.text !== undefined) el.originalText = fields.text;
      el.lineHeight = lineHeightFor(fields.lineHeight ?? el.lineHeight);
      const [measured] = restoreElements([el], null, {
        repairBindings: true, refreshDimensions: true,
      });
      if (measured) {
        if (el.width !== measured.width || el.height !== measured.height) moved.add(el.id);
        Object.assign(el, { text: measured.text, width: measured.width, height: measured.height });
      }
      if (el.containerId) resizedLabels.add(el.id);
    }
    if (patch.label !== undefined) labels.push([el, patch.label]);
    if (['x', 'y', 'height', 'width', 'angle'].some((k) => k in patch)) moved.add(el.id);
    if ('startBinding' in patch || 'endBinding' in patch || 'elbowed' in patch) routeIds.add(el.id);
    updated.push(el.id);
  }
  const added = [];
  for (const obj of add) {
    if (obj.id || !Number.isFinite(obj.x) || !Number.isFinite(obj.y))
      throw Error('New elements need numeric x and y; use tempId instead of id');
    const fields = cleanFields(obj);
    if (!fields.type) throw Error('Missing element type');
    const id = newId();
    if (obj.tempId) {
      if (refs.has(obj.tempId) || map.has(obj.tempId)) throw Error('Duplicate tempId');
      refs.set(obj.tempId, id);
    }
    const [base] = restoreElements(
      [
        {
          ...fields,
          id,
          width: fields.width ?? 120,
          height: fields.height ?? 80,
          roughness: fields.roughness ?? 0,
          ...(fields.type === 'text' ? {
            fontSize: fields.fontSize ?? 20, fontFamily: fields.fontFamily ?? 2,
            lineHeight: fields.lineHeight ?? 1.25,
          } : {}),
          ...(['arrow', 'line'].includes(fields.type)
            ? {
                points: fields.points ?? [
                  [0, 0],
                  [120, 0],
                ],
                ...(fields.type === 'arrow' ? {
                  elbowed: fields.elbowed ?? (!fields.points && !!fields.startBinding && !!fields.endBinding),
                } : {}),
              }
            : {}),
        },
      ],
      null,
      { repairBindings: fields.type === 'text', refreshDimensions: fields.type === 'text' },
    );
    if (!base) throw Error('Invalid ' + fields.type + ' skeleton');
    // Text measurement repairs a temporary one-element scene; references are
    // resolved against the complete draft below. Elbows also require fixedPoint
    // only after routing, so preserve the supplied bindings until that step.
    const el = { ...base, id };
    for (const key of ['frameId', 'containerId', 'startBinding', 'endBinding'])
      if (fields[key] !== undefined) el[key] = fields[key];
    map.set(id, el);
    if (obj.label !== undefined) labels.push([el, obj.label]);
    if (el.type === 'arrow' && (obj.startBinding || obj.endBinding)) routeIds.add(id);
    added.push({ id, tempId: obj.tempId, type: obj.type });
  }
  for (const { id } of added) {
    const el = map.get(id);
    for (const key of ['containerId', 'frameId']) if (el[key]) el[key] = refs.get(el[key]) ?? el[key];
    if (el.type === 'text' && el.containerId) resizedLabels.add(id);
    for (const key of ['startBinding', 'endBinding']) {
      const binding = el[key];
      if (binding) binding.elementId = refs.get(binding.elementId) ?? binding.elementId;
    }
  }
  for (const [el, patch] of labels) resizedLabels.add(labelFor(map, el, patch));
  layoutBoundElements(map, resizedLabels, moved, routeIds);
  synchronize(map);
  for (const move of zOrder) {
    const el = required(map, move.id ?? move.elementId),
      values = [...map.values()];
    const family = values.filter((e) => e.id === el.id || e.containerId === el.id);
    const rest = values.filter((e) => !family.includes(e));
    const pos = values.indexOf(el),
      where = move.to ?? move.position ?? move.direction;
    const index = {
      front: rest.length,
      back: 0,
      forward: Math.min(pos + 1, rest.length),
      backward: Math.max(pos - 1, 0),
    }[where];
    if (index === undefined) throw Error('zOrder expects front, back, forward or backward');
    rest.splice(index, 0, ...family);
    map.clear();
    rest.forEach((e) => map.set(e.id, e));
  }
  for (const item of added) {
    const el = map.get(item.id),
      label = [...map.values()].find((e) => e.containerId === item.id);
    Object.assign(item, {
      x: el.x,
      y: el.y,
      width: el.width,
      height: el.height,
      labelId: label?.id,
      text: label?.text ?? el.text,
    });
  }
  return { added, updated, deleted: [...removed] };
}
export function select(map, input) {
  const ids = new Set(input.elementIds ?? []);
  for (const id of ids) required(map, id);
  if (input.frameId) required(map, input.frameId);
  const all = [...map.values()];
  return all.filter(
    (e) =>
      (!input.frameId || e.id === input.frameId || e.frameId === input.frameId) &&
      (!ids.size || ids.has(e.id) || ids.has(e.containerId)),
  );
}
async function screenshot(map, files, state, a) {
  let elements = select(map, a);
  if (a.elementIds?.length && elements.length) {
    const box = boundsOf(elements);
    elements = [...map.values()].filter(
      (e) =>
        e.x <= box.x + box.width &&
        e.x + e.width >= box.x &&
        e.y <= box.y + box.height &&
        e.y + e.height >= box.y,
    );
  }
  if (!elements.length) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    return canvas.toDataURL().split(',')[1];
  }
  const blob = await exportToBlob({
    elements,
    files: a.images === false ? {} : files,
    appState: { ...state, exportBackground: true, exportWithDarkMode: false },
    mimeType: 'image/png',
    getDimensions(w, h) {
      const scale = Math.min(2, 1800 / Math.max(w, h, 1));
      return {
        width: Math.max(1, Math.ceil(w * scale)),
        height: Math.max(1, Math.ceil(h * scale)),
        scale,
      };
    },
  });
  return (
    await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = rej;
      r.readAsDataURL(blob);
    })
  ).split(',')[1];
}
export async function executeSceneTool({ name, input: a, scene, sceneId }) {
  const baseRevisions = new Map(scene.elements.map((el) => [el.id, JSON.stringify(el)]));
  const map = new Map(scene.elements.filter((el) => !el.isDeleted).map((el) => [el.id, el]));
  const files = scene.files ?? {},
    active = () => [...map.values()];
  let data;
  const version = scene.openbitfunDraftVersion ?? getSceneVersion(active());
  if (a.sceneId && a.sceneId !== sceneId) throw Error('Only the attached scene is available');
  if (a.sceneVersion !== undefined && a.sceneVersion !== version)
    throw Error('Scene version conflict; read the current draft');
  switch (name) {
    case 'edit_scene_content':
      data = edit(map, a);
      break;
    case 'get_diagram':
      data = diagrams(map, a);
      break;
    case 'list_slides':
      data = { slides: slides(map) };
      break;
    case 'check_scene_layout':
      data = { layoutIssues: layoutIssues(select(map, a)) };
      break;
    case 'take_screenshot':
      return {
        data: { sceneId, sceneVersion: version, mimeType: 'image/png' },
        image: await screenshot(map, files, scene.appState, a),
      };
    case 'transform_elements':
      data = transformElements(map, a, edit);
      break;
    default:
      data = await generateContent(name, a, map, files, edit, parseMermaidToExcalidraw);
  }
  if (/^(list_|get_|search_|check_)/.test(name)) return { data: { sceneId, ...data } };
  // The offline renderer has no mounted editor to load the scene fonts.
  // A wider final font can also change the box and its connected arrows.
  const changedText = active().filter(el => el.type === 'text' &&
    (!baseRevisions.has(el.id) || JSON.stringify(el) !== baseRevisions.get(el.id)));
  const widened = new Set();
  for (const el of await fitTextWidths(changedText)) {
    if (el === map.get(el.id)) continue;
    widened.add(el.id);
    map.set(el.id, el);
  }
  if (widened.size) {
    layoutBoundElements(map, widened);
    if (data.bounds && data.elementIds) data.bounds = boundsOf(data.elementIds.map(id => map.get(id)));
  }
  // Newly generated elements start at version one. Existing changes invalidate Excalidraw's element caches.
  for (const el of map.values()) {
    const old = baseRevisions.get(el.id);
    if (old && JSON.stringify(el) !== old) {
      el.version = (el.version ?? 0) + 1;
      el.versionNonce = crypto.getRandomValues(new Uint32Array(1))[0] >>> 1;
      el.updated = Date.now();
    }
  }
  for (const item of data.added ?? []) {
    const { x, y, width, height } = map.get(item.id);
    Object.assign(item, { x, y, width, height });
  }
  const elements = active();
  const issues = layoutIssues(elements);
  data = { sceneId, ...data, sceneVersion: Math.max(version + 1, getSceneVersion(elements)),
    layoutStatus: issues.length ? 'needs_revision' : 'clear', layoutIssues: issues };
  const result = { data, scene: { ...scene, elements, files, openbitfunDraftVersion: data.sceneVersion } };
  delete result.scene.baseRevisions;
  if (a.screenshot) {
    try {
      result.image = await screenshot(map, files, scene.appState, {
        frameId: a.frameId,
      });
    } catch {
      data.warnings = ['Screenshot unavailable; request a smaller region'];
    }
  }
  return result;
}
export async function runOfflineSceneTool(input) {
  let answer;
  try {
    const request = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(atob(input.textContent), (c) => c.charCodeAt(0))),
    );
    answer = await executeSceneTool(request);
  } catch (e) {
    answer = { error: String(e.message ?? e) };
  }
  const bytes = new TextEncoder().encode(JSON.stringify(answer));
  let raw = '';
  for (let i = 0; i < bytes.length; i += 32768) raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
  const out = document.createElement('pre');
  out.id = 'scene-result';
  out.textContent = btoa(raw);
  document.body.replaceChildren(out);
}
