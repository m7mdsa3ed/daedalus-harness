/* ── Cards a host draws under its own tool calls ──
   The transcript draws every tool call as a step. A surface that gives a tool
   a meaning of its own — the signal Assistant's `propose_changes`, whose call
   is a proposal to apply — provides a renderer here, and the transcript draws
   the card inline: right under a lone call's step, or under the run that holds
   the call, so the run keeps its fold and the card stays readable when it is
   folded. Without a provider nothing changes. */
import { createContext, useContext, type ReactNode } from "react"
import type { ToolItem } from "@/lib/store"

/** The card for one call, or null when the host has nothing to say about it. */
export type ToolCardRenderer = (item: ToolItem) => ReactNode | null

export const ToolCardContext = createContext<ToolCardRenderer | null>(null)

export function useToolCardRenderer(): ToolCardRenderer | null {
  return useContext(ToolCardContext)
}
