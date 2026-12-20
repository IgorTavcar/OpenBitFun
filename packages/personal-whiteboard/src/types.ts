export interface AssistBoardNote {
  id: string; text: string; x: number; y: number; width: number; height: number; group?: string;
}
export interface AssistBoardEdit {
  id: string; text?: string; x?: number; y?: number; group?: string;
  /** 1-based position inside `group`; compose turns leave layout to the client. */
  order?: number;
}
/** Scope selected by the user for one whiteboard request. */
export interface AssistBoardRequest { version: 1; scope: 'selection' | 'viewport' | 'board' }
export interface AssistBoardNewNote { ref: string; text: string; group?: string; order?: number }
export interface AssistBoardArrow { from: string; to: string; label?: string }
export interface AssistBoardCreates { notes?: AssistBoardNewNote[]; arrows?: AssistBoardArrow[]; mermaid?: string }
/** Visible drawing data only. Bindings never pull unselected objects into a request. */
export interface AssistBoardElement {
  id: string; type: string; x: number; y: number; width: number; height: number; angle: number;
  version: number; versionNonce: number;
  text?: string; points?: readonly (readonly [number, number])[]; groupIds: readonly string[];
  containerId?: string; frameId?: string;
  startBinding?: string; endBinding?: string;
  startOutsideSelection?: boolean; endOutsideSelection?: boolean;
  startArrowhead?: string | null; endArrowhead?: string | null;
  strokeColor: string; backgroundColor: string;
}
export interface AssistBoardSelection {
  version: 1;
  elements: AssistBoardElement[];
  imageDataUrl: string;
}
export interface AssistContext {
  documentId: string; title: string; selectedNotes: AssistBoardNote[];
  boardSelection?: AssistBoardSelection; boardRequest: AssistBoardRequest;
}
export type ModuleShape = 'rectangle' | 'ellipse' | 'diamond';
export interface DrawingEdit {
  id: string;
  text?: string;
  shape?: ModuleShape;
  strokeColor?: string;
  backgroundColor?: string;
  from?: string;
  to?: string;
}
export interface AssistResult { summary: string; drawingEdits?: DrawingEdit[]; boardEdits?: AssistBoardEdit[]; boardCreates?: AssistBoardCreates }
