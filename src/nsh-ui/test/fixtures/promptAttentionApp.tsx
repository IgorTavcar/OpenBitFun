// PromptAttention harness for `test/prompt-attention.test.tsx`: renders
// fleet prompts through `PromptAttention` (composer and card placements) over
// the test OBP socket to verify multi-device prompt answering and routing.
import "./installObpSocket";
import { Scroll, View, mount } from "nsh";
import { startAttentionStore } from "../../src/attentionStore";
import { openHostEventChannel } from "../../src/bridge";
import { fleetPromptList, startFleetStore } from "../../src/fleetStore";
import { loadWorkspaces } from "../../src/state";
import { palette, space } from "../../src/theme";
import { PromptAttention } from "../../src/ui/attention";
import { ToastHost } from "../../src/ui/overlays";

openHostEventChannel();
startFleetStore();
startAttentionStore();
void loadWorkspaces();

function PromptAttentionHarness() {
  const cardPrompt = () => fleetPromptList().find(prompt => prompt.answerRoute === "dispatch") ?? null;
  return (
    <View style={{ flex: 1, backgroundColor: palette().canvas }}>
      <Scroll style={{ flex: 1, minHeight: 0 }} contentStyle={{ padding: space.lg, gap: space.md }}>
        <Each of={fleetPromptList()} key={prompt => `${prompt.deviceId}/${prompt.promptId}`}>
          {prompt => (
            <PromptAttention
              prompt={prompt()}
              placement="composer"
              testID={`prompt-item-${prompt().deviceId}/${prompt().promptId}`}
              onOpen={() => undefined}
            />
          )}
        </Each>
        <If when={cardPrompt()}>
          {prompt => <PromptAttention prompt={prompt()} placement="card" testID="card-prompt" />}
        </If>
      </Scroll>
      <ToastHost />
    </View>
  );
}

mount(PromptAttentionHarness);
