export const subagentBasicMotionIds = [
  "idle", "look", "hoverBlink", "press", "nod", "working", "waiting", "success", "blocked",
] as const;
export const subagentTransitionIds = ["enter", "exit", "settle"] as const;
const subagentMotionIds = [...subagentBasicMotionIds, ...subagentTransitionIds] as const;

export type SubagentMotionId = typeof subagentMotionIds[number];
export type MotionPart = "body" | "lever" | "face" | "eyes";
export type SubagentMotionFrame = { offset: number; transform: string; opacity: number; easing: string };
export type MotionTracks = Partial<Record<MotionPart, SubagentMotionFrame[]>>;
export interface MotionClip {
  duration: number;
  loop?: boolean;
  tracks: MotionTracks;
}

const frame = (offset: number, transform = "none", opacity = 1): SubagentMotionFrame => ({
  offset, transform, opacity, easing: "cubic-bezier(0.4, 0, 0.2, 1)",
});

export const subagentMotionClips: Record<SubagentMotionId, MotionClip> = {
  idle: {
    duration: 3600, loop: true,
    tracks: {
      // Keep the base anchored while making both breath phases readable at 28px.
      body: [frame(0), frame(0.3, "scale(0.982, 1.045)"), frame(0.7, "scale(1.025, 0.958)"), frame(1)],
      lever: [frame(0), frame(0.38, "translateY(-3px) rotate(-4deg)"), frame(0.78, "translateY(2px) rotate(2.5deg)"), frame(1)],
      // The first blink arrives within half a second, with a visible closed hold.
      eyes: [frame(0), frame(0.1), frame(0.135, "scaleY(0.04)"), frame(0.165, "scaleY(0.04)"), frame(0.21), frame(1)],
    },
  },
  look: {
    duration: 1100,
    tracks: {
      body: [frame(0), frame(0.3, "rotate(2deg)"), frame(0.7, "rotate(2deg)"), frame(1)],
      lever: [frame(0), frame(0.4, "rotate(6deg)"), frame(0.7, "rotate(6deg)"), frame(1)],
      face: [frame(0), frame(0.28, "translate(6px, -3px)"), frame(0.72, "translate(6px, -3px)"), frame(1)],
    },
  },
  hoverBlink: {
    duration: 2800, loop: true,
    tracks: {
      // One calm blink repeats while a resting card is hovered.
      eyes: [frame(0), frame(0.12), frame(0.16, "scaleY(0.08)"), frame(0.18, "scaleY(0.08)"), frame(0.22), frame(1)],
    },
  },
  press: {
    duration: 760,
    tracks: {
      body: [frame(0), frame(0.24, "scale(1.065, 0.9)"), frame(0.34, "scale(1.065, 0.9)"), frame(0.57, "translateY(-5px) scale(0.97, 1.045)"), frame(0.8, "scale(1.015, 0.982)"), frame(1)],
      lever: [frame(0), frame(0.34, "translateY(5px) rotate(3deg)"), frame(0.59, "translateY(-4px) rotate(-8deg)"), frame(0.8, "rotate(4deg)"), frame(1)],
      eyes: [frame(0), frame(0.3, "scaleY(0.78)"), frame(0.63), frame(1)],
    },
  },
  nod: {
    duration: 260,
    tracks: {
      body: [frame(0), frame(0.4, "translateY(3px) scale(1.02, 0.968)"), frame(1)],
      lever: [frame(0), frame(0.45, "translateY(5px)"), frame(1)],
      face: [frame(0), frame(0.4, "translateY(2px)"), frame(1)],
      eyes: [frame(0), frame(0.4, "scaleY(0.8)"), frame(1)],
    },
  },
  working: {
    duration: 1450, loop: true,
    tracks: {
      // Two unmistakable, grounded working beats with anticipation squash,
      // upward hop/tilt, springy joystick follow-through, and horizontal eye scan.
      // Authored SVG units (256px viewBox) scale down by ~6.4x in a 40px card avatar.
      body: [
        frame(0),
        frame(0.1, "translateY(2px) rotate(1.5deg) scale(1.055, 0.92)"),
        frame(0.24, "translateY(-15px) rotate(6.5deg) scale(0.955, 1.055)"),
        frame(0.38, "translateY(2px) rotate(1deg) scale(1.04, 0.945)"),
        frame(0.5),
        frame(0.6, "translateY(2px) rotate(-1.5deg) scale(1.055, 0.92)"),
        frame(0.74, "translateY(-15px) rotate(-6.5deg) scale(0.955, 1.055)"),
        frame(0.88, "translateY(2px) rotate(-1deg) scale(1.04, 0.945)"),
        frame(1),
      ],
      lever: [
        frame(0),
        frame(0.14, "translateY(6px) rotate(-6deg)"),
        frame(0.28, "translateY(-4px) rotate(22deg)"),
        frame(0.42, "translateY(3px) rotate(8deg)"),
        frame(0.5),
        frame(0.64, "translateY(6px) rotate(6deg)"),
        frame(0.78, "translateY(-4px) rotate(-22deg)"),
        frame(0.92, "translateY(3px) rotate(-8deg)"),
        frame(1),
      ],
      face: [
        frame(0),
        frame(0.16, "translate(13px, -2px)"),
        frame(0.3, "translate(13px, -2px)"),
        frame(0.46),
        frame(0.66, "translate(-13px, -2px)"),
        frame(0.8, "translate(-13px, -2px)"),
        frame(0.94),
        frame(1),
      ],
      eyes: [frame(0), frame(0.42), frame(0.46, "scaleY(0.07)"), frame(0.48, "scaleY(0.07)"), frame(0.52), frame(1)],
    },
  },
  waiting: {
    duration: 2200, loop: true,
    tracks: {
      body: [frame(0, "scale(0.985, 1.022)"), frame(0.5, "translateY(-4px) scale(1.015, 0.982)"), frame(1, "scale(0.985, 1.022)")],
      lever: [frame(0, "rotate(9deg)"), frame(0.5, "rotate(-8deg)"), frame(1, "rotate(9deg)")],
      face: [frame(0, "translateY(-8px)"), frame(1, "translateY(-8px)")],
      eyes: [frame(0, "scaleY(1.1)"), frame(0.44, "scaleY(1.1)"), frame(0.49, "scaleY(0.08)"), frame(0.54, "scaleY(1.1)"), frame(1, "scaleY(1.1)")],
    },
  },
  success: {
    duration: 640,
    tracks: {
      body: [
        frame(0),
        frame(0.18, "scale(1.06, 0.91)"),
        frame(0.44, "translateY(-22px) scale(0.95, 1.055)"),
        frame(0.74, "scale(1.045, 0.945)"),
        frame(1),
      ],
      lever: [frame(0), frame(0.46, "rotate(-14deg)"), frame(0.76, "rotate(7deg)"), frame(1)],
      eyes: [frame(0), frame(0.28, "scaleY(0.22)"), frame(0.66, "scaleY(0.22)"), frame(1)],
    },
  },
  blocked: {
    duration: 560,
    tracks: {
      body: [
        frame(0),
        frame(0.22, "translateX(-7px) rotate(-4deg)"),
        frame(0.5, "translateX(6px) rotate(3.2deg)"),
        frame(0.76, "translateX(-2.5px) rotate(-1.2deg)"),
        frame(1),
      ],
      lever: [frame(0), frame(0.3, "rotate(14deg) translateY(2px)"), frame(1, "rotate(14deg) translateY(2px)")],
      eyes: [frame(0), frame(0.25, "scaleY(0.66)"), frame(1, "scaleY(0.66)")],
    },
  },
  enter: {
    duration: 680,
    tracks: {
      body: [frame(0, "translateY(14px) scale(0.88)", 0), frame(0.58, "translateY(-4px) scale(0.98, 1.03)"), frame(0.8, "scale(1.015, 0.98)"), frame(1)],
      lever: [frame(0, "rotate(-7deg)"), frame(0.65, "rotate(4deg)"), frame(1)],
    },
  },
  exit: {
    duration: 420,
    tracks: { body: [frame(0), frame(1, "translateY(10px) scale(0.9)", 0)] },
  },
  settle: { duration: 420, tracks: {} },
};

export const subagentMotionSequence: readonly SubagentMotionId[] = [
  "enter", "nod", "working", "waiting", "working", "success", "settle",
];

export const neutralMotionFrames = () => [frame(0), frame(1)];

export function lookMotionClip(x: number, y: number): MotionClip {
  return {
    duration: 180,
    tracks: {
      body: [frame(0), frame(1, `rotate(${x * 2}deg)`)],
      lever: [frame(0), frame(1, `rotate(${x * 5}deg)`)],
      face: [frame(0), frame(1, `translate(${x * 6}px, ${y * 4}px)`)],
    },
  };
}

export const pressHoldClip: MotionClip = {
  duration: 90,
  tracks: {
    body: [frame(0), frame(1, "scale(1.045, 0.93)")],
    lever: [frame(0), frame(1, "translateY(4px)")],
    eyes: [frame(0), frame(1, "scaleY(0.82)")],
  },
};

export const failedRestClip: MotionClip = {
  duration: 1,
  tracks: {
    lever: [frame(0, "rotate(14deg) translateY(2px)"), frame(1, "rotate(14deg) translateY(2px)")],
    eyes: [frame(0, "scaleY(0.66)"), frame(1, "scaleY(0.66)")],
  },
};

export const pressReleaseClip: MotionClip = {
  duration: 520,
  tracks: {
    body: [frame(0), frame(0.42, "translateY(-5px) scale(0.97, 1.045)"), frame(0.73, "scale(1.015, 0.982)"), frame(1)],
    lever: [frame(0), frame(0.45, "translateY(-4px) rotate(-8deg)"), frame(0.75, "rotate(4deg)"), frame(1)],
  },
};
