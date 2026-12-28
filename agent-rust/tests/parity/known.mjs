/**
 * What differs on purpose. Each entry takes the difference out of both sides,
 * so nothing else in the same place goes unread.
 */
export function known(seen, scenario) {
  // The prompt and the tools' descriptions are each runtime's own words. Which
  // tools a turn has, and what each takes, still has to match.
  for (const { body } of Object.values(seen.requests ?? {}).flat()) reword(body);
  // How fast an answer came and what a turn waited on are the clock's, and so is
  // whether either was long enough to be said.
  for (const { result } of seen.said ?? []) delete result?._meta?.daedalus?.generation;
  for (const { updates } of [seen, ...(seen.log ?? [])])
    for (const u of Object.values(updates ?? {}).flat()) {
      delete u._meta?.daedalus?.lead?.heldMs;
      delete u.call?.timing;
    }
  for (const log of seen.log ?? [])
    for (const { m } of Object.values(log.rest).flat())
      // An empty block the AI SDK keeps for itself: read back, it says nothing.
      if (Array.isArray(m?.content)) m.content = m.content.filter((p) => p.kind !== "anthropic.message_start");
  if (scenario.titles === false)
    // A session taken up again keeps its name; \`agent/\` renames it after the
    // next message, which the harness then ignores.
    for (const log of [seen, ...(seen.log ?? [])])
      for (const list of Object.values(log.updates ?? {})) for (const u of list) if (u.sessionUpdate === "session_info_update") delete u.title;
  if (scenario.idle)
    // What ended between turns is in the history both write. Only here has the
    // conversation that is open read it.
    for (const { body } of seen.requests?.main ?? [])
      body.messages = body.messages.filter((m) => !(m.role === "user" && String(m.content).startsWith("<task-notification>")));
  // Each part of a request is counted as a share of all of it, so other words
  // anywhere change every count. `trace.rs` tests its own.
  for (const log of [seen, ...(seen.log ?? [])]) uncount(log.updates);
  return text(seen, (s) =>
    s
      // The JSON parser's own words for what is wrong.
      .replace(/(JSON parsing failed: Text: [\s\S]*?\nError message: )[^\n"]*/g, "$1<why>")
      // A script's error is said the same, from another engine's stack.
      .replace(/(The script threw:\n)(?:repl\.js:\d+\n[\s\S]*?\n\n)?(\w+)(?:: Unexpected| : unexpected|: unexpected)?[\s\S]*/g, (all, head, name) =>
        `${head}${name}${name === "SyntaxError" ? "" : all.split("\n")[1].slice(name.length)}`,
      )
      // And the system's, for a command that is not there.
      .replace(/spawn (\S+?)(:.*\(os error 2\)| ENOENT)/g, "spawn $1 <not there>"),
  );
}

function text(value, change) {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((v) => text(v, change));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, text(v, change)]));
  return value;
}

function reword(body) {
  for (const tool of body?.tools ?? []) delete (tool.function ?? tool).description;
  const core = (t) => t.replace(/You are Daedalus Agent, a coding agent[\s\S]*?(?=## Tools available to you)/, "<core>\n\n");
  if (body?.system) body.system = text(body.system, core);
  for (const m of body?.messages ?? []) if (m.role === "system") m.content = text(m.content, core);
}

function uncount(lanes) {
  for (const list of Object.values(lanes ?? {}))
    for (const { call } of list)
      if (call) for (const key of ["prompt", "toolUse", "items"]) if (call[key]) call[key] = "<counts>";
}
