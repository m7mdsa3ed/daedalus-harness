// The store contract on the scratch Postgres (test/require-temp-data.ts).
// Every test starts from empty signal tables.
// Run: pnpm test:signal-pg
import "../require-temp-data.js";
import { test } from "node:test";
import { STORE_CONTRACT } from "./storeContract.js";

const { db, closeDb, signals, signalVersions } = await import("../../src/db/index.js");
const { sql } = await import("drizzle-orm");
const { PgStore } = await import("../../src/signals/pgStore.js");
const { ASK_EVERYTHING } = await import("../../src/autonomy.js");

const reset = async () => {
  await db.execute(
    sql`truncate signal_schedule, signal_mailbox, signal_resource_holders, signal_resources, signal_outbox, signal_counters, signal_events, signal_asks, signal_event_log, signal_instances, signal_versions, signals restart identity cascade`,
  );
};

const seedSignal = async (status: string) => {
  const now = Date.now();
  await db.insert(signals).values({
    id: "1",
    slug: "w",
    name: "w",
    status: status as "active",
    draft: {},
    projectId: "p",
    autonomy: ASK_EVERYTHING,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(signalVersions).values({ id: "v1", signalId: "1", version: 1, definition: { nodes: [], edges: [], triggers: [] }, createdAt: now });
  await db.update(signals).set({ activeVersionId: "v1" }).where(sql`id = '1'`);
};

for (const [name, run] of STORE_CONTRACT) {
  test(`PgStore: ${name}`, async () => {
    await reset();
    await run({ store: new PgStore(), seed: seedSignal });
  });
}

test("PgStore: teardown", async () => {
  await reset();
  await closeDb();
});

