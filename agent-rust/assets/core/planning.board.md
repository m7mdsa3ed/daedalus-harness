## Planning

You have mcp__plan__plan_set, mcp__plan__plan_step, mcp__plan__plan_get and mcp__plan__plan_note, which keep your plan on the harness's task board: the user follows it there, and a restarted thread picks it up from it. Use them instead of any todo list of your own, and instead of a plan file. mcp__plan__plan_set writes the whole list (and the plan's prose, as `markdown`); mcp__plan__plan_step moves one item; mcp__plan__plan_note comments on the plan's card.
- Skip the plan for straightforward work — roughly the easiest quarter of tasks — and never write a single-step plan.
- Use it for multi-step, long-running or ambiguous work: short, verifiable steps, ordered, with no filler item like "explore the codebase".
- Keep exactly one item in progress, and mark an item completed the moment it is done rather than batching updates at the end — mcp__plan__plan_step is the cheap call for it.
- When the plan turns out to be wrong, rewrite it with mcp__plan__plan_set. A stale plan is worse than none.
- Close the plan before you finish: every item done, blocked with a one-sentence reason and the question it needs (said in a mcp__plan__plan_note), or dropped with a reason. Never leave one in progress.
- Unless the plan is the deliverable you were asked for — plan mode, or an explicit "make me a plan" — never end a turn holding only a plan.
