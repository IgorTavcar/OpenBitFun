import { Animated, cleanup, createAnimatedValue, PanResponder, platform, View, type CompositeAnimation, type JSX } from "nsh";
import { popSettingsCompactSubpage } from "../../settingsNav";
import { activeScene, auxPaneOpen, canGoBack, goBackScene, navigateScene } from "../../state";
import { isHeadlessMotionSync, MOTION_SPRING_SNAPPY, motionReduced } from "../motion";

const touchEdgePlatform = () => platform.os === "ios" || platform.os === "android";

export function PhoneEdgeBackGesture(props: { enabled: boolean; children?: JSX.Element }): JSX.Element {
  const canSwipeBack = () => auxPaneOpen() || canGoBack() || activeScene() === "settings" || activeScene() === "sessions";
  const dragX = createAnimatedValue(0);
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

  const springBack = (vx = 0) => {
    stopAnim();
    if (motionReduced() || isHeadlessMotionSync()) {
      dragX.set(0);
      return;
    }
    activeAnim = Animated.spring(dragX, {
      toValue: 0,
      ...MOTION_SPRING_SNAPPY,
      velocity: Math.max(-4, Math.min(4, vx / 300)),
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
      const clamped = Math.max(0, Math.min(320, state.dx * 0.92));
      dragX.set(clamped);
    },
    onPanResponderRelease: (_event, state) => {
      const projected = state.dx + state.vx * 0.16;
      const committed = (state.dx >= 72 || (state.dx >= 24 && (state.vx > 460 || projected >= 110))) && Math.abs(state.dy) < 90;
      if (committed) {
        stopAnim();
        if (motionReduced() || isHeadlessMotionSync()) {
          dragX.set(0);
          performBack();
          return;
        }
        committing = true;
        activeAnim = Animated.spring(dragX, {
          toValue: 320,
          stiffness: 420,
          damping: 38,
          mass: 1,
          velocity: Math.max(0, Math.min(12, state.vx / 280)),
        });
        void activeAnim.start(() => {
          activeAnim = null;
          committing = false;
          performBack();
          dragX.set(0);
        });
        return;
      }
      springBack(state.vx);
    },
    onPanResponderTerminate: () => {
      if (!committing) springBack();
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
        transform: [{ translateX: dragX }],
      }}
    >
      {props.children}
    </View>
  );
}
