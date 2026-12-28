/**
 * A scripted model provider that records what it was sent.
 *
 * Both runtimes are pointed at one of these, given the same script and driven
 * by the same ACP conversation, so the request bodies can be compared byte for
 * byte. It speaks both wires: OpenAI-compatible `/chat/completions` and
 * Anthropic `/messages`.
 *
 * A script is a list of answers, handed out in order:
 *   { text }                       a prose answer
 *   { thinking, signature, text }  thinking, then prose
 *   { calls: [{ id, name, input }], text? }
 *   { status, body, headers }      an HTTP failure
 *   { finish }                     overrides the finish reason
 *   { error }                      an error chunk inside a 200 stream
 *   { usage }                      overrides the token counts
 *   { delayMs, chunkMs }           waits before answering, and between chunks
 *   { as }                         the conversation the request is filed under
 * A call's `raw` replaces its arguments text, for malformed ones.
 *
 * An answer with `when` waits for the request it is for: a substring of the
 * body, or a test of it. Calls that run beside each other arrive in any order.
 */
import { createServer } from "node:http";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function openaiFrames(a) {
  const frame = (delta, finish = null, extra = {}) => ({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "served-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  });
  const out = [];
  if (a.thinking) for (const t of a.thinking.split(/(?<= )/)) out.push(frame({ reasoning_content: t }));
  if (a.text) for (const t of a.text.split(/(?<= )/)) out.push(frame({ content: t }));
  if (a.error) {
    out.push({ error: a.error });
    return out;
  }
  (a.calls ?? []).forEach((c, index) => {
    const args = c.raw ?? JSON.stringify(c.input ?? {});
    const cut = Math.floor(args.length / 2);
    out.push(frame({ tool_calls: [{ index, id: c.id, type: "function", function: { name: c.name, arguments: args.slice(0, cut) } }] }));
    out.push(frame({ tool_calls: [{ index, function: { arguments: args.slice(cut) } }] }));
  });
  out.push(frame({}, a.finish ?? (a.calls?.length ? "tool_calls" : "stop")));
  const usage = a.usage ?? { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 400 } };
  out.push({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "served-model", choices: [], usage });
  return out;
}

function anthropicFrames(a) {
  const usage = a.usage ?? { input_tokens: 600, cache_read_input_tokens: 400, cache_creation_input_tokens: 0, output_tokens: 1 };
  const out = [{ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "served-model", content: [], stop_reason: null, stop_sequence: null, usage } }];
  let index = 0;
  const block = (start, deltas) => {
    out.push({ type: "content_block_start", index, content_block: start });
    for (const delta of deltas) out.push({ type: "content_block_delta", index, delta });
    out.push({ type: "content_block_stop", index });
    index += 1;
  };
  if (a.thinking !== undefined)
    block({ type: "thinking", thinking: "", signature: "" }, [
      ...a.thinking.split(/(?<= )/).map((thinking) => ({ type: "thinking_delta", thinking })),
      ...(a.signature ? [{ type: "signature_delta", signature: a.signature }] : []),
    ]);
  if (a.text) block({ type: "text", text: "" }, a.text.split(/(?<= )/).map((text) => ({ type: "text_delta", text })));
  if (a.error) {
    out.push({ type: "error", error: a.error });
    return out;
  }
  for (const c of a.calls ?? []) {
    const args = c.raw ?? JSON.stringify(c.input ?? {});
    const cut = Math.floor(args.length / 2);
    block({ type: "tool_use", id: c.id, name: c.name, input: {} }, [
      { type: "input_json_delta", partial_json: args.slice(0, cut) },
      { type: "input_json_delta", partial_json: args.slice(cut) },
    ]);
  }
  out.push({ type: "message_delta", delta: { stop_reason: a.finish ?? (a.calls?.length ? "tool_use" : "end_turn"), stop_sequence: null }, usage: { output_tokens: 50 } });
  out.push({ type: "message_stop" });
  return out;
}

/** Start one. `requests` fills as calls arrive: `{ path, headers, body }`. */
export async function startProvider(script) {
  const queue = [...script];
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const body = JSON.parse(raw || "{}");
      const at = queue.findIndex(({ when }) => !when || (typeof when === "string" ? raw.includes(when) : when(body)));
      const [answer = { status: 500, body: { error: { message: "the script ran out" } } }] = at < 0 ? [] : queue.splice(at, 1);
      requests.push({ path: req.url, headers: req.headers, body, stream: answer.as ?? "main" });
      if (answer.delayMs) await sleep(answer.delayMs);
      if (answer.status) {
        res.writeHead(answer.status, { "content-type": "application/json", ...(answer.headers ?? {}) });
        res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? {}));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const anthropic = req.url.endsWith("/messages");
      for (const f of anthropic ? anthropicFrames(answer) : openaiFrames(answer)) {
        if (anthropic) res.write(`event: ${f.type}\n`);
        res.write(`data: ${JSON.stringify(f)}\n\n`);
        // Slow enough that the stream has a speed to measure.
        await sleep(answer.chunkMs ?? 3);
      }
      if (!anthropic) res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    left: () => queue.length,
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))),
  };
}
