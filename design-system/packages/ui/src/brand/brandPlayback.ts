/** Own only decorative playback; applications own the state that enables it. */
export function startBrandPlayback(element: Element, createAnimations: () => Animation[]): () => void {
  const document = element.ownerDocument;
  if (typeof element.animate !== "function") return () => {};
  let animations: Animation[] = [];
  let visible = true;
  const disposeAnimations = () => {
    animations.forEach(animation => {
      animation.cancel();
      // Cancellation stops playback, but the effect still owns its target and
      // keyframes. Release that graph when this playback lifetime ends.
      animation.effect = null;
    });
    animations = [];
  };

  const synchronize = () => {
    if (document.hidden || !visible) {
      animations.forEach(animation => animation.pause());
    } else if (animations.length === 0) {
      animations = createAnimations();
    } else {
      animations.forEach(animation => animation.play());
    }
  };
  const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? false;
    synchronize();
  });
  observer?.observe(element);
  synchronize();
  document.addEventListener("visibilitychange", synchronize);
  return () => {
    disposeAnimations();
    observer?.disconnect();
    document.removeEventListener("visibilitychange", synchronize);
  };
}
