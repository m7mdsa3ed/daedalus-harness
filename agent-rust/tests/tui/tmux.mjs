/** The terminal UI in a real terminal: tmux, driven by keys and read as text. */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startProvider } from "../parity/provider.mjs";
import { RUNTIMES } from "../parity/client.mjs";

const tmux = (...args) => execFileSync("tmux", ["-L", "daedalus-test", ...args], { encoding: "utf8" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Long, for a machine that is building something else beside this. */
const PATIENCE = 60_000;
let count = 0;

/** Open one on a script. `config` lays over the provider's own entry. */
export async function open(script, { args = [], files = {}, env = {}, wide = 100, high = 32, config = {}, home } = {}) {
  const provider = await startProvider(script);
  const name = `t${process.pid}-${(count += 1)}`;
  const root = join(tmpdir(), `tui-${name}`);
  const cwd = join(root, "work");
  home ??= join(root, "home");
  for (const dir of [cwd, home]) mkdirSync(dir, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  const models = { "model-one": [200000, 32000, ["text", "image"]], "model-two": [100000, 8000] };
  const fake = { baseUrl: provider.url, protocol: "openai", apiKey: "k", models, ...config };
  writeFileSync(join(home, "config.json"), JSON.stringify({ provider: "fake", providers: { fake } }));
  /* Nothing of this shell's: run from a harness thread it holds that thread's
     own DAEDALUS_AGENT_*, which outrank the config and reach a real provider. */
  const vars = { PATH: process.env.PATH, TERM: "xterm-256color", LANG: "C.UTF-8", HOME: home, DAEDALUS_AGENT_HOME: home, DAEDALUS_AGENT_TITLES: "0", ...env };
  const words = ["env", "-i", ...Object.entries(vars).map(([k, v]) => `${k}=${v}`), RUNTIMES.rust.command, ...args];
  const quoted = words.map((w) => `'${w}'`).join(" ");
  tmux("-f", "/dev/null", "new-session", "-d", "-s", name, "-x", String(wide), "-y", String(high), "-c", cwd, "sh", "-c", `${quoted}; echo "left $?"; sleep 60`);
  const screen = () => tmux("capture-pane", "-p", "-t", name);
  return {
    provider,
    cwd,
    home,
    screen,
    /** tmux's names for keys: Enter, Escape, C-c, BTab. */
    keys: (...keys) => tmux("send-keys", "-t", name, ...keys),
    type: (text) => tmux("send-keys", "-t", name, "-l", text),
    resize: (w, h) => tmux("resize-window", "-t", name, "-x", String(w), "-y", String(h)),
    colours: () => tmux("capture-pane", "-p", "-e", "-t", name),
    /** Wait for the screen to hold something, or show what it held instead. */
    async see(what, ms = PATIENCE) {
      const end = Date.now() + ms;
      const has = (text) => (what instanceof RegExp ? what.test(text) : text.includes(what));
      for (;;) {
        const text = screen();
        if (has(text)) return text;
        if (Date.now() > end) throw new Error(`never saw ${what}\n${text}`);
        await sleep(40);
      }
    },
    async unsee(what, ms = PATIENCE) {
      const end = Date.now() + ms;
      while (screen().includes(what)) {
        if (Date.now() > end) throw new Error(`still there: ${what}\n${screen()}`);
        await sleep(40);
      }
    },
    async close() {
      try {
        tmux("kill-session", "-t", name);
      } catch {
        // gone already
      }
      await provider.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
