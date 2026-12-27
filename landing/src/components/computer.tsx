import type { CSSProperties, ReactNode } from "react"

/* A laptop and a desk display round a picture, at any size: every measure is a
   share of the device's own width. Inline styles, for the film in ../../video. */
const u = (share: number) => `${share}cqw`
const box = (style: CSSProperties): CSSProperties => ({ containerType: "inline-size", position: "relative", ...style })
type Props = { children: ReactNode; className?: string; style?: CSSProperties }

/** Width over height, to fit one in the room there is. */
export const LAPTOP = 1.74
export const DISPLAY = 1.5

/** Round a 16:10 screen. */
export function Laptop({ children, className, style }: Props) {
  return (
    <div className={className} style={box(style ?? {})}>
      <div style={{ position: "relative", width: u(85), margin: "0 auto", padding: `${u(1.5)} ${u(1.1)} ${u(1.7)}`, boxSizing: "border-box", borderRadius: `${u(2.2)} ${u(2.2)} 0 0`, background: "#08090a", boxShadow: `inset 0 0 0 ${u(0.22)} #8d9298` }}>
        <div style={{ position: "relative", overflow: "hidden", borderRadius: u(0.7), isolation: "isolate" }}>{children}</div>
        <div style={{ position: "absolute", top: u(0.6), left: "50%", width: u(0.5), height: u(0.5), marginLeft: u(-0.25), borderRadius: "50%", background: "#2a2f36" }} />
      </div>
      <div style={{ position: "relative", height: u(2), borderRadius: `${u(0.3)} ${u(0.3)} ${u(1.8)} ${u(1.8)}`, background: "linear-gradient(#d6d9dd 0 28%, #a3a8ae 28% 62%, #747a81)" }}>
        <div style={{ position: "absolute", top: 0, left: "50%", width: u(13), height: u(0.75), marginLeft: u(-6.5), borderRadius: `0 0 ${u(0.7)} ${u(0.7)}`, background: "#8a9096" }} />
      </div>
    </div>
  )
}

/** Round a 16:9 screen, on its stand. */
export function Display({ children, className, style }: Props) {
  return (
    <div className={className} style={box(style ?? {})}>
      <div style={{ padding: u(1.2), borderRadius: u(1.9), background: "#08090a", boxShadow: `inset 0 0 0 ${u(0.2)} #8d9298` }}>
        <div style={{ position: "relative", overflow: "hidden", borderRadius: u(0.7), isolation: "isolate" }}>{children}</div>
      </div>
      <div style={{ width: u(15), height: u(7), margin: "0 auto", background: "linear-gradient(#6d7379, #b3b8bd 45%)" }} />
      <div style={{ width: u(27), height: u(1.1), margin: "0 auto", borderRadius: `${u(0.6)} ${u(0.6)} ${u(0.2)} ${u(0.2)}`, background: "#d0d4d8" }} />
    </div>
  )
}
