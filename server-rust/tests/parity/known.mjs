/**
 * Where the two servers are meant to differ. Each is taken out of both sides, so the rest of the same place is still read.
 */

/** The harness's own MCP servers are programs in `server/`, and addresses of the server itself here: a phone has no Node
    to run one with. What they answer is compared all the same, through the agent (`turn.mcp`). */
const own = ({ name, args, url }) =>
  args?.some((arg) => /\/(src|dist)\/[\w/-]+-mcp\.[jt]s$/.test(arg)) || /^http:\/\/127\.0\.0\.1:<port>\/(?!mx\/)/.test(url) ? { name, own: true } : null;

export function known(seen) {
  for (const { params } of seen.agent.flatMap((spawn) => spawn.heard)) if (params?.mcpServers) params.mcpServers = params.mcpServers.map((server) => own(server) ?? server);
  return seen;
}
