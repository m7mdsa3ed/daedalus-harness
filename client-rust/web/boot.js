/*
 * What the splash says while the app comes down. Trunk calls these as it reads the wasm: the logo is
 * drawn as far as the download has got, with the numbers under it. The total is the size of the file
 * itself, so it holds however the server compresses it. The page around it is `index.html`'s.
 */
const size = (bytes) => (bytes / 1e6).toFixed(1)

export default function boot() {
  const splash = document.getElementById("boot")
  const says = splash?.querySelector(".says span")
  const began = performance.now()
  let slow = false

  return {
    onProgress({ current, total }) {
      if (!says) return
      const part = Math.min(current / total, 1)
      // One that comes out of the cache is read the same way, and must not look like a download: the
      // numbers are only for one that is going to take a while.
      const passed = performance.now() - began
      if (passed > 300 && passed / part > 2000) slow = true
      // All of it is here, and it is still to be compiled: the logo is whole, and waits.
      splash.classList.toggle("waits", part === 1)
      splash.style.setProperty("--part", part)
      splash.setAttribute("aria-valuenow", Math.floor(part * 100))
      says.textContent = part === 1 ? "Starting" : slow ? `Downloading ${size(current)} of ${size(total)} MB` : "Loading"
    },
    // Trunk's loader keeps a failure to itself. The page's own listener is what says it.
    onFailure(reason) {
      Promise.reject(reason)
    },
  }
}

// The canvas asks for its size in device pixels, and a browser's device mode answers in CSS ones,
// which draws a phone's page at twice its size. The answer is only taken when it fits the ratio.
{
  const exact = globalThis.ResizeObserverEntry && Object.getOwnPropertyDescriptor(ResizeObserverEntry.prototype, "devicePixelContentBoxSize");
  if (exact?.get) {
    Object.defineProperty(ResizeObserverEntry.prototype, "devicePixelContentBoxSize", {
      ...exact,
      get() {
        const sizes = exact.get.call(this), css = this.contentBoxSize[0];
        const wide = css.inlineSize * devicePixelRatio, high = css.blockSize * devicePixelRatio;
        if (Math.abs(sizes[0].inlineSize - wide) <= 2 && Math.abs(sizes[0].blockSize - high) <= 2) return sizes;
        return [{ inlineSize: Math.round(wide), blockSize: Math.round(high) }];
      },
    });
  }
}

// A tap ends the word a keyboard is still composing, as leaving a field does on any page. The canvas keeps
// the focus where it is, so Send would clear the box while the keyboard holds on to the word, and the next
// letter would write all of it again. This runs before the canvas hears of the tap.
{
  let composing = null;
  addEventListener("compositionstart", (event) => { composing = event.target }, true);
  addEventListener("compositionend", () => { composing = null }, true);
  addEventListener("pointerdown", () => {
    const field = composing;
    if (!field || field !== document.activeElement) return;
    field.blur();
    field.focus({ preventScroll: true });
  }, true);
}
