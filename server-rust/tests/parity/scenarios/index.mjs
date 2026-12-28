/** Everything `run.mjs` holds both servers to. An area is one step of the port. */
import { base } from "./base.mjs";
import { daily } from "./daily.mjs";
import { threads } from "./threads.mjs";
import { workspace } from "./workspace.mjs";

export const SCENARIOS = Object.entries({ base, threads, workspace, daily }).flatMap(([area, list]) => list.map((s) => ({ area, ...s })));

const twice = SCENARIOS.find((s, i) => SCENARIOS.findIndex((other) => other.name === s.name) !== i);
if (twice) throw new Error(`two scenarios are called ${twice.name}, and the agent finds its own by that`);
