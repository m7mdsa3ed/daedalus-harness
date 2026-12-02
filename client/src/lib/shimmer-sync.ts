/* `.harness-shimmer` is a background clipped to text, which is not composited:
   every step of its sweep is a main-thread paint. `steps(30)` caps that at ~16
   paints a second -- but only while every shimmer on the page steps on the same
   frame. Each label starts its own clock when it mounts, so two labels mounted
   apart step on different frames and the page repaints on nearly every one
   (measured: 40 out-of-phase labels, 33 -> 120 paints/s, raster 70 -> 240 ms/s).

   Pinning every sweep's start to the document timeline's origin puts them all
   on one clock, so their steps land on the same frames and share one paint.
   `animationstart` fires again whenever an animation is recreated (the class
   toggled back on, a hidden row shown), so each new one is caught. */
export function installShimmerSync(): void {
  document.addEventListener(
    "animationstart",
    (event) => {
      if (event.animationName !== "harness-shimmer") return
      const target = event.target
      if (!(target instanceof Element)) return
      for (const animation of target.getAnimations()) {
        if (animation instanceof CSSAnimation && animation.animationName === "harness-shimmer") {
          animation.startTime = 0
        }
      }
    },
    true,
  )
}
