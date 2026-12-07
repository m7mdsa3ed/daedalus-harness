/*
 * One-off, run BEFORE the `db:push` that drops signals.profile_id/agent_id/
 * model/effort/config_choices: the pair moves from the signal row onto each
 * `agent.run` step that names none (draft and every published version,
 * `applyLegacyPair`), so existing signals keep running on the agent they were
 * made for. Idempotent; does nothing once the columns are gone.
 *
 *   pnpm exec tsx scripts/migrate-signal-pairs.ts
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import { applyLegacyPair } from "../src/signals/legacy-pair.js";

const url = process.env.DATABASE_URL || JSON.parse(readFileSync(new URL("../data/config.json", import.meta.url), "utf8")).databaseUrl;
const client = new pg.Client(url);
await client.connect();

const { rows: cols } = await client.query("select 1 from information_schema.columns where table_name = 'signals' and column_name = 'agent_id'");
if (cols.length === 0) {
  console.log("signals.agent_id is already gone: nothing to migrate");
  await client.end();
  process.exit(0);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

try {
  await client.query("begin");
  const { rows: signals } = await client.query("select id, name, draft, profile_id, agent_id, model, effort, config_choices from signals");
  for (const s of signals) {
    const pair = { profileId: s.profile_id, agentId: s.agent_id, model: s.model || undefined, effort: s.effort || undefined, configChoices: s.config_choices ?? undefined };
    const draft = applyLegacyPair(s.draft, pair);
    const draftChanged = !same(draft, s.draft);
    if (draftChanged) await client.query("update signals set draft = $1 where id = $2", [draft, s.id]);
    const { rows: versions } = await client.query("select id, definition from signal_versions where signal_id = $1", [s.id]);
    let changed = 0;
    for (const v of versions) {
      const next = applyLegacyPair(v.definition, pair);
      if (same(next, v.definition)) continue;
      changed++;
      await client.query("update signal_versions set definition = $1 where id = $2", [next, v.id]);
    }
    console.log(`${s.name}: ${s.agent_id} on ${s.profile_id} -> draft ${draftChanged ? "updated" : "unchanged"}, ${changed} version(s) updated`);
  }
  await client.query("commit");
} catch (error) {
  await client.query("rollback");
  throw error;
} finally {
  await client.end();
}
