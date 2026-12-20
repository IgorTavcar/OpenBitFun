// Local presentation while the host hands a running turn over to its successor.
// Keep each submission separate from the active turn, including across pane swaps.
import { signal } from "nsh";
import type { SubmitUserMessageResult, TranscriptTurnView } from "./api";
import type { ImageAttachment } from "./attachmentStore";

export interface SteeringBubble {
  sessionKey: string;
  turnId: string;
  text: string;
  images: ImageAttachment[];
  createdAt: number;
}

const bubbles = signal<SteeringBubble[]>([]);

export function steeringBubblesFor(sessionKey: string | null): SteeringBubble[] {
  return bubbles().filter(bubble => bubble.sessionKey === sessionKey);
}

export function showSteeringBubble(bubble: SteeringBubble): void {
  bubbles.update(current => current.some(item => item.sessionKey === bubble.sessionKey && item.turnId === bubble.turnId)
    ? current : [...current, bubble]);
}

export function dismissSteeringBubble(sessionKey: string, turnId?: string): void {
  bubbles.update(current => {
    const next = current.filter(bubble => bubble.sessionKey !== sessionKey || (turnId !== undefined && bubble.turnId !== turnId));
    return next.length === current.length ? current : next;
  });
}

/** Returns true when the turn-start event or history owns the optimistic-to-live handoff. */
export function applySteeringReceipt(
  bubble: SteeringBubble, result: SubmitUserMessageResult, shownAtSend: boolean, activeTurnId?: string,
): boolean {
  if (result.outcome === "started" && result.turnId === bubble.turnId && shownAtSend) return true;
  if (result.outcome === "steered" && result.queueItemId === bubble.turnId) {
    // The host can have a newer policy than the one the composer displayed.
    if (!shownAtSend && activeTurnId === result.turnId) showSteeringBubble(bubble);
  } else {
    // Ordinary queueing, refusal, or an older host that steers inline.
    dismissSteeringBubble(bubble.sessionKey, bubble.turnId);
  }
  return false;
}

export function reconcileSteeringBubbles(sessionKey: string, turns: readonly TranscriptTurnView[]): void {
  for (const bubble of steeringBubblesFor(sessionKey)) {
    if (turns.some(turn => turn.turnId === bubble.turnId && turn.settled)) {
      dismissSteeringBubble(sessionKey, bubble.turnId);
    }
  }
}
