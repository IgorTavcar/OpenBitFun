// A long session opens on its last turns; the turns before them are still a page away.
// Opening a folded command group must show the steps it inserts even when the group sits
// at the bottom edge: the list puts those rows under the click and leaves the rows below
// where they are, so without a scroll of its own the reader sees the chevron turn and
// nothing else until they scroll by hand.
import { expect, open, test } from "nsh/test";
import { createBackend, openSession } from "./support";
import { FOLDED_GROUP_ROW, OLDER_TURNS, TAIL_TURNS } from "./fixtures/longSessionTail";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

function installTranscript(backend: ReturnType<typeof createBackend>): void {
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action !== "get_session_transcript_view" || args.request?.session_id !== "session-long") {
      return base(data);
    }
    const request = args.request;
    const before = request.before_turn_index as number | undefined;
    if (request.tool_detail === "summary") {
      if (before !== undefined) {
        return { ok: true, transport: "dev", value: { sessionId: "session-long", mode: "before", cursor: null, hasEarlier: false, turns: OLDER_TURNS } };
      }
      return { ok: true, transport: "dev", value: { sessionId: "session-long", mode: "full", cursor: "tv1:25:tail", hasEarlier: true, turns: TAIL_TURNS } };
    }
    const detail = TAIL_TURNS.find(turn => before !== undefined && turn.turnIndex === before - 1) ?? OLDER_TURNS[0]!;
    return { ok: true, transport: "dev", value: { sessionId: "session-long", mode: "before", cursor: null, hasEarlier: true, turns: [detail] } };
  };
}

async function openLongSession() {
  const backend = createBackend({
    sessions: [{ sessionId: "session-long", sessionName: "Long session", lastUpdated: 1763100000000, messageCount: 27, turnCount: 27, agentType: "Standard" } as never],
  });
  installTranscript(backend);
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Long session");
  await app.waitFor(FOLDED_GROUP_ROW, { timeout: 20_000 });
  return app;
}

test("opening a folded group at the bottom edge shows the steps it inserts", async () => {
  const app = await openLongSession();
  const stage = app.layout("primary-transcript-stage")!;
  const bottom = stage.y + stage.height;

  // Put the group's row one step above the viewport's bottom edge, as a reader who
  // scrolled back through the turn leaves it.
  const start = app.layout(FOLDED_GROUP_ROW)!;
  await app.scroll("primary-transcript-stage", -(bottom - 6 - start.y));
  const before = app.layout(FOLDED_GROUP_ROW)!;
  expect(before.y).toBeGreaterThan(bottom - 40);

  await app.press(FOLDED_GROUP_ROW);
  await app.waitUntil(() => app.shows("label:tool-card-ExecCommand"), { timeout: 10_000 });

  // The list reports its own scroll; the group's row and the steps under it must land in
  // the viewport, not under it.
  await app.waitUntil(() => {
    const row = app.layout(FOLDED_GROUP_ROW);
    return Boolean(row && row.y >= stage.y && row.y + row.height <= bottom - 60);
  }, { timeout: 10_000 });
  const after = app.layout(FOLDED_GROUP_ROW)!;
  expect(after.y).toBeLessThan(before.y);
});
