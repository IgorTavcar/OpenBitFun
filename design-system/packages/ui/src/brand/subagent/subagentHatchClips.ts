export type HatchKeyframe = {
  offset?: number;
  transform?: string;
  opacity?: number;
};

export const hatchEasing = "cubic-bezier(0.4, 0, 0.2, 1)";

export function subagentHatchClips(reveal: boolean) {
  const tracks: Record<string, HatchKeyframe[]> = {};
  const animate = (part: string, frames: HatchKeyframe[]) => { tracks[part] = frames; };
  if (reveal) {
    animate('shell', [{ opacity: 1 }, { opacity: 1, offset: 0.72 }, { opacity: 0 }]);
    animate('peek', [{ opacity: 1 }, { opacity: 0, offset: 0.18 }, { opacity: 0 }]);
    animate('lid', [
      { transform: 'translate(0, 0) rotate(0deg)', opacity: 1 },
      { transform: 'translate(0, 6px) rotate(0deg)', opacity: 1, offset: 0.14 },
      { transform: 'translate(-22px, -54px) rotate(-22deg)', opacity: 1, offset: 0.48 },
      { transform: 'translate(-36px, -74px) rotate(-32deg)', opacity: 0, offset: 0.82 },
      { transform: 'translate(-36px, -74px) rotate(-32deg)', opacity: 0 },
    ]);
    for (const [part, direction] of [['shell-left', -1], ['shell-right', 1]] as const) {
      animate(part, [
        { transform: 'translate(0, 0) rotate(0deg)', opacity: 1 },
        { transform: 'translate(0, 0) rotate(0deg)', opacity: 1, offset: 0.16 },
        { transform: `translate(${direction * 26}px, 10px) rotate(${direction * 18}deg)`, opacity: 1, offset: 0.52 },
        { transform: `translate(${direction * 40}px, 16px) rotate(${direction * 26}deg)`, opacity: 0, offset: 0.88 },
        { transform: `translate(${direction * 40}px, 16px) rotate(${direction * 26}deg)`, opacity: 0 },
      ]);
    }
    animate('avatar', [
      { transform: 'translateY(14%) scale(0.7)', opacity: 0 },
      { transform: 'translateY(14%) scale(0.7)', opacity: 0, offset: 0.12 },
      { transform: 'translateY(-9%) scale(0.94, 1.08)', opacity: 1, offset: 0.52 },
      { transform: 'translateY(2%) scale(1.04, 0.95)', opacity: 1, offset: 0.76 },
      { transform: 'translateY(0) scale(1)', opacity: 1 },
    ]);
  } else {
    animate('egg', [
      { transform: 'rotate(0deg)' },
      { transform: 'rotate(-9deg)', offset: 0.16 },
      { transform: 'rotate(7.5deg)', offset: 0.31 },
      { transform: 'rotate(-4deg)', offset: 0.44 },
      { transform: 'rotate(0deg)', offset: 0.56 },
      { transform: 'rotate(0deg)' },
    ]);
    animate('lid', [
      { transform: 'translateY(0) rotate(0deg)' },
      { transform: 'translateY(-14px) rotate(-6deg)', offset: 0.24 },
      { transform: 'translateY(0) rotate(0deg)', offset: 0.44 },
      { transform: 'translateY(-7px) rotate(2.5deg)', offset: 0.54 },
      { transform: 'translateY(0) rotate(0deg)', offset: 0.66 },
      { transform: 'translateY(0) rotate(0deg)' },
    ]);
    animate('eyes', [
      { transform: 'scaleY(1)' }, { transform: 'scaleY(1)', offset: 0.56 },
      { transform: 'scaleY(0.08)', offset: 0.62 }, { transform: 'scaleY(1)', offset: 0.68 },
      { transform: 'scaleY(1)' },
    ]);
  }
  return { duration: reveal ? 640 : 1800, tracks };
}
