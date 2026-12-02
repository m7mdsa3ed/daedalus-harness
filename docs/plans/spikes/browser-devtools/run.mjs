// Drives chrome-devtools-mcp through its tools against ws://127.0.0.1:<relay>.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execSync } from "node:child_process";
const [relayPort, relayPid] = process.argv.slice(2);
const transport = new StdioClientTransport({
  command: "/tmp/wcv-spike/node_modules/.bin/chrome-devtools-mcp",
  args: [`--wsEndpoint=ws://127.0.0.1:${relayPort}/devtools/browser/spike`, "--no-usage-statistics", "--no-performance-crux", "--screenshotFormat=jpeg", "--screenshotMaxWidth=1280", "--logFile=/tmp/wcv-spike/mcp.log"],
  env: { ...process.env, CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1" },
  stderr: "pipe",
});
const client = new Client({ name: "spike", version: "0" });
await client.connect(transport);
const results = [];
const text = (r) => (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
async function step(name, tool, args = {}, check = () => true, timeout = 45000) {
  const t0 = Date.now();
  try {
    const r = await client.callTool({ name: tool, arguments: args }, undefined, { timeout });
    const t = text(r);
    const ok = !r.isError && check(t, r);
    results.push({ name, ok, ms: Date.now() - t0, note: ok ? "" : t.slice(0, 300) });
    return t;
  } catch (e) { results.push({ name, ok: false, ms: Date.now() - t0, note: String(e.message).slice(0, 300) }); return ""; }
}
const pageId = (t, url) => { const line = t.split("\n").find((l) => l.includes(url)); return line ? Number(line.match(/^(\d+):/)?.[1] ?? line.match(/(\d+)/)?.[1]) : undefined; };
const FORM = "data:text/html," + encodeURIComponent(`<title>form</title><input id=a aria-label=Name><input type=checkbox aria-label=Agree><button onclick="document.title='clicked '+document.querySelector('#a').value">Go</button><button onclick="alert('hi')">Alert</button><a href="#" onclick="window.open('data:text/html,<title>popup</title>popup');return false">Open popup</a><script>console.log('hello console');fetch('data:,x')</script>`);
let t = await step("list_pages", "list_pages");
console.log("PAGES:\n" + t.slice(0, 600));
const first = Number(t.match(/^(\d+):/m)?.[1] ?? 1);
t = await step("new_page", "new_page", { url: FORM }, (t) => t.includes("form"));
const p = Number((t.match(/^(\d+): .*form/m) || [])[1]) || first;
console.log("form pageId", p);
await step("select_page", "select_page", { pageId: p });
const snap = await step("take_snapshot", "take_snapshot", { pageId: p }, (t) => t.includes("Go"));
const uid = (label) => snap.split("\n").find((l) => l.includes(label))?.match(/uid=(\S+)/)?.[1];
await step("fill", "fill", { pageId: p, uid: uid('textbox "Name"'), value: "Ada" });
await step("fill_form", "fill_form", { pageId: p, elements: [{ uid: uid('textbox "Name"'), value: "Grace" }, { uid: uid('checkbox "Agree"'), value: "true" }] });
await step("click", "click", { pageId: p, uid: uid('button "Go"') });
await step("evaluate_script (title after click)", "evaluate_script", { pageId: p, function: "() => document.title" }, (t) => t.includes("clicked Grace"));
await step("hover", "hover", { pageId: p, uid: uid('button "Go"') });
await step("press_key", "press_key", { pageId: p, key: "Tab" });
await step("type_text", "type_text", { pageId: p, text: "x" });
await step("click alert", "click", { pageId: p, uid: uid('button "Alert"') }, () => true, 20000);
await step("handle_dialog", "handle_dialog", { pageId: p, action: "accept" });
await step("click popup", "click", { pageId: p, uid: uid("Open popup") }, () => true, 20000);
t = await step("list_pages after popup", "list_pages", {}, (t) => t.includes("popup"));
console.log("PAGES2:\n" + t.slice(0, 600));
await step("take_screenshot", "take_screenshot", { pageId: p }, (t, r) => r.content.some((c) => c.type === "image") || t.includes("screenshot"));
await step("list_console_messages", "list_console_messages", { pageId: p }, (t) => t.includes("hello console"));
await step("navigate_page", "navigate_page", { pageId: p, type: "url", url: "data:text/html,<title>two</title>two" }, (t) => true);
await step("navigate back", "navigate_page", { pageId: p, type: "back" });
await step("list_network_requests", "list_network_requests", { pageId: p });
await step("wait_for", "wait_for", { pageId: p, text: ["Go"] });
await step("emulate", "emulate", { pageId: p, viewport: "800x600x1" });
await step("resize_page", "resize_page", { pageId: p, width: 900, height: 700 });
await step("performance_start_trace", "performance_start_trace", { pageId: p, reload: false, autoStop: false });
await step("performance_stop_trace", "performance_stop_trace", { pageId: p }, () => true, 60000);
if (process.env.OVERLAY) {
  const r = await fetch(process.env.OVERLAY).then((r) => r.json()).catch((e) => ({ error: e.message }));
  results.push({ name: "Overlay.highlightRect drawn in page", ok: !!r.red, ms: 0, note: JSON.stringify(r) });
  await step("take_snapshot after overlay", "take_snapshot", { pageId: p }, (t) => t.includes("Go"));
}
if (process.env.HOLDTEST) {
  await step("navigate for hold", "navigate_page", { pageId: p, type: "url", url: FORM });
  const s2 = await step("snapshot for hold", "take_snapshot", { pageId: p }, (t) => t.includes("Go"));
  const goUid = s2.split("\n").find((l) => l.includes('button "Go"'))?.match(/uid=(\S+)/)?.[1];
  execSync("touch /tmp/wcv-spike/HOLD"); const t0 = Date.now();
  setTimeout(() => execSync("rm -f /tmp/wcv-spike/HOLD"), Number(process.env.HOLDMS || 10000));
  await step("click with Input held 10s", "click", { pageId: p, uid: goUid }, () => Date.now() - t0 >= Number(process.env.HOLDMS || 10000) - 500, 60000);
  execSync("rm -f /tmp/wcv-spike/HOLD");
  await step("title after held click", "evaluate_script", { pageId: p, function: "() => document.title" }, (t) => t.includes("clicked"));
}
if (relayPid) {
  process.kill(Number(relayPid), "SIGUSR2");
  await new Promise((r) => setTimeout(r, 1500));
  const lp = await step("list_pages after relay drop", "list_pages", {}, (t) => t.includes(":"), 20000);
  console.log("PAGES3:\n" + lp.slice(0, 400));
  const np = Number((lp.match(/^(\d+): .*(form|clicked)/m) || [])[1]);
  await step(`take_snapshot after relay drop (old id ${p} -> new id ${np})`, "take_snapshot", { pageId: np }, (t) => t.includes("Go"), 20000);
  await step("close_page", "close_page", { pageId: np });
} else await step("close_page", "close_page", { pageId: p });
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name} (${r.ms}ms)${r.note ? " :: " + r.note.replace(/\n/g, " ") : ""}`);
await client.close();
process.exit(0);
