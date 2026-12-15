import { Animated, cleanup, createAnimatedValue, PanResponder, platform, View, type CompositeAnimation, type JSX } from "nsh";
import { popSettingsCompactSubpage } from "../../settingsNav";
import { activeScene, auxPaneOpen, canGoBack, goBackScene, navigateScene } from "../../state";
import { isHeadlessMotionSync, MOTION_DURATION, motionReduced } from "../motion";

const touchEdgePlatform = () => platform.os === "ios" || platform.os === "android";
const EDGE_BACK_SPAN_PX = 320;

export function PhoneEdgeBackGesture(props: { enabled: boolean; children?: JSX.Element }): JSX.Element {
  const canSwipeBack = () => auxPaneOpen() || canGoBack() || activeScene() === "settings" || activeScene() === "sessions";
  const dragProgress = createAnimatedValue(0);
  let activeAnim: CompositeAnimation | null = null;
  let committing = false;

  const stopAnim = () => {
    activeAnim?.stop();
    activeAnim = null;
  };
  cleanup(stopAnim);

  const performBack = () => {
    if (auxPaneOpen()) {
      auxPaneOpen.set(false);
      return;
    }
    if (activeScene() === "settings" && popSettingsCompactSubpage()) return;
    if (activeScene() === "sessions") {
      navigateScene("all-sessions");
      return;
    }
    if (canGoBack()) goBackScene();
  };

  const cancelBack = () => {
    stopAnim();
    if (motionReduced() || isHeadlessMotionSync()) {
      dragProgress.set(0);
      return;
    }
    activeAnim = Animated.timing(dragProgress, {
      toValue: 0, duration: MOTION_DURATION.fast, easing: "linear",
    });
    void activeAnim.start(() => { activeAnim = null; });
  };

  const responder = PanResponder.create({
    onStartShouldSetPanResponder: (_event, state) =>
      !committing && touchEdgePlatform() && props.enabled && canSwipeBack() && state.x0 <= 24,
    onMoveShouldSetPanResponder: (_event, state) =>
      !committing && touchEdgePlatform() && props.enabled && canSwipeBack() && state.x0 <= 24 && state.dx > 12 && Math.abs(state.dx) > Math.abs(state.dy),
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => {
      stopAnim();
    },
    onPanResponderMove: (_event, state) => {
      if (motionReduced()) return;
      const clamped = Math.max(0, Math.min(EDGE_BACK_SPAN_PX, state.dx));
      dragProgress.set(clamped / EDGE_BACK_SPAN_PX);
    },
    onPanResponderRelease: (_event, state) => {
      const projected = state.dx + state.vx * 0.16;
      const committed = (state.dx >= 72 || (state.dx >= 24 && (state.vx > 460 || projected >= 110))) && Math.abs(state.dy) < 90;
      if (committed) {
        stopAnim();
        if (motionReduced() || isHeadlessMotionSync()) {
          dragProgress.set(0);
          performBack();
          return;
        }
        committing = true;
        activeAnim = Animated.timing(dragProgress, {
          toValue: 1, duration: MOTION_DURATION.fast, easing: "linear",
        });
        void activeAnim.start(() => {
          activeAnim = null;
          committing = false;
          performBack();
          dragProgress.set(0);
        });
        return;
      }
      cancelBack();
    },
    onPanResponderTerminate: () => {
      if (!committing) cancelBack();
    },
  });

  return (
    <View
      {...responder.panHandlers}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        flexDirection: "column",
        position: "relative",
        transform: [{ translateX: dragProgress.mul(EDGE_BACK_SPAN_PX) }],
      }}
    >
      {props.children}
    </View>
  );
}
