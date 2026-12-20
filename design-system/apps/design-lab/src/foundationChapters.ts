import type { MessageKey } from "./i18n/messages";

/* The Foundations chapters. One list, two consumers: the page renders each entry as a section, and
   the rail renders the same entries as the children of the Foundations route, so the tree in the
   rail and the document can never drift apart. */
export const foundationSections = [
  { id: "colors", label: "nav.colors", note: "design.colorNote" },
  { id: "type", label: "design.type", note: "design.typeNote" },
  { id: "space", label: "design.space", note: "design.spaceNote" },
  { id: "shape", label: "design.shape", note: "design.shapeNote" },
  { id: "motion", label: "design.motion", note: "design.motionNote" },
  { id: "accessibility", label: "design.accessibility", note: "design.accessibilityNote" },
] as const satisfies readonly { id: string; label: MessageKey; note: MessageKey }[];

export type FoundationSectionId = typeof foundationSections[number]["id"];

export function getFoundationChapter(hash: string): FoundationSectionId | undefined {
  const match = /^#foundations\/([^/]+)$/i.exec(hash);
  const id = match?.[1]?.toLowerCase();
  return foundationSections.find(section => section.id === id)?.id;
}
