import type { Hono } from "hono";
import { z } from "zod";
import { PERF_TESTS, PerfReport, type PerfTests } from "../perf-tests.js";

const StartBody = z.object({
  deviceId: z.string().min(1),
  /** All of them when left out. */
  tests: z.array(z.enum(PERF_TESTS)).min(1).max(PERF_TESTS.length).optional(),
});

/** Performance tests on a connected device (`perf-tests.ts`): `/api/perf/*`. */
export function perfRoutes(app: Hono, deps: { perf: PerfTests }): void {
  const { perf } = deps;

  app.get("/api/perf/devices", (c) => c.json({ devices: perf.listDevices(), tests: PERF_TESTS }));

  app.post("/api/perf/runs", async (c) => {
    const parsed = StartBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const tests = [...new Set(parsed.data.tests ?? PERF_TESTS)];
    return c.json(perf.start(parsed.data.deviceId, tests), 201);
  });

  app.get("/api/perf/runs/:id", async (c) => {
    const wait = z.coerce.number().min(0).max(60).catch(0).parse(c.req.query("wait") ?? 0);
    return c.json(await perf.read(c.req.param("id"), wait * 1000));
  });

  app.post("/api/perf/runs/:id/report", async (c) => {
    const parsed = PerfReport.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    perf.finish(c.req.param("id"), parsed.data);
    return c.json({ ok: true });
  });
}
