/* `.harness-shimmer` is an opacity breath (index.css). Each label starts its
   own clock when it mounts, so labels mounted apart breathe out of step, and a
   strip of running tabs reads as flicker rather than one state.

   Pinning every breath's start to the document timeline's origin puts them all
   on one clock. `animationstart` fires again whenever an animation is
   recreated (the class toggled back on, a hidden row shown), so each new one is
   caught. */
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
