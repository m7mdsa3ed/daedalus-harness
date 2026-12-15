/*
 * Backfill for turn-end compaction (docs/plans/journal-compaction.md): every
 * closed turn that ended before `compactTurn` shipped, rewritten through the
 * very same method the server calls at `turn_ended`, so the backfill and the
 * live path cannot disagree about what a compacted turn is.
 *
 *   pnpm compact:journal                    dry run, every thread
 *   pnpm compact:journal -- --session <id>  dry run, one thread
 *   pnpm compact:journal -- --apply         rewrite (stop the server first)
 *   pnpm compact:journal -- --apply --vacuum   and VACUUM (ANALYZE) after
 *
 * A dry run compacts each turn inside a transaction it rolls back, so the
 * numbers are the real method's on the real rows and nothing is written.
 *
 * Run --apply with the server stopped: the read gate (`holdRead`) lives in the
 * server's process, so a replay the server is streaming cannot see this one.
 * Each turn is its own transaction, so stopping it halfway leaves every turn
 * either whole or compacted, and a re-run skips what is done (it is idempotent).
 */
import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { closeDb, db } from "../src/db/index.js";
import { SessionJournal } from "../src/session-journal.js";

const { values } = parseArgs({
  options: {
    apply: { type: "boolean", default: false },
    vacuum: { type: "boolean", default: false },
    session: { type: "string" },
  },
});

class DryRun extends Error {}

interface Totals { turns: number; runs: number; removed: number; stripped: number; bytesBefore: number; bytesAfter: number }

async function threadBytes(sessionId: string): Promise<{ rows: number; bytes: number }> {
  const result = await db.execute<{ rows: string; bytes: string | null }>(sql`
    select count(*) as rows, sum(pg_column_size(payload)) as bytes
      from session_events where session_id = ${sessionId}
  `);
  const row = result.rows[0];
  return { rows: Number(row?.rows ?? 0), bytes: Number(row?.bytes ?? 0) };
}

async function closedTurns(sessionId: string): Promise<{ turnId: string; seq: number }[]> {
  const result = await db.execute<{ turnId: string | null; seq: number }>(sql`
    select payload->>'turnId' as "turnId", seq
      from session_events
     where session_id = ${sessionId} and kind = 'turn_ended'
     order by seq
  `);
  return result.rows.filter((row) => row.turnId).map((row) => ({ turnId: row.turnId!, seq: Number(row.seq) }));
}

/** Compact one thread. On a dry run every turn's transaction is rolled back,
    and the size it would have had is measured inside it before the rollback. */
async function compactThread(sessionId: string, apply: boolean): Promise<Totals> {
  const before = await threadBytes(sessionId);
  const totals: Totals = { turns: 0, runs: 0, removed: 0, stripped: 0, bytesBefore: before.bytes, bytesAfter: before.bytes };
  const turns = await closedTurns(sessionId);
  if (apply) {
    const journal = new SessionJournal(db);
    for (const turn of turns) {
      const result = await journal.compactTurn(sessionId, turn.turnId, turn.seq);
      if (result === "busy") throw new Error("busy: a reader in this process holds the log");
      totals.turns += 1;
      totals.runs += result.runs;
      totals.removed += result.removed;
      totals.stripped += result.stripped;
    }
    totals.bytesAfter = (await threadBytes(sessionId)).bytes;
    return totals;
  }
  /* One transaction for the whole thread, rolled back at the end: the turns
     are compacted in order inside it, exactly as --apply would, and the size
     is read before the rollback throws it all away. */
  try {
    await db.transaction(async (tx) => {
      const journal = new SessionJournal(tx as unknown as typeof db);
      for (const turn of turns) {
        const result = await journal.compactTurn(sessionId, turn.turnId, turn.seq);
        if (result === "busy") throw new Error("busy");
        totals.turns += 1;
        totals.runs += result.runs;
        totals.removed += result.removed;
        totals.stripped += result.stripped;
      }
      const after = await tx.execute<{ bytes: string | null }>(sql`
        select sum(pg_column_size(payload)) as bytes from session_events where session_id = ${sessionId}
      `);
      totals.bytesAfter = Number(after.rows[0]?.bytes ?? 0);
      throw new DryRun();
    });
  } catch (error) {
    if (!(error instanceof DryRun)) throw error;
  }
  return totals;
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const ids = values.session
  ? [values.session]
  : (await db.execute<{ id: string }>(sql`
      select s.id from sessions s
       where exists (select 1 from session_events e where e.session_id = s.id)
       order by s.last_activity_at asc
    `)).rows.map((row) => row.id);

console.log(`${values.apply ? "APPLY" : "dry run"}: ${ids.length} thread(s)`);
const sum: Totals = { turns: 0, runs: 0, removed: 0, stripped: 0, bytesBefore: 0, bytesAfter: 0 };
let failed = 0;
for (const [i, id] of ids.entries()) {
  const started = Date.now();
  try {
    const t = await compactThread(id, values.apply);
    for (const key of Object.keys(sum) as (keyof Totals)[]) sum[key] += t[key];
    if (t.removed > 0 || t.stripped > 0 || ids.length === 1) {
      console.log(
        `[${i + 1}/${ids.length}] ${id.slice(0, 8)} turns=${t.turns} runs=${t.runs} rows-${t.removed} stripped=${t.stripped} ` +
          `${mb(t.bytesBefore)} -> ${mb(t.bytesAfter)} (${Date.now() - started}ms)`,
      );
    }
  } catch (error) {
    failed += 1;
    console.error(`[${i + 1}/${ids.length}] ${id.slice(0, 8)} failed:`, error instanceof Error ? error.message : error);
  }
}
console.log(
  `\n${values.apply ? "compacted" : "would compact"} ${sum.turns} turns, ${sum.runs} runs: ` +
    `${sum.removed} rows removed, ${sum.stripped} tool bodies stripped, payload ${mb(sum.bytesBefore)} -> ${mb(sum.bytesAfter)}` +
    (failed ? `, ${failed} thread(s) failed` : ""),
);
if (values.apply && values.vacuum) {
  console.log("VACUUM (ANALYZE) session_events, session_events_fts ...");
  await db.execute(sql`VACUUM (ANALYZE) session_events`);
  await db.execute(sql`VACUUM (ANALYZE) session_events_fts`);
}
await closeDb();
process.exit(failed ? 1 : 0);
