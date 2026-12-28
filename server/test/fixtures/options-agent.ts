// The harness side of `options-agent.mjs`: its row, and the files that steer it.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";

export const AGENT = "options-agent";
const ctl = join(process.env.DAEDALUS_DATA_DIR!, "ctl");

export const steer = (name: string, value: string | number = "1"): void => writeFileSync(join(ctl, name), String(value));
export const release = (name: string): void => rmSync(join(ctl, name), { force: true });
export const spawns = (): number => (existsSync(join(ctl, "spawns")) ? readFileSync(join(ctl, "spawns"), "utf8").trim().split("\n").length : 0);

export const profileInput = (baseUrl: string) =>
  ({ name: "test", agents: { [AGENT]: {} }, baseUrl, apiKey: "k", models: [], defaultModel: "", smallModel: "", logoUrl: "" }) as never;

/** The agent's row, as `updateAgent` takes it. */
export const agentRow = () => ({
  name: "Options agent",
  command: process.execPath,
  args: [join(dirname(fileURLToPath(import.meta.url)), "options-agent.mjs")],
  env: { CTL: ctl, TAG: "{baseUrl}" },
});

/** The row, fresh, with nothing steered. */
export async function installAgentRow(): Promise<void> {
  const { agents, db } = await import("../../src/db/index.js");
  const { createAgent } = await import("../../src/registry.js");
  rmSync(ctl, { recursive: true, force: true });
  mkdirSync(ctl, { recursive: true });
  await db.delete(agents).where(eq(agents.id, AGENT));
  await createAgent(AGENT, agentRow());
}
