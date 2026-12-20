import { mount, Scroll, View } from "nsh";
import { FigureFrame } from "../../src/visualize/FigureFrame";
import { defaultRendererCapabilities } from "../../src/visualize/figureSpec";

const WATERFALL = JSON.stringify({
  version: 2,
  kind: "request-waterfall",
  title: "Order API Trace",
  spans: [
    { id: "get", name: "GET /orders", startMs: 0, durationMs: 120, service: "gateway", status: "ok" },
    { id: "db", parentId: "get", name: "Read orders", startMs: 10, durationMs: 80, service: "postgres", status: "ok", attributes: { rows: 42 } },
    { id: "cache", parentId: "get", name: "Read cache", startMs: 20, durationMs: 15, service: "redis", status: "warning" },
  ],
});

const FLAME = JSON.stringify({
  version: 2,
  kind: "flame-chart",
  threadName: "Main Thread",
  frames: [
    { id: "main", name: "main", category: "app" },
    { id: "render", name: "renderTree", category: "ui" },
  ],
  samples: [
    { stack: ["main", "render"], durationMs: 6 },
    { stack: [], durationMs: 2 },
    { stack: ["main", "render"], durationMs: 4 },
  ],
});

const STACK = JSON.stringify({
  version: 2,
  kind: "stack-trace",
  error: { name: "TypeError", message: "Cannot read properties of null" },
  frames: [
    {
      id: "f1",
      name: "loadOrders",
      file: "src/orders.ts",
      line: 42,
      kind: "app",
      source: { startLine: 41, lines: ["const list = response.data;", "return list.items.length;"] },
    },
    { id: "f2", name: "processTicksAndRejections", file: "node:internal/process", line: 95, kind: "runtime" },
  ],
});

const SIMULATION = JSON.stringify({
  version: 1,
  kind: "simulation",
  title: "Server load",
  columns: ["Servers", "Req/min per server"],
  rows: [[1, 120], [2, 60], [4, 30]],
});

const RANKING = JSON.stringify({
  version: 1,
  kind: "ranking",
  title: "Top crates",
  columns: ["Crate", "Commits"],
  rows: [["core", 420], ["cli", 280], ["desktop", 190]],
});

const FUNNEL = JSON.stringify({
  version: 1,
  kind: "funnel",
  title: "Signup funnel",
  columns: ["Stage", "Users"],
  rows: [["Visited", 1000], ["Signed up", 400], ["Active", 180]],
});

const HEATMAP = JSON.stringify({
  id: "hm",
  title: "Latency heatmap",
  rows: [
    { day: "Mon", hour: "09", ms: 20 },
    { day: "Mon", hour: "12", ms: 55 },
    { day: "Tue", hour: "09", ms: 30 },
    { day: "Tue", hour: "12", ms: null },
  ],
  spec: { type: "heatmap", x: "day", y: "hour", value: "ms" },
});

const SANKEY = JSON.stringify({
  id: "flow",
  title: "Traffic flow",
  rows: [
    { source: "Organic", channel: "Web", count: 60 },
    { source: "Referral", channel: "App", count: 40 },
  ],
  spec: { type: "sankey", stages: ["source", "channel"], value: "count" },
});

const BOX = JSON.stringify({
  version: 1,
  kind: "box-plot",
  title: "Latency distribution",
  columns: ["Service", "Min", "Q1", "Median", "Q3", "Max"],
  rows: [["API", 12, 24, 38, 55, 90], ["DB", 5, 10, 18, 28, 44]],
});

const FILTERED_BAR = JSON.stringify({
  version: 1,
  kind: "bar",
  title: "Build minutes",
  columns: ["Build", "Minutes", "Platform"],
  filterColumn: "Platform",
  rows: [["Baseline", 8, "Linux"], ["Release", 6, "Linux"], ["Baseline", 10, "macOS"], ["Release", 9, "macOS"]],
});

mount(() => {
  const caps = defaultRendererCapabilities({ webView: false });
  const noop = () => true;
  const regen = () => {};
  return (
    <Scroll style={{ width: "100%", height: "100%" }}>
      <View style={{ padding: 12, gap: 16 }}>
        <FigureFrame figureKey="wf" title="Order API Trace" source={WATERFALL} capabilities={caps} onFollowUp={noop} onRegenerate={regen} />
        <FigureFrame figureKey="fl" title="Main Thread" source={FLAME} capabilities={caps} onFollowUp={noop} onRegenerate={regen} />
        <FigureFrame figureKey="st" title="Stack Trace" source={STACK} capabilities={caps} onFollowUp={noop} onRegenerate={regen} />
        <FigureFrame figureKey="sm" title="Server load" source={SIMULATION} capabilities={caps} onFollowUp={noop} onRegenerate={regen} />
        <FigureFrame figureKey="rk" title="Top crates" source={RANKING} capabilities={caps} onFollowUp={noop} onRegenerate={regen} />
        <FigureFrame figureKey="fn" title="Signup funnel" source={FUNNEL} capabilities={caps} onFollowUp={noop} onRegenerate={regen} />
        <FigureFrame figureKey="hm" title="Latency heatmap" source={HEATMAP} capabilities={caps} onFollowUp={noop} onRegenerate={regen} />
        <FigureFrame figureKey="sk" title="Traffic flow" source={SANKEY} capabilities={caps} onFollowUp={noop} onRegenerate={regen} />
        <FigureFrame figureKey="bx" title="Latency distribution" source={BOX} capabilities={caps} onFollowUp={noop} onRegenerate={regen} />
        <FigureFrame figureKey="fb" title="Build minutes" source={FILTERED_BAR} capabilities={caps} onFollowUp={noop} onRegenerate={regen} />
      </View>
    </Scroll>
  );
});
