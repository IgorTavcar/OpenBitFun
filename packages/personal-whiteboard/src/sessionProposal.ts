import { convertToExcalidrawElements, newElementWith } from "@excalidraw/excalidraw";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { arrowElements, boundsOf, clearSpot, planLayout } from "./boardCompose";
import { planDrawingChanges, validateEdits } from "./drawingEdits";
import type { AssistResult } from "./types";

export interface ScenePatch {
  upsert: ExcalidrawElement[];
  fields: Record<string, (keyof ExcalidrawElement)[]>;
  delete: string[];
  order: string[];
  files: import("@excalidraw/excalidraw/types").BinaryFiles;
}
export interface SceneProposal {
  id: string;
  revisions: [string, number, number][];
  proposal: AssistResult & { scenePatch?: ScenePatch };
}

// Keep unselected objects in their original layer slots and merge only fields that
// changed in the isolated snapshot. Selection export can omit external bindings.
function applyPatch(current: readonly ExcalidrawElement[], captured: Map<string, ExcalidrawElement>, patch: ScenePatch) {
  const known = new Map(captured);
  const existing = new Set(current.map(e => e.id));
  const removed = new Set(patch.delete);
  for (const id of removed) {
    if (!captured.has(id)) throw new Error("stale");
    known.delete(id);
  }
  for (const el of patch.upsert) {
    const old = captured.get(el.id);
    if (removed.has(el.id) || (!old && existing.has(el.id))) throw new Error("stale");
    if (!old) { known.set(el.id, el); continue; }
    const fields = patch.fields[el.id];
    if (!Array.isArray(fields) || fields.includes("id")) throw new Error("Invalid scene patch");
    const modified = Object.fromEntries(fields.map(key => [key, el[key]]));
    if (fields.includes("boundElements")) {
      modified.boundElements = [
        ...(old.boundElements ?? []).filter(ref => !captured.has(ref.id)),
        ...(el.boundElements ?? []),
      ];
    }
    known.set(el.id, {...old, ...modified} as ExcalidrawElement);
  }
  for (const el of current) {
    if (captured.has(el.id)) continue;
    if (removed.has(el.frameId ?? "") || (el.type === "text" && removed.has(el.containerId ?? "")) ||
        (el.type === "arrow" && [el.startBinding, el.endBinding].some(b => b && removed.has(b.elementId))) ||
        el.boundElements?.some(ref => removed.has(ref.id))) throw new Error("stale");
  }
  if (new Set(patch.order).size !== known.size || patch.order.length !== known.size) throw new Error("Invalid layer order");
  const ordered = patch.order.map(id => {
    const el = known.get(id);
    if (!el) throw new Error("Invalid scene element");
    return el;
  });
  // Preserve unrelated objects and concurrent additions to the live document.
  const sorted: ExcalidrawElement[] = [];
  let next = 0;
  for (const el of current) {
    if (!captured.has(el.id)) sorted.push(el);
    else if (!removed.has(el.id) && next < ordered.length) sorted.push(ordered[next++]);
  }
  sorted.push(...ordered.slice(next));
  return sorted;
}

// An independent drawing can be inserted again even after its original canvas was cleared.
// Edits, deletions, layer moves and bindings to existing objects still need their captured revisions.
function independentDrawing(patch: ScenePatch, revisions: SceneProposal["revisions"]) {
  if (!patch.upsert.length || patch.delete.length || Object.keys(patch.fields).length) return null;
  const added = new Map(patch.upsert.map(el => [el.id, el]));
  if (revisions.some(([id]) => added.has(id))) return null;
  for (const el of added.values()) {
    if ((el.frameId && !added.has(el.frameId)) ||
        (el.type === "text" && el.containerId && !added.has(el.containerId)) ||
        ("startBinding" in el && [el.startBinding, el.endBinding].some(b => b && !added.has(b.elementId))) ||
        el.boundElements?.some(ref => !added.has(ref.id))) return null;
  }
  const originalOrder = patch.order.filter(id => !added.has(id));
  if (originalOrder.length !== revisions.length || originalOrder.some((id, i) => id !== revisions[i][0])) return null;
  const ordered = patch.order.filter(id => added.has(id));
  if (ordered.length !== added.size || new Set(ordered).size !== added.size) throw new Error("Invalid layer order");
  return ordered.map(id => added.get(id)!);
}

// Older note/Mermaid receipts recorded only the proposal ID. When element IDs were generated
// locally, recognize an intact drawing by its shapes, labels, and connected endpoints.
function containsLegacyDrawing(current: readonly ExcalidrawElement[], created: ExcalidrawElement[], base: Set<string>) {
  function counts(elements: readonly ExcalidrawElement[], candidates: readonly ExcalidrawElement[]) {
    const byId = new Map(elements.map(el => [el.id, el]));
    const label = (el?: ExcalidrawElement) => {
      const text = el?.type === "text" ? el : byId.get(el?.boundElements?.find(ref => ref.type === "text")?.id ?? "");
      return text?.type === "text" ? text.originalText : "";
    };
    const endpoint = (id?: string | null) => {
      const owner = id ? byId.get(id) : undefined;
      return owner && [owner.type, label(owner)];
    };
    const result = new Map<string, number>();
    for (const el of candidates) {
      const text = label(el);
      // The editor remeasures labels and reroutes arrows on load.
      const size = text || el.type === "arrow" ? null : [Math.round(el.width), Math.round(el.height)];
      const key = JSON.stringify([el.type, text, size,
        el.type === "text" && endpoint(el.containerId),
        el.type === "arrow" && endpoint(el.startBinding?.elementId),
        el.type === "arrow" && endpoint(el.endBinding?.elementId)]);
      result.set(key, (result.get(key) ?? 0) + 1);
    }
    return result;
  }
  const live = current.filter(el => !base.has(el.id) && !el.customData?.openbitfunProposalId);
  if (!created.length || live.length < created.length) return false;
  const actual = counts(current, live);
  const expected = counts([...current, ...created], created);
  return [...expected].every(([key, n]) => (actual.get(key) ?? 0) >= n);
}

/** Build a single undoable scene update against the current editor after any async Mermaid conversion. */
export function applySceneProposal(
  current: readonly ExcalidrawElement[],
  review: SceneProposal,
  diagram: ExcalidrawElement[],
  previouslyApplied: boolean,
) {
  const existing = new Map(current.map((el) => [el.id, el]));
  const proposal = review.proposal,
    creates = proposal.boardCreates;
  const baseIds = new Set(review.revisions.map(([id]) => id));
  const patch = proposal.scenePatch;
  // Moving or editing a placed drawing does not change its identity. Even a partial
  // drawing belongs to the user; replaying the whole proposal would duplicate it.
  if (patch?.upsert.some(el => !baseIds.has(el.id) && existing.has(el.id)) ||
      (!patch && current.some(el => el.customData?.openbitfunProposalId === review.id))) return null;
  const captured = new Map<string, ExcalidrawElement>();
  for (const [id, version, nonce] of review.revisions) {
    const el = existing.get(id);
    if (el?.version === version && el.versionNonce === nonce) captured.set(id, el);
  }
  const stale = captured.size !== review.revisions.length;
  if (patch) {
    if (previouslyApplied || stale) {
      const drawing = independentDrawing(patch, review.revisions);
      if (drawing) {
        const box = boundsOf(drawing)!;
        const spot = clearSpot(box, current);
        const dx = spot.x - box.x, dy = spot.y - box.y;
        // Recover the original IDs so later chat edits can still address the restored drawing.
        return [...current, ...drawing.map(el => ({ ...el, x: el.x + dx, y: el.y + dy, index: null }))];
      }
    }
    if (stale) throw new Error("stale");
    return applyPatch(current, captured, patch);
  }
  if (stale) {
    const newNotes = new Set(creates?.notes?.map(note => note.ref));
    if (!creates || proposal.drawingEdits?.length ||
        creates.arrows?.some(arrow => !newNotes.has(arrow.from) || !newNotes.has(arrow.to))) throw new Error("stale");
  }
  if (proposal.boardEdits?.length) throw new Error("Unsupported native note edit");
  const edits = validateEdits(proposal.drawingEdits ?? [], {
    documentId: "",
    title: "",
    selectedNotes: [],
    boardRequest: { version: 1, scope: "selection" },
    boardSelection: {
      version: 1,
      imageDataUrl: "",
      elements: [...captured.values()].map((el) => ({
        ...el,
        containerId: el.type === "text" ? (el.containerId ?? undefined) : undefined,
        frameId: el.frameId ?? undefined,
        startBinding: el.type === "arrow" ? el.startBinding?.elementId : undefined,
        endBinding: el.type === "arrow" ? el.endBinding?.elementId : undefined,
      })),
    },
  });
  const scene = new Map(existing);
  for (const change of planDrawingChanges([...captured.values()], edits)) {
    for (const el of change.after) scene.set(el.id, el);
  }
  const scope = boundsOf([...captured.values()]);
  const layout = planLayout({
    notes: [],
    edits: [],
    newNotes: creates?.notes ?? [],
    scope,
    obstacles: [...scene.values()],
  });
  const refs = new Map<string, string>();
  for (const note of layout.notes) {
    if (refs.has(note.ref) || captured.has(note.ref)) throw new Error("Duplicate note reference");
    refs.set(note.ref, note.id);
    const objects = convertToExcalidrawElements(
      [
        {
          type: "rectangle",
          id: note.id,
          x: note.x,
          y: note.y,
          width: note.width,
          height: note.height,
          label: { text: note.text },
        },
      ],
      { regenerateIds: false },
    );
    for (const el of objects) scene.set(el.id, el);
  }
  for (const arrow of creates?.arrows ?? []) {
    const from = refs.get(arrow.from) ?? (captured.has(arrow.from) ? arrow.from : undefined);
    const to = refs.get(arrow.to) ?? (captured.has(arrow.to) ? arrow.to : undefined);
    if (!from || !to || from === to) throw new Error("Unknown arrow endpoint");
    for (const el of arrowElements([{ ...arrow, from, to, key: "" }], (id) => scene.get(id)))
      scene.set(el.id, el);
  }
  if (creates?.mermaid && !diagram.length) throw new Error("Unsupported Mermaid diagram");
  if (diagram.length) {
    const box = boundsOf([...scene.values()]);
    for (const el of diagram)
      scene.set(el.id, { ...el, x: el.x + (box ? box.x + box.width + 80 : 0), y: el.y + (box?.y ?? 0) });
  }
  // Sync reverse bindings only for changed arrows and labels, including their former endpoints.
  const owners = (el?: ExcalidrawElement) =>
    new Set(
      el?.type === "text"
        ? [el.containerId]
        : el?.type === "arrow"
          ? [el.startBinding?.elementId, el.endBinding?.elementId]
          : [],
    );
  for (const el of [...scene.values()]) {
    if (existing.get(el.id) === el || (el.type !== "text" && el.type !== "arrow")) continue;
    const oldOwners = owners(existing.get(el.id)),
      newOwners = owners(el);
    for (const id of new Set([...oldOwners, ...newOwners])) {
      const owner = id && scene.get(id);
      if (!owner) continue;
      const bound = owner.boundElements ?? [];
      const shouldBind = newOwners.has(id);
      if (bound.some((ref) => ref.id === el.id) === shouldBind) continue;
      scene.set(
        owner.id,
        newElementWith(owner, {
          boundElements: shouldBind
            ? [...bound, { id: el.id, type: el.type }]
            : bound.filter((ref) => ref.id !== el.id),
        }),
      );
    }
  }
  if (creates) {
    const created = [...scene.values()].filter(el => !existing.has(el.id));
    if (previouslyApplied && containsLegacyDrawing(current, created, baseIds)) return null;
    for (const el of created) scene.set(el.id, { ...el, customData: { ...el.customData, openbitfunProposalId: review.id } });
  }
  return [...scene.values()];
}
