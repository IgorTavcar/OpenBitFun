import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { hatchEasing, subagentHatchClips } from './subagentHatchClips';

export type SubagentHatchPhase = 'incubating' | 'ready' | 'stopped';
const useClientLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
function play(host: HTMLElement, reveal: boolean): Animation[] {
  const { duration, tracks } = subagentHatchClips(reveal);
  return Object.entries(tracks).flatMap(([part, frames]) => {
    const element = host.querySelector(`[data-hatch-part="${part}"]`);
    if (!element) return [];
    return [element.animate(frames, {
      duration, iterations: reveal ? 1 : Infinity, easing: hatchEasing, fill: "both",
    })];
  });
}

/** Reveal only a creation observed on screen; restored/late-hydrated avatars stay settled. */
export function useSubagentHatchMotion(ref: RefObject<HTMLElement>, phase: SubagentHatchPhase, active: boolean) {
  const previous = useRef(phase);
  const visible = useRef(typeof IntersectionObserver === 'undefined');

  useClientLayoutEffect(() => {
    const reveal = previous.current === 'incubating' && phase === 'ready';
    previous.current = phase;
    const host = ref.current;
    if (!host || !active || phase === 'stopped' || (phase === 'ready' && !reveal)
      || typeof host.animate !== 'function') return;
    const document = host.ownerDocument;
    let animations: Animation[] = [];
    let consumed = false;
    let disposed = false;
    const cancel = () => {
      animations.forEach(animation => animation.cancel());
      animations = [];
    };
    const sync = () => {
      if (document.hidden || !visible.current) {
        cancel();
        // Never defer a creation celebration until a later scroll or tab switch.
        if (reveal) consumed = true;
        return;
      }
      if (animations.length || (reveal && consumed)) return;
      consumed = true;
      animations = play(host, reveal);
      if (reveal) void Promise.all(animations.map(animation => animation.finished)).then(() => {
        if (!disposed) cancel();
      }).catch(() => { /* A lifecycle change or unmount cancels the reveal. */ });
    };
    const observer = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
      visible.current = entries.some(entry => entry.isIntersecting);
      sync();
    });
    observer?.observe(host);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      disposed = true;
      cancel();
      observer?.disconnect();
      document.removeEventListener('visibilitychange', sync);
    };
  }, [active, phase, ref]);
}
