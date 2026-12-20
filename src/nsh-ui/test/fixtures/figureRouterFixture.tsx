import { mount, signal, Text, View } from "nsh";
import { FigureFrame } from "../../src/visualize/FigureFrame";
import { defaultRendererCapabilities } from "../../src/visualize/figureSpec";
import { Button } from "../../src/ui/primitives";

const areaSpec = JSON.stringify({
  kind: "area",
  title: "Latency trend",
  rows: [
    { region: "us-east", ms: 120 },
    { region: "eu-west", ms: 95 },
  ],
  followUp: "Explain latency",
});

const scatterSpec = JSON.stringify({
  kind: "scatter",
  title: "Throughput vs latency",
  rows: [
    { bucket: "small", value: 18 },
    { bucket: "large", value: 42 },
  ],
});

const tabsSpec = JSON.stringify({
  kind: "tabs",
  title: "Runtime layers",
  panels: [
    { title: "Transport", text: "OBP framing details." },
    { title: "Renderer", text: "Native NSH drawing details." },
  ],
});

const emptyChartSpec = JSON.stringify({
  kind: "line",
  title: "Empty series",
  rows: [],
});

const pendulumHtml =
  '<figure data-openbitfun-renderer="webview"><figcaption>Double Pendulum</figcaption><canvas id="sim" width="300" height="200"></canvas><script>requestAnimationFrame(() => {});</script></figure>';

mount(() => {
  const mounted = signal(true);
  const webViewEnabled = signal(true);
  const followUps = signal<string[]>([]);

  return (
    <View style={{ padding: 16, gap: 12 }}>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Button label="Toggle mount" size="xs" onPress={() => mounted.set(!mounted())} />
        <Button label="Toggle webview" size="xs" onPress={() => webViewEnabled.set(!webViewEnabled())} />
      </View>
      <Text accessibilityLabel="followup-log">{followUps().join("|")}</Text>
      <If when={mounted()}>
        <View style={{ gap: 12 }}>
          <FigureFrame
            figureKey="area-fig"
            title="Area"
            source={areaSpec}
            capabilities={defaultRendererCapabilities({ webView: webViewEnabled() })}
            onFollowUp={msg => {
              followUps.update(list => [...list, msg]);
              return true;
            }}
            onRegenerate={() => {}}
          />
          <FigureFrame
            figureKey="scatter-fig"
            title="Scatter"
            source={scatterSpec}
            capabilities={defaultRendererCapabilities({ webView: webViewEnabled() })}
            onFollowUp={() => true}
            onRegenerate={() => {}}
          />
          <FigureFrame
            figureKey="tabs-fig"
            title="Tabs"
            source={tabsSpec}
            capabilities={defaultRendererCapabilities({ webView: webViewEnabled() })}
            onFollowUp={() => true}
            onRegenerate={() => {}}
          />
          <FigureFrame
            figureKey="empty-fig"
            title="Empty"
            source={emptyChartSpec}
            capabilities={defaultRendererCapabilities({ webView: webViewEnabled() })}
            onFollowUp={() => true}
            onRegenerate={() => {}}
          />
          <FigureFrame
            figureKey="pendulum-fig"
            title="Double Pendulum"
            source={pendulumHtml}
            capabilities={defaultRendererCapabilities({ webView: webViewEnabled() })}
            onFollowUp={msg => {
              followUps.update(list => [...list, msg]);
              return true;
            }}
            onRegenerate={() => {}}
          />
        </View>
      </If>
    </View>
  );
});
