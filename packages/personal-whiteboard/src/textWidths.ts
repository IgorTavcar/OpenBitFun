import { restoreElements } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import { Fonts } from '@excalidraw/excalidraw/fonts/Fonts';

// Excalidraw measures plain text. Convert only explicit breaks, before measuring.
export function normalizeLineBreaks(text: string) {
  return text.replace(/<br\s*(?:\/\s*)?>/gi, '\n');
}

// The padded label must fit inside the shape's inscribed rectangle.
export function minimumLabelBox(type: string, width: number, height: number) {
  const factor = type === 'diamond' ? 2 : type === 'ellipse' ? Math.SQRT2 : 1;
  return { width: (width + 12) * factor, height: (height + 12) * factor };
}

// The editor caches each label in a canvas sized from its saved width. A
// fallback font can measure much narrower than the final handwritten face.
export async function fitTextWidths(elements: readonly ExcalidrawElement[], unchanged?: ReadonlySet<ExcalidrawElement>) {
  // Measure just the displayed lines, without rewrapping them against a
  // container. Keep the original bindings, revisions and manual line breaks.
  const lines = elements.flatMap(el => {
    if (el.type !== 'text' || el.isDeleted || el.autoResize === false || unchanged?.has(el)) return [];
    return typeof el.text === 'string' && el.text ? [{ ...el, originalText: el.text }] : [];
  });
  if (!lines.length) return elements;
  await Fonts.loadElementsFonts(lines);
  const measured = restoreElements(lines, null, { repairBindings: true, refreshDimensions: true });
  const byId = new Map(measured.map(el => [el.id, el]));
  return elements.map(el => {
    const size = byId.get(el.id);
    if (el.type !== 'text' || !size || !(size.width > el.width)) return el;
    // Restoring an unbound, middle-centered label assumes its width is current.
    const x = el.textAlign === 'center' ? el.x + (el.width - size.width) / 2 : size.x;
    return { ...el, x, y: size.y, width: size.width };
  });
}
