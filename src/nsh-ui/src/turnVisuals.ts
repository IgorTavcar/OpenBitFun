// Ephemeral animation cues from the already admitted live stream. Never store
// transcript text, infer a successful outcome from disappearance, or replay a
// start/completion animation when a pane hydrates its journal.
import { signal, untracked } from "nsh";
import type { LiveToolItem } from "./liveToolEvents";

type Phase = "thinking" | "waiting";
interface TurnVisual { turn: string; phase: Phase }
interface TurnCue { key: string; kind: "started" | "completed" | "failed" | "interrupted" | "cancelled" }
export const turnVisuals = signal<ReadonlyMap<string, TurnVisual>>(new Map());
export const turnCue = signal<TurnCue | null>(null);

export function showTurnPhase(key: string, turn: string | null, phase?: Phase): void {
  const current = untracked(turnVisuals);
  const previous = current.get(key);
  if (previous?.phase === phase && (!phase || previous?.turn === turn)) return;
  const next = new Map(current);
  if (turn && phase) next.set(key, { turn, phase });
  else next.delete(key);
  turnVisuals.set(next);
}

export function showToolPhase(key: string, turn: string | null, tools: readonly LiveToolItem[]): void {
  const pending = tools.some(({ status }) =>
    status === "running" || status === "queued" || status === "waiting" || status === "confirmation");
  showTurnPhase(key, turn, pending ? "waiting" : undefined);
}
