import { batch, mount, Scroll, signal, Text, View, type ScrollRef } from "nsh";
import { TextView } from "nsh/base";
import { installWindowShell } from "../../src/bridge";
import { createBrowserShell } from "../../src/browserShell";
import { createAnswerReveal } from "../../src/transcript/answerReveal";
import { createMarkdownStyles } from "../../src/ui/markdown";

// Exercise display frames even on the deterministic host.
installWindowShell(createBrowserShell());
const section = "## 一周要闻\n\n" + "新进展，来自多家媒体和研究机构。".repeat(24) +
  "\n\n| 来源 | 时间 |\n| --- | --- |\n| [报道](https://example.com) | 周三 |\n\n- 第一条\n- 第二条\n\n";

function Fixture() {
  let viewport: ScrollRef | undefined;
  const source = signal("");
  const key = signal("live");
  const live = signal(true);
  const height = signal(0);
  const afterFinish = signal(0);
  const reveal = createAnswerReveal(source, key, live, () => true, delta => {
    height.update(h => h + delta);
    if (!live()) afterFinish.update(n => n + 1);
  });
  function burst(sections: number) {
    source.set(section.repeat(sections) + "尾注");
    setTimeout(() => live.set(false), 140);
  }
  function recycle() {
    batch(() => {
      key.set("history");
      live.set(false);
      source.set("History");
    });
  }
  return (
    <View style={{ flex: 1 }}>
      <View role="button" accessibilityLabel="burst" onPress={() => burst(1)}><Text>burst</Text></View>
      <View role="button" accessibilityLabel="long" onPress={() => burst(80)}><Text>long</Text></View>
      <View role="button" accessibilityLabel="end" onPress={() => viewport?.scrollToEnd({ animated: false })}>
        <Text>end</Text>
      </View>
      <View role="button" accessibilityLabel="recycle" onPress={() => { burst(1); setTimeout(recycle, 100); }}>
        <Text>recycle</Text>
      </View>
      <Text>{`growth=${height()},${afterFinish()}`}</Text>
      <Text>{reveal.style() ? "masked" : "clear"}</Text>
      <Scroll ref={el => { viewport = el; }} style={{ width: 340, flex: 1, minHeight: 0 }}>
        <View testID="edge" style={reveal.style()} onLayout={live() || reveal.pending() ? reveal.onVisibleLayout : undefined}>
          <View testID="body" style={{ flexShrink: 0 }} onLayout={reveal.onLayout}>
            <TextView markdown={reveal.text()} options={{ streaming: live() }} styles={createMarkdownStyles()} />
          </View>
        </View>
      </Scroll>
    </View>
  );
}
mount(Fixture);
