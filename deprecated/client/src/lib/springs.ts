import { GLIDE, MORPH, QUICK, motionSpring } from "@/lib/glide";

// The app's spring (lib/glide.ts) in motion's words, so what motion moves and
// what CSS or the Glider moves are one movement.
export const spring = {
  fast: {
    ...motionSpring(QUICK),
    exit: { duration: 0.06 },
  },
  // What slides: a highlight between rows, a panel following its height. Passes
  // its end by a fraction of a percent, which is not seen as a bounce.
  moderate: {
    ...motionSpring(GLIDE),
    exit: { duration: 0.12 },
  },
  slow: {
    ...motionSpring(MORPH),
    exit: { duration: 0.16 },
  },
} as const;

// Fallback delay (ms) for deferred-unmount timers that guard an exit tween:
// popups keep their portal mounted until onAnimationComplete fires, but a
// throttled/background tab can stall the animation, so a timer force-unmounts
// after the tier's exit duration plus a safety buffer. Deriving it here keeps
// the timers in step with the tokens above.
export const exitFallbackMs = (tier: { exit: { duration: number } }) =>
  Math.round(tier.exit.duration * 1000) + 100;
