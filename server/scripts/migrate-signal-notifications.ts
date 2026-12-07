/*
 * One-off, run AFTER the `db:push` that adds notifications.source/level/title/
 * ref/data and BEFORE the one that drops signal_notifications: every signal
 * notice moves into the one inbox (notifications.ts, source `signal`), keeping
 * its time and read state. Idempotent (the old row id is the new row's
 * `sig:<id>`); does nothing once the old table is gone.
 *
 *   pnpm exec tsx scripts/migrate-signal-notifications.ts
 */
import { readFileSync } from "node:fs";
import pg from "pg";

const url = process.env.DATABASE_URL || JSON.parse(readFileSync(new URL("../data/config.json", import.meta.url), "utf8")).databaseUrl;
const client = new pg.Client(url);
await client.connect();

const exists = async (table: string, column?: string) =>
  (
    await client.query(
      column ? "select 1 from information_schema.columns where table_name = $1 and column_name = $2" : "select 1 from information_schema.tables where table_name = $1",
      column ? [table, column] : [table],
    )
  ).rows.length > 0;

if (!(await exists("signal_notifications"))) {
  console.log("signal_notifications is already gone: nothing to migrate");
  await client.end();
  process.exit(0);
}
if (!(await exists("notifications", "ref"))) {
  console.error("notifications.ref does not exist yet: run `pnpm db:push` with the new schema first (it keeps signal_notifications until this has run)");
  await client.end();
  process.exit(1);
}

try {
  await client.query("begin");
  const { rows } = await client.query(
    `select n.*, s.name as signal_name from signal_notifications n left join signals s on s.id = n.signal_id order by n.id`,
  );
  let moved = 0;
  for (const n of rows) {
    const data = n.data && typeof n.data === "object" ? n.data : null;
    const ref = {
      source: "signal",
      signalId: n.signal_id ?? "",
      signalName: n.signal_name ?? null,
      runId: n.instance_id,
      nodeId: null,
      ...(typeof data?.askId === "string" ? { askId: data.askId } : {}),
    };
    const res = await client.query(
      `insert into notifications (id, kind, source, level, title, body, ref, data, read, created_at)
       values ($1, 'signal', 'signal', $2, $3, $4, $5, $6, $7, $8) on conflict (id) do nothing`,
      [`sig:${n.id}`, n.level, n.title, n.body || null, ref, n.data, n.read_at !== null, Number(n.at)],
    );
    moved += res.rowCount ?? 0;
  }
  await client.query("commit");
  console.log(`moved ${moved} of ${rows.length} signal notification(s) into notifications`);
} catch (error) {
  await client.query("rollback");
  throw error;
} finally {
  await client.end();
}
