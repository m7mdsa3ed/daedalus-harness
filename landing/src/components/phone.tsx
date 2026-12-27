import type { CSSProperties, ReactNode } from "react"

/* An Android phone round a picture or a recording of the app: body, side keys,
   camera, status bar and gesture bar. The pictures are taken with 40px kept
   free at the top and 18px at the bottom of a 390px wide screen
   (capture/lib.mjs), and everything here is in the same pixels, so it fits at
   any size. Styles are inline because the film in ../../video uses it too. */
const WIDTH = 390
const BEZEL = 9
const RIM = 3
const OUTER = WIDTH + 2 * (BEZEL + RIM)
/** Width over height, to fit one in the room there is. */
export const PHONE = OUTER / (844 + 2 * (BEZEL + RIM))
const u = (pixels: number) => `${((pixels / OUTER) * 100).toFixed(3)}cqw`
const at = (style: CSSProperties): CSSProperties => ({ position: "absolute", pointerEvents: "none", ...style })

function Key({ top, height }: { top: number; height: number }) {
  return <div style={at({ right: u(-2.5), top: u(top), width: u(4), height: u(height), borderRadius: u(2), background: "#55555a" })} />
}

function Status({ ink }: { ink: string }) {
  return (
    <div aria-hidden style={at({ inset: `0 0 auto`, height: u(40), padding: `0 ${u(22)} 0 ${u(24)}`, boxSizing: "border-box", display: "flex", alignItems: "center", justifyContent: "space-between", color: ink })}>
      <span style={{ fontSize: u(15), lineHeight: 1, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>9:41</span>
      <svg viewBox="0 0 68 16" fill="currentColor" style={{ width: u(68), height: u(16) }}>
        {/* Wi-Fi, signal, battery. */}
        <path d="M9 13.6 1.2 4.9a11.6 11.6 0 0 1 15.6 0z" />
        <path d="M35 13.4H23L35 2.2z" />
        <rect x="42.7" y="3.7" width="21" height="9.6" rx="3" fill="none" stroke="currentColor" strokeWidth="1.4" opacity="0.55" />
        <rect x="44.7" y="5.7" width="13.5" height="5.6" rx="1.4" />
        <path d="M65.2 6.8v3.4a1.9 1.9 0 0 0 0-3.4z" opacity="0.55" />
      </svg>
    </div>
  )
}

export function Phone({ dark, children, className, style }: { dark: boolean; children: ReactNode; className?: string; style?: CSSProperties }) {
  const ink = dark ? "#fafafa" : "#0a0a0a"
  return (
    <div className={className} style={{ containerType: "inline-size", position: "relative", ...style }}>
      <div style={{ position: "relative", padding: u(RIM), borderRadius: u(58), background: "#55555a" }}>
        <Key top={150} height={92} />
        <Key top={268} height={54} />
        <div style={{ position: "relative", padding: u(BEZEL), borderRadius: u(55), background: "#050505" }}>
          <div style={{ position: "relative", overflow: "hidden", borderRadius: u(46), isolation: "isolate" }}>
            {children}
            <Status ink={ink} />
            <div style={at({ left: "50%", top: u(10), width: u(20), height: u(20), marginLeft: u(-10), borderRadius: "50%", background: "#050505" })} />
            <div style={at({ left: "50%", bottom: u(7), width: u(118), height: u(4), marginLeft: u(-59), borderRadius: u(2), background: ink, opacity: 0.85 })} />
          </div>
        </div>
      </div>
    </div>
  )
}
