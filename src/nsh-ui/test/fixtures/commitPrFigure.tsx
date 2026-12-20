import { mount, View } from "nsh";
import { FigureFrame } from "../../src/visualize/FigureFrame";

const source = JSON.stringify({
  kind: "openui-lang",
  title: "Repository activity",
  content: [
    'root = Col([plot, switcher])',
    '$mode = "line"',
    'plot = Chart($mode, [{month: "Jan", commits: 12, PRs: 4}, {month: "Feb", commits: 18, PRs: 6}], "month", ["commits", "PRs"])',
    'switcher = Button("Compare bars", @Set($mode, "bar"))',
  ].join("\n"),
});
mount(() => <View style={{ padding: 16 }}><FigureFrame figureKey="activity" title="Activity" source={source}
  onFollowUp={() => false} onRegenerate={() => {}} /></View>);
