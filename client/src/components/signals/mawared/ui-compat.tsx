/* The mawared builder was written against shadcn on Radix: triggers compose
   with `asChild`, and it uses Popover and DropdownMenu. The harness is shadcn
   on Base UI (`render={...}`, AGENT.md). Rather than rewriting ~40 call sites
   inside the vendored builder, this module gives it the Radix-shaped API it
   expects, built on the harness's own primitives: `asChild` becomes Base UI's
   `render` with the child element, and Popover / DropdownMenu are Base UI's
   popover and menu dressed like the harness's other surfaces. Only the
   vendored builder imports this file. */
import * as React from "react"
import { ToggleGroup as HarnessToggleGroup } from "@/components/ui/toggle-group"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"
import { Menu as MenuPrimitive } from "@base-ui/react/menu"

import * as Tip from "@/components/ui/tooltip"
import * as Col from "@/components/ui/collapsible"
import * as Hover from "@/components/ui/hover-card"
import * as Alert from "@/components/ui/alert-dialog"
import { Button as BaseButton } from "@/components/ui/button"
import { cn } from "@/lib/utils"

type AsChild = { asChild?: boolean; children?: React.ReactNode }

/** `asChild` → Base UI `render`: the single child element is what renders, with the trigger's props merged in. */
function renderProps<P extends AsChild>(props: P): Omit<P, "asChild"> & { render?: React.ReactElement } {
  const { asChild, children, ...rest } = props
  if (asChild && React.isValidElement(children)) return { ...(rest as Omit<P, "asChild" | "children">), render: children } as never
  return { ...(rest as Omit<P, "asChild">), children } as never
}

// ─── Button ──────────────────────────────────────────────────────────────────

export function Button({ asChild, children, ...props }: React.ComponentProps<typeof BaseButton> & { asChild?: boolean }) {
  if (asChild && React.isValidElement(children)) return <BaseButton {...props} render={children as React.ReactElement} />
  return <BaseButton {...props}>{children}</BaseButton>
}

// ─── Tooltip ─────────────────────────────────────────────────────────────────

export function TooltipProvider({ delayDuration, ...props }: React.ComponentProps<typeof Tip.TooltipProvider> & { delayDuration?: number }) {
  return <Tip.TooltipProvider delay={delayDuration ?? props.delay} {...props} />
}
export function Tooltip(props: React.ComponentProps<typeof Tip.Tooltip> & { delayDuration?: number }) {
  const { delayDuration: _d, ...rest } = props
  return <Tip.Tooltip {...rest} />
}
export function TooltipTrigger(props: React.ComponentProps<typeof Tip.TooltipTrigger> & AsChild) {
  return <Tip.TooltipTrigger {...renderProps(props)} />
}
export const TooltipContent = Tip.TooltipContent

// ─── Collapsible ─────────────────────────────────────────────────────────────

export const Collapsible = Col.Collapsible
export function CollapsibleTrigger(props: React.ComponentProps<typeof Col.CollapsibleTrigger> & AsChild) {
  return <Col.CollapsibleTrigger {...renderProps(props)} />
}
export const CollapsibleContent = Col.CollapsibleContent

// ─── Hover card ──────────────────────────────────────────────────────────────

export function HoverCard(props: React.ComponentProps<typeof Hover.HoverCard> & { openDelay?: number; closeDelay?: number }) {
  const { openDelay: _o, closeDelay: _c, ...rest } = props
  return <Hover.HoverCard {...rest} />
}
export function HoverCardTrigger(props: React.ComponentProps<typeof Hover.HoverCardTrigger> & AsChild) {
  return <Hover.HoverCardTrigger {...renderProps(props)} />
}
export const HoverCardContent = Hover.HoverCardContent

// ─── Alert dialog ────────────────────────────────────────────────────────────

export const AlertDialog = Alert.AlertDialog
export const AlertDialogContent = Alert.AlertDialogContent
export const AlertDialogHeader = Alert.AlertDialogHeader
export const AlertDialogFooter = Alert.AlertDialogFooter
export const AlertDialogTitle = Alert.AlertDialogTitle
export const AlertDialogCancel = Alert.AlertDialogCancel
export const AlertDialogAction = Alert.AlertDialogAction
export function AlertDialogDescription(props: React.ComponentProps<typeof Alert.AlertDialogDescription> & AsChild) {
  const { asChild, children, ...rest } = props
  // Radix's asChild here lets the description hold block content; a div does the same.
  if (asChild) return <div className="text-sm text-muted-foreground">{children}</div>
  return <Alert.AlertDialogDescription {...rest}>{children}</Alert.AlertDialogDescription>
}

// ─── Popover ─────────────────────────────────────────────────────────────────

type PopoverProps = { open?: boolean; onOpenChange?: (open: boolean) => void; modal?: boolean; children?: React.ReactNode }

/** Base UI wants the anchor on the positioner; Radix's `PopoverAnchor` sets it from inside. */
const AnchorCtx = React.createContext<{ anchor: Element | null; setAnchor: (el: Element | null) => void } | null>(null)

export function Popover({ open, onOpenChange, modal, children }: PopoverProps) {
  const [anchor, setAnchor] = React.useState<Element | null>(null)
  return (
    <AnchorCtx.Provider value={{ anchor, setAnchor }}>
      <PopoverPrimitive.Root open={open} onOpenChange={onOpenChange ? (o) => onOpenChange(o) : undefined} modal={modal}>
        {children}
      </PopoverPrimitive.Root>
    </AnchorCtx.Provider>
  )
}

export function PopoverTrigger(props: React.ComponentProps<typeof PopoverPrimitive.Trigger> & AsChild) {
  return <PopoverPrimitive.Trigger {...renderProps(props)} />
}

export function PopoverAnchor({ children }: AsChild) {
  const ctx = React.useContext(AnchorCtx)
  const ref = React.useCallback((el: Element | null) => ctx?.setAnchor(el), [ctx])
  if (!React.isValidElement(children)) return <span ref={ref}>{children}</span>
  return React.cloneElement(children as React.ReactElement<{ ref?: React.Ref<Element> }>, { ref })
}

/**
 * A point on the screen as an anchor (a right-click, a double-click): the
 * popup opens at the cursor. A virtual element rather than a `position: fixed`
 * span, because fixed is relative to the nearest ancestor that contains layout
 * (the builder's canvas is a container-query container), which put the popup
 * at the cursor's offset from that ancestor's corner instead.
 */
export type PointAnchor = { getBoundingClientRect: () => DOMRect; contextElement?: Element }
export function pointAnchor(point: { x: number; y: number }): PointAnchor {
  return { getBoundingClientRect: () => new DOMRect(point.x, point.y, 0, 0) }
}

type ContentProps = React.HTMLAttributes<HTMLDivElement> & {
  /** Anchors the popup here instead of at its trigger (or the surrounding PopoverAnchor). */
  anchor?: PointAnchor | Element | null
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
  sideOffset?: number
  alignOffset?: number
  onOpenAutoFocus?: (e: Event) => void
  onCloseAutoFocus?: (e: Event) => void
  onInteractOutside?: (e: Event) => void
  onEscapeKeyDown?: (e: Event) => void
  collisionPadding?: number
}

const SURFACE = "z-50 rounded-lg border bg-popover p-3 text-popover-foreground shadow-md outline-none"

export function PopoverContent({ className, side = "bottom", align = "center", sideOffset = 4, alignOffset = 0, anchor, onOpenAutoFocus: _a, onCloseAutoFocus: _b, onInteractOutside: _c, onEscapeKeyDown: _d, collisionPadding, children, ...rest }: ContentProps) {
  const ctx = React.useContext(AnchorCtx)
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Positioner side={side} align={align} sideOffset={sideOffset} alignOffset={alignOffset} collisionPadding={collisionPadding} anchor={anchor ?? ctx?.anchor ?? undefined} className="z-50">
        <PopoverPrimitive.Popup className={cn(SURFACE, "w-72", className)} {...rest}>
          {children}
        </PopoverPrimitive.Popup>
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  )
}

// ─── Dropdown menu ───────────────────────────────────────────────────────────

export function DropdownMenu({ open, onOpenChange, modal, children }: PopoverProps) {
  return (
    <MenuPrimitive.Root open={open} onOpenChange={onOpenChange ? (o) => onOpenChange(o) : undefined} modal={modal}>
      {children}
    </MenuPrimitive.Root>
  )
}

export function DropdownMenuTrigger(props: React.ComponentProps<typeof MenuPrimitive.Trigger> & AsChild) {
  return <MenuPrimitive.Trigger {...renderProps(props)} />
}

export function DropdownMenuContent({ className, side = "bottom", align = "start", sideOffset = 4, alignOffset = 0, anchor, onCloseAutoFocus: _b, collisionPadding, children, ...rest }: ContentProps) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner side={side} align={align} sideOffset={sideOffset} alignOffset={alignOffset} collisionPadding={collisionPadding} anchor={anchor ?? undefined} className="z-50">
        <MenuPrimitive.Popup className={cn(SURFACE, "min-w-44 p-1", className)} {...rest}>
          {children}
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  )
}

export function DropdownMenuItem({
  className,
  onSelect,
  onClick,
  disabled,
  variant,
  inset: _inset,
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement> & { onSelect?: (e: Event) => void; disabled?: boolean; variant?: "default" | "destructive"; inset?: boolean; asChild?: boolean }) {
  const { asChild: _as, ...props } = rest as typeof rest & { asChild?: boolean }
  return (
    <MenuPrimitive.Item
      disabled={disabled}
      onClick={(e) => {
        onClick?.(e as React.MouseEvent<HTMLDivElement>)
        onSelect?.(e.nativeEvent)
      }}
      className={cn(
        "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground [&_svg]:size-4 [&_svg]:shrink-0",
        variant === "destructive" && "text-destructive data-[highlighted]:text-destructive",
        className,
      )}
      {...props}
    >
      {children}
    </MenuPrimitive.Item>
  )
}

export function DropdownMenuLabel({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("px-2 py-1.5 text-xs font-medium text-muted-foreground", className)} {...props} />
}

export function DropdownMenuSeparator({ className }: { className?: string }) {
  return <MenuPrimitive.Separator className={cn("-mx-1 my-1 h-px bg-border", className)} />
}

export function DropdownMenuShortcut({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return <span className={cn("ml-auto text-xs tracking-widest text-muted-foreground", className)} {...props} />
}

/** Radix-shaped single-select ToggleGroup over the harness's array-valued one. */
type HarnessToggleGroupProps = React.ComponentProps<typeof HarnessToggleGroup>
export function ToggleGroup({ type: _type, value, onValueChange, ...rest }: Omit<HarnessToggleGroupProps, "value" | "onValueChange" | "type"> & {
  type?: "single"
  value?: string
  onValueChange?: (value: string) => void
}) {
  return <HarnessToggleGroup value={value ? [value] : []} onValueChange={(v: unknown[]) => onValueChange?.(String(v[0] ?? ""))} {...rest} />
}
export { ToggleGroupItem } from "@/components/ui/toggle-group"
