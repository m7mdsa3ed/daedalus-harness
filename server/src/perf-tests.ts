/**
 * Performance tests an agent drives on somebody's device.
 *
 * A device whose owner turned the setting on says so when it opens `/events`
 * (`?perf=1&device=...`). A run is asked for over HTTP, handed to that one
 * socket as `perf_run`, played there on sample data, and answered with one
 * report when it ends, so nothing is sent while frames are being measured.
 *
 * The device owns what a test does: the server only names one of `PERF_TESTS`,
 * so this channel can never ask for more than the app ships.
 *
 * Kept in memory. A run is a reading of one build on one device, and the ones
 * worth keeping are in the conversation that asked for them.
 */
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { z } from "zod";
import { HttpError } from "./http-error.js";
import type { PerfTest, ServerEvent } from "./protocol.js";

export const PERF_TESTS = ["scroll", "stream", "panels", "switch", "type", "split"] as const satisfies readonly PerfTest[];

/** Longer than every test together takes, with its own watchdog in the app. */
const RUN_TIMEOUT_MS = 3 * 60_000;
const KEPT_RUNS = 50;

const ms = z.number().finite().nonnegative();
const Spread = z.object({ p50: ms, p95: ms, p99: ms, max: ms });
const Phase = z.object({
  name: z.string().max(60),
  seconds: ms,
  /** Frames the screen offered, and how many of its beats went by without one. */
  frames: z.number().int().nonnegative(),
  missed: z.number().int().nonnegative(),
  missedPct: ms,
  /** Frames the app drew; the rest of `frames` had nothing new to show. */
  drawn: z.number().int().nonnegative(),
  interval: Spread,
  draw: Spread,
  present: Spread,
  worst: z.array(z.object({ atMs: ms, interval: ms, draw: ms, present: ms })).max(10),
});
export const PerfReport = z.object({
  status: z.enum(["done", "stopped", "failed"]),
  error: z.string().max(500).optional(),
  screenHz: ms.optional(),
  /** What the app was drawn with, which moves the numbers as much as the code. */
  settings: z.record(z.string().max(40), z.union([z.string().max(200), z.number(), z.boolean(), z.null()])).optional(),
  tests: z.array(z.object({ test: z.enum(PERF_TESTS), phases: z.array(Phase).max(20) })).max(PERF_TESTS.length),
});
export type PerfReport = z.infer<typeof PerfReport>;

export interface PerfDevice {
  id: string;
  name: string;
  /** `debug` or `release`: a debug build's times are not the app's. */
  build: string;
  version: string;
  userAgent: string | null;
  connectedAt: number;
}

export interface PerfRun {
  id: string;
  device: PerfDevice;
  tests: PerfTest[];
  status: "running" | PerfReport["status"];
  startedAt: number;
  endedAt: number | null;
  report: PerfReport | null;
}

interface Held {
  run: PerfRun;
  timer: NodeJS.Timeout;
  waiters: Set<() => void>;
}

const isOpen = (ws: WebSocket) => ws.readyState === WebSocket.OPEN;

export class PerfTests {
  private readonly devices = new Map<string, { device: PerfDevice; ws: WebSocket }>();
  private readonly runs = new Map<string, Held>();

  /** Take a device on from its `/events` query; one that did not opt in is ignored. */
  attach(ws: WebSocket, query: URLSearchParams, userAgent: string | null): void {
    const id = query.get("device")?.slice(0, 64);
    if (query.get("perf") !== "1" || !id) return;
    const said = (key: string) => query.get(key)?.slice(0, 80) || "unknown";
    const device: PerfDevice = {
      id,
      name: said("name"),
      build: said("build"),
      version: said("version"),
      userAgent: userAgent?.slice(0, 300) ?? null,
      connectedAt: Date.now(),
    };
    // A reconnect may arrive before the old socket is seen to close.
    this.devices.set(id, { device, ws });
    const detach = () => {
      if (this.devices.get(id)?.ws === ws) this.devices.delete(id);
    };
    ws.on("close", detach);
    ws.on("error", detach);
  }

  listDevices(): (PerfDevice & { busy: boolean })[] {
    return [...this.devices.values()].filter((d) => isOpen(d.ws)).map(({ device }) => ({ ...device, busy: this.busy(device.id) }));
  }

  start(deviceId: string, tests: PerfTest[], timeoutMs = RUN_TIMEOUT_MS): PerfRun {
    const held = this.devices.get(deviceId);
    if (!held || !isOpen(held.ws)) throw new HttpError("that device is not connected with performance testing on", 404);
    if (this.busy(deviceId)) throw new HttpError("that device is already running a test", 409);
    const run: PerfRun = { id: randomUUID(), device: held.device, tests, status: "running", startedAt: Date.now(), endedAt: null, report: null };
    const timer = setTimeout(
      () => this.finish(run.id, { status: "failed", error: "The device never answered. It may be locked, in the background or offline.", tests: [] }),
      timeoutMs,
    );
    timer.unref();
    this.runs.set(run.id, { run, timer, waiters: new Set() });
    this.prune();
    held.ws.send(JSON.stringify({ ev: "perf_run", runId: run.id, tests } satisfies ServerEvent));
    return run;
  }

  /** The device's answer. A run ends once, so a late one is refused. */
  finish(id: string, report: PerfReport): PerfRun {
    const held = this.held(id);
    if (held.run.status !== "running") throw new HttpError("that run has already ended", 409);
    clearTimeout(held.timer);
    Object.assign(held.run, { status: report.status, report, endedAt: Date.now() });
    for (const wake of held.waiters) wake();
    return held.run;
  }

  /** A run as it is, or as it is once it ends or `waitMs` has passed. */
  async read(id: string, waitMs = 0): Promise<PerfRun> {
    const held = this.held(id);
    if (held.run.status === "running" && waitMs > 0) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          held.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, waitMs);
        held.waiters.add(wake);
      });
    }
    return held.run;
  }

  private held(id: string): Held {
    const held = this.runs.get(id);
    if (!held) throw new HttpError("no such run", 404);
    return held;
  }

  private busy(deviceId: string): boolean {
    return [...this.runs.values()].some(({ run }) => run.device.id === deviceId && run.status === "running");
  }

  private prune(): void {
    for (const [id, { run }] of this.runs) {
      if (this.runs.size <= KEPT_RUNS) return;
      if (run.status !== "running") this.runs.delete(id);
    }
  }
}

/** The process's one registry: index.ts attaches `/events` sockets to it. */
export const perfTests = new PerfTests();
