// GenerativeUI answers drawn with NSH components: the OpenUI Lang reader, the
// interactive application in a settled turn, and a source streamed live.
import { expect, open, test } from "nsh/test";
import { Evaluator, initialState, parseOpenUi, type GenElement } from "../src/genui/openuiLang";
import { callBuiltin } from "../src/genui/genuiFunctions";
import { composerValue, createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

const STEPPER = [
  "root = Col([title, stepper, list, copy, ask])",
  "$guests = 4",
  '$got = []',
  'title = Title("Pasta night for " + @Plural($guests, "guest"), "lg")',
  'stepper = Row([IconButton("minus", @Set($guests, @Clamp($guests - 1, 1, 20)), "Fewer"), Text($guests + "", "lg", null, "semibold"), IconButton("plus", @Set($guests, @Clamp($guests + 1, 1, 20)), "More")], 3)',
  'lines = @Each(base, "i", {name: i.name, qty: @Round(i.qty * $guests / 4) + i.unit})',
  'list = Col(@Each(lines, "l", Checkbox(@Includes($got, l.name), l.qty + " " + l.name)), 1)',
  'copy = Button("Copy list", @CopyToClipboard(@Join(@Each(lines, "l", l.qty + " " + l.name), "\\n")), "outline", null, "sm")',
  'ask = Button("Suggest a wine", @ToAssistant("Suggest a wine", {guests: $guests}))',
  'base = [{name: "spaghetti", qty: 400, unit: " g"}, {name: "tomatoes", qty: 6, unit: ""}]',
].join("\n");

test("OpenUI Lang: positional props, hoisting, state, @Each and builtins", () => {
  const program = parseOpenUi(STEPPER);
  expect(program.errors).toHaveLength(0);
  const state = initialState(program);
  expect(state.guests).toBe(4);
  const evaluation = new Evaluator(program, state).evaluateRoot();
  const root = evaluation.root as GenElement;
  expect(root.component).toBe("Col");
  const [title, stepper, list] = root.props.children as GenElement[];
  expect(title.props.text).toBe("Pasta night for 4 guests");
  expect(title.props.size).toBe("lg");
  expect((stepper.props.children as GenElement[])[1].props.text).toBe("4");
  const items = list.props.children as GenElement[];
  expect(items.map(item => item.props.label)).toEqual(["400 g spaghetti", "6 tomatoes"]);
  expect(evaluation.unknown).toEqual([]);

  // Actions resolve against the state at the moment they run.
  const evaluator = new Evaluator(program, { guests: 6 });
  const next = evaluator.evaluateRoot().root as GenElement;
  const minus = ((next.props.children as GenElement[])[1].props.children as GenElement[])[0];
  expect(evaluator.resolveAction(minus.props.action as never)).toEqual([{ kind: "set", name: "guests", value: 5 }]);
});

test("OpenUI Lang: a streamed source renders what is complete", () => {
  const partial = 'root = Card([head, body])\nhead = Title("Weekly report")\nbody = Text("Revenue is up 12';
  const program = parseOpenUi(partial);
  const evaluation = new Evaluator(program, {}).evaluateRoot();
  const root = evaluation.root as GenElement;
  expect(root.component).toBe("Card");
  expect((root.props.children as Array<GenElement | null>)[0]?.props.text).toBe("Weekly report");
  expect(evaluation.unresolved).toContain("body");
  expect(callBuiltin("Format", [1234.5, "currency"])).toBe("$1,234.50");
  expect(callBuiltin("NoSuchFunction", [])).toBeUndefined();
});

function genuiTurn(source: string, values: Record<string, unknown> = {}) {
  return [
    {
      turnId: "turn-genui",
      userMessage: { id: "u1", content: "Plan pasta night" },
      modelRounds: [
        {
          toolItems: [
            {
              id: "genui-1",
              toolName: "GenerativeUI",
              toolCall: { input: { protocol: "openbitfun.genui.v1", messages: [] } },
              toolResult: {
                success: true,
                result: {
                  success: true,
                  widget_id: "pasta",
                  title: "Pasta night",
                  app: {
                    id: "pasta",
                    title: "Pasta night",
                    template: "openbitfun.app",
                    libraryId: "openbitfun.composable.v1",
                    libraryRevision: 2,
                    source: { kind: "openui-lang", content: source },
                    state: {},
                  },
                  app_state: values,
                },
              },
            },
          ],
          textItems: [{ id: "after", content: "Here is a planner." }],
        },
      ],
    },
  ];
}

function withTurns(backend: ReturnType<typeof createBackend>, turns: unknown[], sessionId = "session-1"): void {
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "load_session_turns" && args.request?.session_id === sessionId) {
      return { ok: true, value: turns, transport: "dev" };
    }
    return base(data);
  };
}

test("a settled GenerativeUI answer is an interactive interface in the transcript", async () => {
  const backend = createBackend();
  withTurns(backend, genuiTurn([
    STEPPER.replace("title, stepper, list, copy, ask", "title, stepper, list, copy, ask, equation, decoration"),
    'equation = Math("E = mc^2")',
    'decoration = IconButton("dot", null, "Decoration")',
  ].join("\n")));
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("label:explore-group-explore:tool:genui-1");
  await app.waitFor("Pasta night for 4 guests");
  expect(app.texts()).toContain("400 g spaghetti");
  // Not drawn as a generic tool row.
  expect(app.shows("label:tool-card-GenerativeUI")).toBe(false);

  await app.press("genui-icon-More");
  await app.waitFor("Pasta night for 5 guests");
  expect(app.texts()).toContain("500 g spaghetti");

  await app.press("genui-check-500 g spaghetti");
  await app.press("genui-button-Copy list");
  await app.waitUntil(() => app.clipboard() === "500 g spaghetti\n8 tomatoes");

  await app.waitFor("genui-math");
  await app.press("genui-icon-Decoration");
  expect(backend.actions()).not.toContain("submit_user_message");
  await app.type("composer", "Keep this private draft");
  await app.paste("composer", { uris: ["file:///tmp/draft-only.png"] });
  await app.waitFor("attachment-preview-attachment-drop-1");
  await app.press("genui-button-Suggest a wine");
  await app.waitUntil(() => backend.actions().includes("submit_user_message"));
  const sent = backend.calls.find(call => call.action === "submit_user_message")?.request as {
    sessionId: string; text: string; attachments?: unknown[];
  };
  expect(sent.sessionId).toBe("session-1");
  expect(sent.text).toContain("Suggest a wine");
  expect(sent.text).toContain('"guests":5');
  expect(sent.attachments).toBeUndefined();
  expect(composerValue(app)).toBe("Keep this private draft");
  expect(app.shows("attachment-preview-attachment-drop-1")).toBe(true);
});

test("GenUI controls keep their card state and send to their session across a fleet split and swap", async () => {
  const backend = createBackend();
  withTurns(backend, genuiTurn(STEPPER.replace("Pasta night for", "Entry menu for"), { guests: 2 }), "s-a1");
  withTurns(backend, genuiTurn(STEPPER
    .replace("Pasta night for", "Owner menu for")
    .replace("title, stepper", 'HtmlView("<p>Archived counts</p>"), Chart("heatmap", [{k: "a", v: 1}], "k", ["v"]), title, stepper')
    .replace('"More"', '"More for owner"')
    .replaceAll("Suggest a wine", "Suggest a wine for owner")), "s-b1");
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("dev-a", "Entry", [{ workspaceId: "ws-a", name: "Entry project", rootPath: "/entry",
        sessions: [fleetSessionRow("dev-a", "ws-a", "s-a1", "Entry session")] }], { isClientDevice: true }),
      fleetDeviceRow("dev-b", "Session owner", [{ workspaceId: "ws-b", name: "Owner project", rootPath: "/owner",
        sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "Owner session")] }]),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-s-a1");
  await app.press("label:explore-group-explore:tool:genui-1");
  await app.waitFor("Entry menu for 2 guests");
  await app.type("composer", "Entry draft");
  await app.press("id:session-split-toggle");
  await app.waitFor("id:secondary-session-pane");
  await app.press("id:sidebar-session-s-b1");
  await app.waitFor("Owner menu for 4 guests");
  await app.type("secondary-composer", "Owner draft");
  await app.press("genui-icon-More for owner");
  await app.waitFor("Owner menu for 5 guests");
  expect(app.shows("Entry menu for 2 guests")).toBe(true);

  await app.press("genui-button-Suggest a wine for owner");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "submit_user_message"));
  const sent = () => host.fleetCalls.filter(call => call.command === "submit_user_message");
  expect(sent()[0]).toMatchObject({ target: "dev-b", args: {
    request: { sessionId: "s-b1", workspaceId: "ws-b", text: 'Suggest a wine for owner\n\nContext: {"guests":5}' },
  } });
  expect(composerValue(app)).toBe("Entry draft");
  expect(composerValue(app, "secondary-composer")).toBe("Owner draft");

  await app.press("Regenerate native figure");
  const recoveredDraft = composerValue(app, "secondary-composer") as string;
  expect(recoveredDraft).toContain("Owner draft\n\n");
  expect(recoveredDraft).toContain("turn-genui");
  expect(composerValue(app)).toBe("Entry draft");
  expect(sent()).toHaveLength(1);

  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  await app.waitFor("Owner menu for 5 guests");
  await app.waitFor("Entry menu for 2 guests");
  await app.press("genui-button-Suggest a wine");
  await app.waitUntil(() => sent().length === 2);
  expect(sent()[1]).toMatchObject({ target: "dev-a", args: {
    request: { sessionId: "s-a1", workspaceId: "ws-a", text: 'Suggest a wine\n\nContext: {"guests":2}' },
  } });
});

test("a GenerativeUI source streamed live renders as it arrives", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");
  const send = (event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-1", turnId: "turn-gen", ...payload } });
  await send("agentic://dialog-turn-started", { userInput: "Show the report" });
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "EarlyDetected", tool_id: "gen-live", tool_name: "GenerativeUI" },
  });
  await app.press("label:explore-group-explore:tool:gen-live");
  await app.waitFor("label:genui-generating");
  const delta = (seq: number, text: string, reset = false) =>
    send("agentic://tool-event", {
      roundId: "r1",
      toolEvent: { event_type: "GenUIStream", tool_id: "gen-live", tool_name: "GenerativeUI", message_id: "m", seq, format: "openui-lang", text, reset, title: "Report" },
    });
  await delta(0, 'root = Card([head, chart])\nhead = Title("Weekly report")\n', true);
  await app.waitFor("Weekly report");
  // A repeated delta is ignored; the next one completes the chart.
  await delta(0, 'root = Card([head, chart])\nhead = Title("Weekly report")\n');
  await delta(1, 'chart = Chart("bar", [{day: "Mon", sales: 3}, {day: "Tue", sales: 5}], "day", ["sales"])\n');
  await app.waitFor("label:genui-chart-bar");
  expect(app.texts().filter(text => text === "Weekly report")).toHaveLength(1);
});

test("a failed GenerativeUI candidate leaves no card; an unknown component is named", async () => {
  const backend = createBackend();
  const turns = genuiTurn('root = Col([title, odd])\ntitle = Title("Mostly works")\nodd = Hologram("x")');
  withTurns(backend, [
    ...turns,
    {
      turnId: "turn-fail",
      userMessage: { id: "u2", content: "Again" },
      modelRounds: [
        {
          toolItems: [
            {
              id: "genui-bad",
              toolName: "GenerativeUI",
              toolCall: { input: { protocol: "openbitfun.genui.v1" } },
              toolResult: { success: false, error: "invalid source" },
            },
          ],
          textItems: [{ id: "fail-text", content: "Let me fix that." }],
        },
      ],
    },
  ]);
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("label:explore-group-explore:tool:genui-1");
  await app.waitFor("Mostly works");
  await app.waitFor("Let me fix that.");
  await app.press("label:explore-group-explore:tool:genui-bad");
  expect(app.texts().join("\n")).toContain("Not drawn in this view: Hologram");
  expect(app.texts().join("\n")).not.toContain("invalid source");
});

test("GenUI Row, Box, Grid, Chart and Svg stay within the transcript column width", async () => {
  const layoutProgram = [
    'root = Col([cards, note, badges, wideBox, grid, centeredChart, svgFixed, svgWide])',
    'cards = Row([Card([Title("01 · Stage one", "md"), Text("Long description that would overflow a horizontal row without CSS-compatible flex shrinking and wrapping across lines.", "sm")]), Card([Title("02 · Stage two", "md"), Text("Second card description that must remain visible inside the transcript column instead of shooting past the right edge.", "sm")])], 3)',
    'note = Row([Icon("info"), Text("A very long inline status sentence next to an icon and a trailing badge to verify wrapping inside a Row."), Badge("LIVE", "success")], 2)',
    'badges = Row([Badge("Rust"), Badge("TypeScript"), Badge("MCP Server"), Badge("Linux Sandbox"), Badge("Protocol"), Badge("OpenTelemetry"), Badge("Cloud Tasks"), Badge("App Server"), Badge("Skills"), Badge("Hooks"), Badge("WebSocket"), Badge("Code Mode")], 2)',
    'wideBox = Box([Text("Oversized box")], "col", 2, 3, null, "md", true, 980)',
    'grid = Grid([Card([Text("Grid A")]), Card([Text("Grid B")]), Card([Text("Grid C")]), Card([Text("Grid D")])], 4, 240)',
    'centeredChart = Col([Chart("bar", [{m: "Jan", v: 12}, {m: "Feb", v: 24}], "m", ["v"])], 2, "center")',
    'svgFixed = Svg([Rect(0, 0, 200, 100, "#3b82f6")], "0 0 200 100", null, 120)',
    'svgWide = Svg([Rect(0, 0, 1200, 400, "#ef4444")], "0 0 1200 400", 1200, 400)',
  ].join("\n");

  const backend = createBackend();
  withTurns(backend, genuiTurn(layoutProgram));
  const app = await open("../App.tsx", { width: 1024, height: 1600, platform: "macos", host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("label:explore-group-explore:tool:genui-1");
  await app.waitFor("01 · Stage one");

  const rootBox = app.layout("label:genui-explore:tool:genui-1|genui-1")!;
  expect(rootBox).not.toBeNull();
  expect(rootBox.width).toBeGreaterThan(400);
  expect(rootBox.width).toBeLessThanOrEqual(760);
  const rightEdge = rootBox.x + rootBox.width;

  const card1 = app.layout("text:01 · Stage one")!;
  const card2 = app.layout("text:02 · Stage two")!;
  expect(card1.x + card1.width).toBeLessThanOrEqual(rightEdge + 1);
  expect(card2.x + card2.width).toBeLessThanOrEqual(rightEdge + 1);
  expect(card2.x).toBeGreaterThan(card1.x);

  const liveBadge = app.layout("text:LIVE")!;
  expect(liveBadge.x + liveBadge.width).toBeLessThanOrEqual(rightEdge + 1);

  const lastBadge = app.layout("text:Code Mode")!;
  expect(lastBadge.x + lastBadge.width).toBeLessThanOrEqual(rightEdge + 1);

  const wideBox = app.layout("text:Oversized box")!;
  expect(wideBox.x + wideBox.width).toBeLessThanOrEqual(rightEdge + 1);

  const chart = app.layout("label:genui-chart-bar")!;
  expect(chart.width).toBeGreaterThanOrEqual(rootBox.width - 2);

  const svgFixed = app.layout("label:genui-svg-s:svgFixed/Svg")!;
  expect(svgFixed.width).toBe(240);
  expect(svgFixed.height).toBe(120);

  const svgWide = app.layout("label:genui-svg-s:svgWide/Svg")!;
  expect(svgWide.width).toBeLessThanOrEqual(rootBox.width + 1);

  // On a narrow viewport, Grid respects minChildWidth (240px) and drops to 1 column.
  const narrow = await open("../App.tsx", { width: 390, height: 1600, platform: "macos", host: { handlers: backend.handlers } });
  await openSession(narrow, "NSH skeleton");
  await narrow.press("label:explore-group-explore:tool:genui-1");
  await narrow.waitFor("Grid A");
  const narrowRoot = narrow.layout("label:genui-explore:tool:genui-1|genui-1")!;
  const narrowRight = narrowRoot.x + narrowRoot.width;
  const gridA = narrow.layout("text:Grid A")!;
  const gridB = narrow.layout("text:Grid B")!;
  expect(gridB.y).toBeGreaterThan(gridA.y);
  const narrowCard2 = narrow.layout("text:02 · Stage two")!;
  expect(narrowCard2.x + narrowCard2.width).toBeLessThanOrEqual(narrowRight + 1);
});

test("GenUI Row equalizes sibling cards across rows and List(timeline) renders editorial rail", async () => {
  const program = [
    "root = Col([row1, row2, timeline])",
    'row1 = Row([Card([Caption("01"), Title("Short", "sm"), Text("One line.", "sm")]), Card([Caption("02"), Title("Longer card title that wraps onto a second line", "sm"), Text("Several sentences of detail that make this card taller than its sibling in the first row.", "sm")])], 3)',
    'row2 = Row([Card([Caption("03"), Title("Balanced left", "sm"), Text("Lots of copy on the left side to test whether the column gutter stays aligned.", "sm")]), Card([Caption("04"), Title("Right", "sm"), Text("Brief.", "sm")])], 3)',
    'timeline = List([ListItem("Foundation", "Single-package TypeScript CLI", "2025-04"), ListItem("Rust rewrite", "Core, exec, and TUI move to Rust", "2025-06")], true)',
  ].join("\n");

  const backend = createBackend();
  withTurns(backend, genuiTurn(program));
  const app = await open("../App.tsx", { width: 1024, height: 1400, platform: "macos", host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("label:explore-group-explore:tool:genui-1");
  await app.waitFor("Foundation");

  // Sibling cards in both rows share the exact same column start X (razor-straight gutter).
  const c1 = app.layout("text:01")!;
  const c2 = app.layout("text:02")!;
  const c3 = app.layout("text:03")!;
  const c4 = app.layout("text:04")!;
  expect(Math.abs(c1.x - c3.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(c2.x - c4.x)).toBeLessThanOrEqual(2);
  expect(c2.x).toBeGreaterThan(c1.x + 120);

  // Editorial timeline renders markers, titles, and subtitles cleanly.
  expect(app.shows("text:2025-04")).toBe(true);
  expect(app.shows("text:2025-06")).toBe(true);
  expect(app.shows("text:Single-package TypeScript CLI")).toBe(true);
});

test("GenUI Grid tolerates pixel width in arg 2, wraps 4 cards into 2x2, and keeps badges and index captions intact", async () => {
  const program = [
    "root = Col([cards])",
    "cards = Grid([m1, m2, m3, m4], 380)",
    'm1 = Card([Row([Caption("01"), Badge("Interfaces & Surface", "info")], 2, "center", "between"), Title("Interfaces", "sm"), Badge("product-capabilities"), Text("**Command** `pnpm run desktop:dev`", "xs")])',
    'm2 = Card([Row([Caption("02"), Badge("Assembly", "purple")], 2, "center", "between"), Title("Assembly", "sm"), Badge("execution/agent-runtime")])',
    'm3 = Card([Row([Caption("03"), Badge("Execution", "success")], 2, "center", "between"), Title("Execution", "sm")])',
    'm4 = Card([Row([Caption("04"), Badge("Services", "warning")], 2, "center", "between"), Title("Services", "sm")])',
  ].join("\n");

  const backend = createBackend();
  withTurns(backend, genuiTurn(program));
  const app = await open("../App.tsx", { width: 1024, height: 1400, platform: "macos", host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("label:explore-group-explore:tool:genui-1");
  await app.waitFor("Interfaces");

  const rootBox = app.layout("label:genui-explore:tool:genui-1|genui-1")!;
  const rightEdge = rootBox.x + rootBox.width;
  const c1 = app.layout("text:01")!;
  const c2 = app.layout("text:02")!;
  const c3 = app.layout("text:03")!;
  const c4 = app.layout("text:04")!;

  // 2x2 grid: 01 & 02 share top row; 03 & 04 sit on second row aligned with 01 & 02.
  expect(Math.abs(c1.y - c2.y)).toBeLessThanOrEqual(4);
  expect(c3.y).toBeGreaterThan(c1.y + 40);
  expect(Math.abs(c1.x - c3.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(c2.x - c4.x)).toBeLessThanOrEqual(2);
  // Wide columns (~half of root width, not 1/6 skinny strips).
  expect(c2.x - c1.x).toBeGreaterThan(rootBox.width * 0.42);
  // Short index caption never wraps onto two lines.
  expect(c2.height).toBeLessThanOrEqual(24);
  // Long badge never overflows the card/root right edge.
  const longBadge = app.layout("text:execution/agent-runtime")!;
  expect(longBadge.x + longBadge.width).toBeLessThanOrEqual(rightEdge + 1);
});
