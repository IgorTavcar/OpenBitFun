// Generators emit ordinary Excalidraw elements. Source metadata lives on a member of each
// generated group so a saved diagram can be reopened and revised in a later conversation.
import { boundsOf, convertMermaidElements } from './boardCompose';
import { newId } from './id';
import { mindmapSkeletons } from './sceneMindmap';

const colors = {
  yellow: '#ffdf6b',
  blue: '#a5d8ff',
  green: '#b2f2bb',
  pink: '#fcc2d7',
  orange: '#ffd8a8',
};
const palette = Object.values(colors);
const values = (map) => [...map.values()];
function members(map, key, id) {
  return values(map).filter((e) => e.customData?.[key] === id);
}
function requireMembers(map, key, id) {
  const result = members(map, key, id);
  if (!result.length) throw Error('Unknown ' + key + ': ' + id);
  return result;
}
const text = (x, y, content, size = 18) => ({
  type: 'text',
  x,
  y,
  text: String(content),
  fontSize: size,
});
const box = (x, y, width, height, label, color) => ({
  type: 'rectangle',
  x,
  y,
  width,
  height,
  fillStyle: 'solid',
  backgroundColor: color,
  roughness: 0,
  ...(label !== undefined ? { label: { text: String(label) } } : {}),
});
function coords(map, a, old = []) {
  if (a.frameId && map.get(a.frameId)?.type !== 'frame') throw Error('Unknown frame');
  const frame = map.get(a.frameId),
    prev = boundsOf(old),
    existing = boundsOf(values(map));
  return {
    x: a.x ?? prev?.x ?? (frame ? frame.x + 32 : existing ? existing.x + existing.width + 64 : 0),
    y: a.y ?? prev?.y ?? (frame ? frame.y + 64 : (existing?.y ?? 0)),
  };
}
function tag(map, els, key, id, meta) {
  for (const el of els) el.customData = { ...el.customData, [key]: id };
  if (els.length) els[0].customData = { ...els[0].customData, source: meta };
}
function draw(map, skeletons, frameId, edit) {
  const before = new Set(map.keys());
  const result = edit(map, {
    add: skeletons.map((el) => ({ ...el, ...(frameId ? { frameId } : {}) })),
  });
  return {
    els: values(map).filter((el) => !before.has(el.id)),
    added: result.added,
  };
}
export function diagrams(map, a) {
  const ids = [
    ...new Set(
      values(map)
        .map((el) => el.customData?.diagramId)
        .filter(Boolean),
    ),
  ];
  const details = (id) => {
    const els = requireMembers(map, 'diagramId', id);
    return {
      diagramId: id,
      bounds: boundsOf(els),
      ...els.find((e) => e.customData.source)?.customData.source,
      elementIds: els.map((e) => e.id),
    };
  };
  return a.diagramId ? details(a.diagramId) : { diagrams: ids.map(details) };
}
function semanticSource(a) {
  if (!a.nodes?.length) throw Error('Supply diagram nodes');
  const ids = new Map(),
    definitions = new Map();
  const quote = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '#quot;').replace(/\n/g, '<br/>');
  a.nodes.forEach((n, i) => {
    if (!n.id || ids.has(n.id)) throw Error('Each node needs a unique id');
    const key = 'node' + i;
    ids.set(n.id, key);
    const label = '"' + quote(n.label ?? n.id) + '"';
    const shape =
      n.kind === 'decision'
        ? '{' + label + '}'
        : n.kind === 'database'
          ? '[(' + label + ')]'
          : ['start', 'end'].includes(n.kind)
            ? '([' + label + '])'
            : '[' + label + ']';
    definitions.set(n.id, key + shape);
  });
  const lines = ['flowchart ' + (a.direction === 'RIGHT' ? 'LR' : 'TD')];
  for (const [i, g] of (a.groups ?? []).entries()) {
    lines.push('subgraph group' + i + '["' + quote(g.label ?? g.id) + '"]');
    for (const id of g.nodeIds ?? g.nodes ?? []) {
      if (!definitions.has(id)) throw Error('Unknown or duplicate grouped node ' + id);
      lines.push(definitions.get(id));
      definitions.delete(id);
    }
    lines.push('end');
  }
  lines.push(...definitions.values());
  for (const e of a.edges ?? []) {
    if (!ids.has(e.from) || !ids.has(e.to)) throw Error('Unknown edge endpoint');
    lines.push(
      ids.get(e.from) + ' -->' + (e.label ? '|"' + quote(e.label) + '"|' : '') + ' ' + ids.get(e.to),
    );
  }
  return lines.join('\n');
}
async function diagram(name, a, map, files, edit, parse) {
  const id = a.replaceDiagramId ?? newId(),
    old = a.replaceDiagramId ? requireMembers(map, 'diagramId', id) : [];
  const { x, y } = coords(map, a, old),
    previous = old.find((e) => e.customData.source)?.customData.source;
  let source = name === 'create_diagram' ? semanticSource(a) : a.mermaid;
  if (a.edits) {
    if (source || !previous?.mermaid)
      throw Error('edits require an existing Mermaid diagram and no mermaid parameter');
    source = previous.mermaid;
    for (const { find, replace } of a.edits) {
      if (!find || typeof replace !== 'string' || source.split(find).length !== 2)
        throw Error('Expected exactly one match in:\n' + previous.mermaid);
      source = source.replace(find, () => replace);
    }
  }
  if (!source?.trim()) throw Error('Supply mermaid or a diagram definition');
  // The SDK accepts Mermaid configuration directives. Keep the renderer's trust boundary fixed.
  if (/^\s*---|%%\s*\{\s*(?:init|initialize|config)\s*:/im.test(source))
    throw Error('Embedded Mermaid configuration is unavailable in local diagrams');
  let els;
  if (
    /^\s*mindmap\s*$/m.test(
      source.split(/\r?\n/).find((line) => line.trim() && !line.trimStart().startsWith('%%')) ?? '',
    )
  ) {
    const isolated = new Map();
    edit(isolated, { add: await mindmapSkeletons(source, palette) });
    els = [...isolated.values()];
  } else {
    const parsed = await parse(source, { themeVariables: { fontSize: '16px' }, securityLevel: 'strict' });
    els = convertMermaidElements(source, parsed.elements);
    Object.assign(files, parsed.files ?? {});
  }
  const bounds = boundsOf(els);
  if (!bounds) throw Error('The diagram has no drawable elements');
  if (old.length) edit(map, { delete: old.map((e) => e.id) });
  const frameId = a.frameId ?? old[0]?.frameId;
  for (const el of els) {
    el.x += x - bounds.x;
    el.y += y - bounds.y;
    el.frameId = frameId ?? null;
    map.set(el.id, el);
  }
  const title = a.title ?? previous?.title;
  if (title) {
    const [heading] = draw(map, [text(x, y, title, 24)], frameId, edit).els;
    const offset = heading.height + 8;
    // On replacement the previous bounds already include the heading.
    if (old.length && a.y == null) {
      for (const el of els) el.y += offset;
    } else {
      heading.y -= offset;
    }
    els.push(heading);
  }
  tag(
    map,
    els,
    'diagramId',
    id,
    name === 'create_diagram'
      ? {
          title,
          nodes: a.nodes,
          edges: a.edges ?? [],
          direction: a.direction,
          groups: a.groups,
        }
      : { title, mermaid: source },
  );
  return {
    diagramId: id,
    elementIds: els.map((e) => e.id),
    bounds: boundsOf(els),
  };
}
export function slides(map) {
  return values(map)
    .filter((el) => el.type === 'frame')
    .sort((a, b) => (a.customData?.slideOrder ?? a.x) - (b.customData?.slideOrder ?? b.x))
    .map((el, i) => ({
      frameId: el.id,
      name: el.name,
      order: i + 1,
      bounds: boundsOf([el]),
      presenterNotes: el.customData?.presenterNotes ?? '',
      steps: el.customData?.steps ?? [],
      elementCount: values(map).filter((e) => e.frameId === el.id).length,
    }));
}
function frameFor(map, a) {
  const frame = map.get(a.frameId ?? a.slideId);
  if (frame?.type !== 'frame') throw Error('Unknown slide frame');
  return frame;
}
function duplicate(map, els, dx, dy) {
  const refs = new Map(els.map((el) => [el.id, newId()])),
    groupIds = new Map();
  const copies = els.map((el) => {
    const c = structuredClone(el);
    Object.assign(c, {
      id: refs.get(el.id),
      x: el.x + dx,
      y: el.y + dy,
      version: 1,
      index: null,
    });
    c.groupIds = (c.groupIds ?? []).map((id) => {
      if (!groupIds.has(id)) groupIds.set(id, newId());
      return groupIds.get(id);
    });
    c.boundElements = (c.boundElements ?? [])
      .filter((r) => refs.has(r.id))
      .map((r) => ({ ...r, id: refs.get(r.id) }));
    if (c.containerId) c.containerId = refs.get(c.containerId) ?? null;
    if (c.frameId) c.frameId = refs.get(c.frameId) ?? c.frameId;
    for (const k of ['startBinding', 'endBinding'])
      if (c[k]) c[k] = refs.has(c[k].elementId) ? { ...c[k], elementId: refs.get(c[k].elementId) } : null;
    if (c.customData?.steps)
      c.customData.steps = c.customData.steps.map((s) => ({
        ...s,
        elementIds: s.elementIds.map((id) => refs.get(id)).filter(Boolean),
      }));
    for (const key of ['chartId', 'diagramId', 'tableId'])
      if (c.customData?.[key]) {
        const id = c.customData[key];
        if (!groupIds.has(id)) groupIds.set(id, newId());
        c.customData[key] = groupIds.get(id);
      }
    map.set(c.id, c);
    return c;
  });
  return copies;
}
export function transformElements(map, a, edit) {
  let els = a.elementIds
    ? a.elementIds.map((id) => {
        if (!map.has(id)) throw Error('Unknown element ' + id);
        return map.get(id);
      })
    : values(map).filter(
        (e) =>
          (a.groupId && e.groupIds?.includes(a.groupId)) ||
          ['chartId', 'tableId', 'diagramId'].some((k) => a[k] && e.customData?.[k] === a[k]) ||
          (a.frameId && (e.frameId === a.frameId || e.id === a.frameId)),
      );
  if (!els.length || !a.operations?.length) throw Error('Select elements and supply operations');
  const groups = new Set(els.flatMap((e) => e.groupIds ?? [])),
    ids = new Set(els.map((e) => e.id));
  for (const e of values(map))
    if (e.groupIds?.some((id) => groups.has(id)) || ids.has(e.frameId)) ids.add(e.id);
  for (const e of values(map))
    if (
      e.startBinding &&
      e.endBinding &&
      ids.has(e.startBinding.elementId) &&
      ids.has(e.endBinding.elementId)
    )
      ids.add(e.id);
  els = values(map).filter((e) => ids.has(e.id) || ids.has(e.containerId));
  for (const op of a.operations) {
    const rect = boundsOf(els),
      cx = rect.x + rect.width / 2,
      cy = rect.y + rect.height / 2;
    const kind = op.type ?? op.operation;
    if (kind === 'duplicate') {
      els = duplicate(map, els, op.dx ?? rect.width + 32, op.dy ?? 0);
      continue;
    }
    const updates = els
      .filter((e) => !e.containerId)
      .map((el) => {
        const p = { id: el.id },
          x = el.x + el.width / 2 - cx,
          y = el.y + el.height / 2 - cy;
        if (kind === 'move')
          Object.assign(p, {
            x: el.x + (op.dx ?? op.x ?? 0),
            y: el.y + (op.dy ?? op.y ?? 0),
          });
        else if (kind === 'scale') {
          const scale = op.factor ?? op.scale;
          if (!(scale > 0)) throw Error('scale requires a positive factor');
          Object.assign(p, {
            x: cx + (el.x - cx) * scale,
            y: cy + (el.y - cy) * scale,
            width: el.width * scale,
            height: el.height * scale,
          });
          if (el.points) p.points = el.points.map(([x, y]) => [x * scale, y * scale]);
          if (el.fontSize) p.fontSize = el.fontSize * scale;
        } else if (kind === 'rotate') {
          if (!Number.isFinite(op.degrees)) throw Error('rotate requires degrees');
          const angle = (op.degrees * Math.PI) / 180;
          Object.assign(p, {
            angle: el.angle + angle,
            x: cx + x * Math.cos(angle) - y * Math.sin(angle) - el.width / 2,
            y: cy + x * Math.sin(angle) + y * Math.cos(angle) - el.height / 2,
          });
        } else if (kind === 'flip') {
          const vertical = op.axis === 'vertical' || op.axis === 'y',
            center = op.mirrorAt ?? (vertical ? cy : cx);
          if (vertical) {
            p.y = 2 * center - el.y - el.height;
          } else {
            p.x = 2 * center - el.x - el.width;
          }
          if (el.points) p.points = el.points.map(([x, y]) => (vertical ? [x, -y] : [-x, y]));
        } else throw Error('Unknown transform operation ' + kind);
        return p;
      });
    if (updates.length) edit(map, { update: updates });
  }
  return { elementIds: els.map((e) => e.id), bounds: boundsOf(els) };
}
export function layoutIssues(els) {
  const issues = [],
    byId = new Map(els.map((e) => [e.id, e]));
  const outside = (a, b) =>
    a.x < b.x - 1 ||
    a.y < b.y - 1 ||
    a.x + a.width > b.x + b.width + 1 ||
    a.y + a.height > b.y + b.height + 1;
  const texts = [];
  for (const e of els) {
    let bounds = e;
    if (e.type === 'text') {
      const height = (e.text ?? '').split('\n').length * e.fontSize * (e.lineHeight || 1.25);
      if (Math.abs(height - e.height) > 1 || e.lineHeight < 1 || e.lineHeight > 2)
        issues.push({ type: 'text_metrics', elementIds: [e.id] });
      if (e.fontSize < 14) issues.push({ type: 'small_text', elementIds: [e.id] });
      bounds = { ...e, height: Math.max(e.height, height) };
      texts.push(bounds);
    }
    const frame = byId.get(e.frameId),
      owner = byId.get(e.containerId);
    if (frame && outside(bounds, frame)) issues.push({ type: 'outside_frame', elementIds: [e.id, frame.id] });
    if (owner && owner.type !== 'arrow' && outside(bounds, owner))
      issues.push({ type: 'text_overflow', elementIds: [e.id, owner.id] });
  }
  texts.sort((a, b) => a.x - b.x);
  for (let i = 0; i < texts.length; i++)
    for (let j = i + 1; j < texts.length && texts[j].x < texts[i].x + texts[i].width; j++) {
      if (texts[j].y < texts[i].y + texts[i].height && texts[j].y + texts[j].height > texts[i].y)
        issues.push({
          type: 'text_overlap',
          elementIds: [texts[i].id, texts[j].id],
        });
      if (issues.length >= 100) return [...issues, { type: 'check_incomplete' }];
    }
  // Test the actual segments, not the arrow's bounding box (which would flag
  // labels safely inside the empty corner of an orthogonal route).
  const crosses = (a, b, r) => {
    let enter = 0, exit = 1;
    for (const [k, lo, hi] of [[0, r.x + 1, r.x + r.width - 1], [1, r.y + 1, r.y + r.height - 1]]) {
      const d = b[k] - a[k];
      if (!d) { if (a[k] < lo || a[k] > hi) return false; }
      else {
        const t1 = (lo - a[k]) / d, t2 = (hi - a[k]) / d;
        enter = Math.max(enter, Math.min(t1, t2));
        exit = Math.min(exit, Math.max(t1, t2));
        if (enter > exit) return false;
      }
    }
    return true;
  };
  for (const arrow of els.filter(e => e.type === 'arrow' && !e.angle)) {
    const points = (arrow.points ?? []).map(([x, y]) => [x + arrow.x, y + arrow.y]);
    for (const label of texts) {
      if (label.containerId === arrow.id) continue;
      if (points.some((p, i) => i && crosses(points[i - 1], p, label)))
        issues.push({ type: 'arrow_text_overlap', elementIds: [arrow.id, label.id] });
      if (issues.length >= 100) return [...issues, { type: 'check_incomplete' }];
    }
  }
  return issues;
}
function table(a, x, y) {
  if (!a.columns?.length || !Array.isArray(a.rows)) throw Error('Supply columns and rows');
  const data = [a.columns, ...a.rows],
    measure = document.createElement('canvas').getContext('2d');
  measure.font = '18px sans-serif';
  const widths = a.columns.map((_, i) =>
    Math.min(420, Math.max(96, ...data.map((r) => measure.measureText(String(r[i] ?? '')).width + 32))),
  );
  const result = [];
  for (const [row, r] of data.entries()) {
    if (!Array.isArray(r) || r.length !== widths.length) throw Error('Each row must match the columns');
    let left = x;
    r.forEach((cell, col) => {
      result.push(
        box(
          left,
          y + row * 52,
          widths[col],
          52,
          cell,
          row === 0
            ? (a.headerColor ?? palette[1])
            : a.highlightRows?.includes(row) || col === a.highlightColumn
              ? palette[0]
              : a.zebra && row % 2 === 0
                ? '#f1f3f5'
                : 'transparent',
        ),
      );
      left += widths[col];
    });
  }
  return result;
}
function chart(a, x, y) {
  const kind = a.type ?? a.chartType,
    labels = a.categories ?? a.labels,
    series = a.series;
  if (
    !labels?.length ||
    !series?.length ||
    !series.every(
      (s) => Array.isArray(s.values) && s.values.length === labels.length && s.values.every(Number.isFinite),
    )
  )
    throw Error('Supply categories and series with matching numeric values');
  const drawings = [],
    w = a.width ?? 600,
    h = a.height ?? 320,
    gap = w / labels.length;
  const numbers = series.flatMap((s) => s.values),
    min = Math.min(0, ...numbers),
    max = Math.max(0, ...numbers);
  const sy = (v) => y + h - ((v - min) / (max - min || 1)) * h;
  const line = (x1, y1, x2, y2, color) => ({
    type: 'line',
    x: x1,
    y: y1,
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
    points: [
      [0, 0],
      [x2 - x1, y2 - y1],
    ],
    strokeColor: color,
  });
  if (kind === 'pie' || kind === 'donut') {
    const vals = series[0].values,
      sum = vals.reduce((v, n) => v + n, 0),
      r = Math.min(w, h) / 2,
      cx = x + r,
      cy = y + r;
    if (sum <= 0 || vals.some((v) => v < 0))
      throw Error('Pie values must be nonnegative with a positive total');
    let angle = -Math.PI / 2;
    vals.forEach((v, i) => {
      if (!v) return;
      const arc = (v / sum) * 2 * Math.PI,
        n = Math.max(2, Math.ceil(arc * 14)),
        p = [[0, 0]];
      for (let j = 0; j <= n; j++)
        p.push([Math.cos(angle + (arc * j) / n) * r, Math.sin(angle + (arc * j) / n) * r]);
      p.push([0, 0]);
      drawings.push(
        {
          type: 'line',
          x: cx,
          y: cy,
          width: r * 2,
          height: r * 2,
          points: p,
          fillStyle: 'solid',
          backgroundColor: palette[i % 5],
        },
        text(x + 2 * r + 20, y + 28 * i, labels[i] + ' · ' + v),
      );
      angle += arc;
    });
    if (kind === 'donut')
      drawings.push({
        ...box(cx - r * 0.45, cy - r * 0.45, r * 0.9, r * 0.9, undefined, '#ffffff'),
        type: 'ellipse',
        strokeColor: 'transparent',
      });
    return drawings;
  }
  if (kind === 'funnel') {
    const vals = series[0].values,
      m = Math.max(...vals);
    if (m <= 0 || vals.some((v) => v < 0)) throw Error('Funnel values must be nonnegative');
    vals.forEach((v, i) => {
      const cw = (v / m) * w;
      drawings.push(
        box(x + (w - cw) / 2, y + i * 52, Math.max(1, cw), 48, labels[i] + ' · ' + v, palette[i % 5]),
      );
    });
    return drawings;
  }
  if (!['column', 'bar', 'line', 'area', 'scatter', 'waterfall'].includes(kind))
    throw Error('Unknown chart type');
  series.forEach((s, k) => {
    let prev,
      total = 0;
    const col = s.color ?? palette[k % 5];
    const accum = s.values.reduce((p, v) => [...p, p.at(-1) + v], [0]),
      range = Math.max(...accum) - Math.min(...accum) || 1;
    s.values.forEach((v, i) => {
      const mid = x + (i + 0.5) * gap;
      if (kind === 'line' || kind === 'area' || kind === 'scatter') {
        const pt = [mid, sy(v)];
        if (prev && kind !== 'scatter') drawings.push(line(...prev, ...pt, col));
        if (prev && kind === 'area')
          drawings.push({
            type: 'line',
            x: prev[0],
            y: prev[1],
            points: [
              [0, 0],
              [pt[0] - prev[0], pt[1] - prev[1]],
              [pt[0] - prev[0], sy(0) - prev[1]],
              [0, sy(0) - prev[1]],
              [0, 0],
            ],
            fillStyle: 'solid',
            backgroundColor: col,
            opacity: 40,
          });
        drawings.push({
          ...box(mid - 4, pt[1] - 4, 8, 8, undefined, col),
          type: 'ellipse',
        });
        prev = pt;
      } else if (kind === 'bar') {
        const scale = w / (max - min || 1),
          bh = h / labels.length / (series.length + 1);
        if (v)
          drawings.push(
            box(
              x + (Math.min(v, 0) - min) * scale,
              y + (i * h) / labels.length + k * bh,
              Math.abs(v) * scale,
              bh,
              undefined,
              col,
            ),
          );
      } else {
        const bw = gap / (series.length + 1);
        let y1 = sy(0),
          y2 = sy(v);
        if (kind === 'waterfall') {
          y1 = y + h - ((total - Math.min(...accum)) * h) / range;
          total += v;
          y2 = y + h - ((total - Math.min(...accum)) * h) / range;
        }
        if (v)
          drawings.push(
            box(x + i * gap + k * bw, Math.min(y1, y2), bw, Math.max(1, Math.abs(y2 - y1)), undefined, col),
          );
      }
      if (k === 0)
        drawings.push(
          kind === 'bar'
            ? text(x - 110, y + (i * h) / labels.length, labels[i], 14)
            : text(x + i * gap, y + h + 8, labels[i], 14),
        );
    });
    if (s.name) drawings.push(text(x + k * 150, y + h + 42, s.name));
  });
  return drawings;
}
export async function generateContent(name, a, map, files, edit, parse) {
  if (['create_diagram', 'create_mermaid_diagram'].includes(name))
    return diagram(name, a, map, files, edit, parse);
  if (name === 'compose_slides') {
    if (!a.slides?.length) throw Error('Supply slides');
    const results = [];
    for (const slide of a.slides)
      results.push(
        await generateContent('compose_slide', { ...a.defaults, ...slide }, map, files, edit, parse),
      );
    return { slides: results };
  }
  if (['create_slide', 'compose_slide'].includes(name)) {
    const { x, y } = coords(map, a),
      width = a.width ?? 1280,
      height = a.height ?? 720;
    const { added } = draw(
      map,
      [
        {
          type: 'frame',
          name: a.name ?? a.title ?? 'Slide ' + (slides(map).length + 1),
          x,
          y,
          width,
          height,
        },
      ],
      null,
      edit,
    );
    const frame = map.get(added[0].id);
    frame.customData = {
      slideOrder: slides(map).length,
      presenterNotes: a.presenterNotes ?? '',
    };
    if (name === 'compose_slide') {
      const nodes = [];
      const layout =
        a.layout ??
        ['quote', 'steps', 'stats', 'cards', 'columns', 'bullets', 'chart', 'diagram', 'table'].find(
          (k) => a[k],
        ) ??
        (a.body ? 'bullets' : 'title');
      if (
        ![
          'title',
          'section',
          'bullets',
          'cards',
          'columns',
          'stats',
          'steps',
          'quote',
          'diagram',
          'chart',
          'table',
        ].includes(layout)
      )
        throw Error('Unknown slide layout: ' + layout);
      const hero = layout === 'title' || layout === 'section';
      const headingY = hero ? y + height * 0.38 : y + 40;
      if (a.title) nodes.push(text(x + 48, headingY, a.title, hero ? 54 : 40));
      if (a.subtitle) nodes.push(text(x + 48, headingY + 70, a.subtitle, 24));
      if (a.quote) nodes.push(text(x + 80, y + height * 0.4, a.quote, 36));
      if (a.body) nodes.push(text(x + 64, hero ? headingY + 150 : y + 160, a.body, 24));
      const items = a[layout] ?? a.items ?? [];
      if (Array.isArray(items)) {
        const columns = ['columns', 'stats', 'steps'].includes(layout)
          ? Math.max(1, items.length)
          : layout === 'cards'
            ? 2
            : 1;
        const cellWidth = (width - 96) / columns;
        items.forEach((v, index) => {
          const label =
            typeof v === 'string'
              ? v
              : [v.title ?? v.label, v.value, v.body ?? v.text].filter((j) => j != null).join('\n');
          const left = x + 48 + (index % columns) * cellWidth;
          const top = y + (a.body ? 232 : 170) + Math.floor(index / columns) * 96;
          if (layout === 'bullets') nodes.push(text(left, top, '• ' + label, 24));
          else
            nodes.push(
              box(
                left,
                top,
                cellWidth - 16,
                layout === 'columns' ? height * 0.45 : 78,
                layout === 'steps' ? index + 1 + '. ' + label : label,
                palette[index % palette.length],
              ),
            );
        });
      }
      if (nodes.length) draw(map, nodes, frame.id, edit);
      for (const [field, kind] of [
        ['diagram', 'create_diagram'],
        ['chart', 'create_chart'],
        ['table', 'create_table'],
      ])
        if (a[field])
          await generateContent(
            kind,
            { ...a[field], frameId: frame.id, x: x + 48, y: y + 170 },
            map,
            files,
            edit,
            parse,
          );
    }
    return {
      frameId: frame.id,
      bounds: boundsOf([frame]),
      safeArea: {
        x: x + 48,
        y: y + 64,
        width: width - 96,
        height: height - 112,
      },
    };
  }
  if (['update_slide', 'duplicate_slide', 'delete_slide', 'set_slide_animations'].includes(name)) {
    const frame = frameFor(map, a),
      children = values(map).filter((e) => e.frameId === frame.id);
    if (name === 'delete_slide') return edit(map, { delete: [frame.id, ...children.map((e) => e.id)] });
    if (name === 'duplicate_slide') {
      const [copy] = duplicate(map, [frame, ...children], frame.width + 64, 0);
      copy.customData.slideOrder = slides(map).length;
      return { frameId: copy.id };
    }
    if (name === 'set_slide_animations') {
      if (
        !Array.isArray(a.steps) ||
        a.steps.some(
          (s) => !Array.isArray(s.elementIds) || s.elementIds.some((id) => map.get(id)?.frameId !== frame.id),
        )
      )
        throw Error('Every reveal step must select elements on this slide');
      frame.customData = { ...frame.customData, steps: a.steps };
    } else {
      frame.name = a.name ?? a.title ?? frame.name;
      frame.customData = {
        ...frame.customData,
        presenterNotes: a.presenterNotes ?? frame.customData?.presenterNotes,
        slideOrder: a.order ?? frame.customData?.slideOrder,
      };
    }
    return { frameId: frame.id };
  }
  const key = name === 'create_chart' ? 'chartId' : 'tableId',
    replace = a.replaceChartId ?? a.replaceTableId;
  const old = replace ? requireMembers(map, key, replace) : [],
    { x, y } = coords(map, a, old),
    frameId = a.frameId ?? old[0]?.frameId;
  if (name === 'add_image') {
    const url = a.dataUrl ?? a.url;
    const m = /^data:(image\/(?:png|jpeg|gif|webp|svg\+xml));base64,([\w+/=]+)$/i.exec(url ?? '');
    if (!m || m[2].length > (8 * 1024 * 1024 * 4) / 3 + 4)
      throw Error('Supply an embedded PNG, JPEG, GIF, WebP or SVG data URL up to 8 MiB');
    const img = new Image();
    img.src = url;
    await img.decode();
    const width =
        a.width ?? (a.height ? (a.height * img.naturalWidth) / img.naturalHeight : img.naturalWidth),
      height = a.height ?? (width * img.naturalHeight) / img.naturalWidth;
    const fileId = newId();
    files[fileId] = {
      id: fileId,
      dataURL: url,
      mimeType: m[1],
      created: Date.now(),
    };
    const { added } = draw(map, [{ type: 'image', x, y, width, height, fileId }], frameId, edit);
    return { elementId: added[0].id, fileId, width, height };
  }
  let skeletons = [];
  if (name === 'create_sticky_notes') {
    if (!a.clusters?.length) throw Error('Supply clusters with notes');
    const side = a.noteSize ?? 148,
      per = a.notesPerRow ?? 3,
      cols = a.columns ?? a.clusters.length;
    if (![side, per, cols].every((v) => Number.isInteger(v) && v > 0)) throw Error('Invalid note layout');
    let rowY = y + (a.title ? 48 : 0),
      rowH = 0;
    if (a.title) skeletons.push(text(x, y, a.title, 26));
    a.clusters.forEach((c, i) => {
      if (!Array.isArray(c.notes) || !c.notes.length || (c.color && !colors[c.color]))
        throw Error('Each cluster needs notes and a supported color');
      if (i && i % cols === 0) {
        rowY += rowH + 32;
        rowH = 0;
      }
      const left = x + (i % cols) * (per * (side + 16) + 40);
      if (c.title) skeletons.push(text(left, rowY, c.title, 22));
      c.notes.forEach((n, j) =>
        skeletons.push({
          ...box(
            left + (j % per) * (side + 16),
            rowY + 40 + Math.floor(j / per) * (side + 16),
            side,
            side,
            n,
            colors[c.color] ?? palette[i % 5],
          ),
          type: 'stickynote',
        }),
      );
      rowH = Math.max(rowH, 40 + Math.ceil(c.notes.length / per) * (side + 16));
    });
  } else if (name === 'create_table') skeletons = table(a, x, y);
  else if (name === 'create_chart') skeletons = chart(a, x, y);
  else throw Error('Unknown scene tool ' + name);
  if (name !== 'create_sticky_notes' && a.title) skeletons.unshift(text(x, y - 34, a.title, 24));
  if (old.length) edit(map, { delete: old.map((e) => e.id) });
  const { els, added } = draw(map, skeletons, frameId, edit);
  if (name === 'create_sticky_notes') return { added, elementIds: els.map((e) => e.id) };
  const id = replace ?? newId();
  tag(map, els, key, id, { title: a.title });
  return { [key]: id, added, elementIds: els.map((e) => e.id) };
}
