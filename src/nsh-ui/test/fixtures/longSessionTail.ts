// A long local session's tail as the transcript view returns it: the last two turns
// summarize their tool detail, older turns page in before them, and one turn folds a
// single group of many steps — the shape a reader meets right after opening the session.
import type { TranscriptTurnView } from "../../src/api";

const STEP_COUNT = 120;
const PARAGRAPHS = 26;
const TOOL_NAMES = ["ExecCommand", "Read", "Searched", "Write", "ExecCommand"] as const;

function step(index: number) {
  return {
    kind: "tool" as const,
    roundIndex: index,
    tool: {
      id: `call_${index.toString().padStart(4, "0")}`,
      name: TOOL_NAMES[index % TOOL_NAMES.length]!,
      input: { cmd: `cd /work/repo && cargo test -p crate-${index} --lib -- step ${index} 2>&1 | tail -25` },
      status: "completed" as const,
      success: true,
      result: { chunk_id: `chunk_${index}`, completion: null, exit_code: 0 },
      startMs: 1,
      detailOmitted: true,
    },
  };
}

function paragraph(index: number) {
  return {
    kind: "text" as const,
    id: `text_${index}`,
    text: `Paragraph ${index}: the answer keeps going, one line after another, so the turn is taller than the viewport and a reader scrolls through it.\n`.repeat(3),
  };
}

export const TAIL_TURNS: TranscriptTurnView[] = [
  {
    turnId: "turn-25",
    turnIndex: 25,
    kind: "user_dialog",
    status: "done",
    settled: true,
    user: { id: "user_25", text: "So what is it actually doing?", timestampMs: 1 },
    items: [paragraph(0), step(0), step(1)],
  } as unknown as TranscriptTurnView,
  {
    turnId: "turn-26",
    turnIndex: 26,
    kind: "user_dialog",
    status: "done",
    settled: true,
    user: { id: "user_26", text: "Keep going and tell me where the time went.", timestampMs: 2 },
    items: [
      ...Array.from({ length: PARAGRAPHS }, (_, index) => paragraph(index)),
      ...Array.from({ length: STEP_COUNT }, (_, index) => step(index)),
      paragraph(PARAGRAPHS),
    ],
  } as unknown as TranscriptTurnView,
];

export const OLDER_TURNS: TranscriptTurnView[] = [
  {
    turnId: "turn-24",
    turnIndex: 24,
    kind: "user_dialog",
    status: "done",
    settled: true,
    user: { id: "user_24", text: "Older question", timestampMs: 0 },
    items: [paragraph(0), step(0)],
  } as unknown as TranscriptTurnView,
];

/** Card id of the folded group turn 26 draws: `explore:<key of its first step>`. */
export const FOLDED_GROUP_ID = "explore:tool:call_0000";

/** The row that opens it. */
export const FOLDED_GROUP_ROW = `label:explore-group-${FOLDED_GROUP_ID}`;
