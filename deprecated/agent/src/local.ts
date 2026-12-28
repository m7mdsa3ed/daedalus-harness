import * as acp from "./acp.js";

/* The kinds the SDK's closed SessionUpdate union does not carry. The RFD's
   `subagent_update` is in it and travels on `session/update` itself. */
const EXTENSION_KINDS = new Set(["_daedalus/subagent_usage", "_daedalus/model_call"]);

/** The method an extension kind is re-addressed to — the same name the
    server's `rewriteInbound` uses, so a client registers it once. */
export const EXTENSION_UPDATE_METHOD = "_daedalus/subagent_update";

/* The SDK's SessionUpdateRouter validates every `session/update` against its
   closed union before any handler runs, so the runtime's own kinds
   (`_daedalus/subagent_usage`, `_daedalus/model_call` — one per model call on
   every turn) have to travel under a private method name. Direct
   `connectWith` composition offers no seam for that; this is the seam, exactly
   what the server does on the far side of a pipe. */
function readdress(msg: unknown): unknown {
  const m = msg as { method?: string; params?: { update?: { sessionUpdate?: string } } };
  if (
    m?.method === "session/update" &&
    m.params?.update?.sessionUpdate &&
    EXTENSION_KINDS.has(m.params.update.sessionUpdate)
  ) {
    return { ...m, method: EXTENSION_UPDATE_METHOD };
  }
  return msg;
}

export interface LocalPair {
  agent: acp.ClientContext;
  close(): void;
}

/**
 * Agent and client in one process over in-memory message streams: no spawn,
 * no ndJSON, no stdio. The agent is served exactly as a spawned one is — same
 * app, same handlers, same protocol — so everything that holds over a pipe
 * holds here. What the CLI and the tests both run on.
 */
export function connectLocal(agent: acp.AgentApp, client: acp.ClientApp): LocalPair {
  const a2c = new TransformStream<unknown, unknown>({
    transform: (msg, controller) => controller.enqueue(readdress(msg)),
  });
  const c2a = new TransformStream<unknown, unknown>();
  const agentConn = agent.connect({ writable: a2c.writable, readable: c2a.readable } as acp.Stream);
  const clientConn = client.connect({ writable: c2a.writable, readable: a2c.readable } as acp.Stream);
  return {
    agent: clientConn.agent,
    close: () => {
      clientConn.close();
      agentConn.close();
    },
  };
}
