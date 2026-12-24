/* ── Collapsible ── Base UI's root and trigger over the app's one fold
   (`ui/fold.tsx`), so whatever is folded opens and closes the same way. Its own
   Panel is not used: it swaps the content in and out in one frame unless each
   caller brings a transition, and a CSS one cannot be turned round. */
import * as React from "react"
import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible"

import { Fold } from "@/components/ui/fold"

const CollapsibleContext = React.createContext<{ open: boolean; id: string }>({ open: false, id: "" })

function Collapsible({ ...props }: Omit<CollapsiblePrimitive.Root.Props, "render">) {
  const id = React.useId()
  return (
    <CollapsiblePrimitive.Root
      data-slot="collapsible"
      {...props}
      render={(root, state) => (
        <CollapsibleContext value={{ open: state.open, id }}>
          <div {...root} />
        </CollapsibleContext>
      )}
    />
  )
}

function CollapsibleTrigger({ ...props }: CollapsiblePrimitive.Trigger.Props) {
  const { open, id } = React.use(CollapsibleContext)
  return (
    <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" aria-controls={open ? id : undefined} {...props} />
  )
}

/** The classes are the content's, inside the box that moves: padding and a
    border are uncovered with it. */
function CollapsibleContent({ ...props }: React.ComponentProps<"div">) {
  const { open, id } = React.use(CollapsibleContext)
  return (
    <Fold open={open}>
      <div id={id} data-slot="collapsible-content" {...props} />
    </Fold>
  )
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent }
