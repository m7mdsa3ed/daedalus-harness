import { isAbsolute, join } from "node:path";
import { eq, inArray } from "drizzle-orm";
import { DATA_DIR, type FcmConfig } from "./config.js";
import { db, pushTokens } from "./db/index.js";
import type { OpenAsks } from "./live-card.js";
import { derive } from "./loopback-secret.js";

const listTokens = async (): Promise<string[]> => await (await db.select({ token: pushTokens.token }).from(pushTokens)).map((r) => r.token);

const liveTokens = async (): Promise<string[]> => (await db.select({ token: pushTokens.token }).from(pushTokens).where(eq(pushTokens.live, true))).map((r) => r.token);

/** FCM's own cap on one `sendEachForMulticast` call. */
const MULTICAST_LIMIT = 500;

/** An hour. Long enough to survive a tunnel through a lift, short enough that
    nothing arrives about a turn the user has long since read. */
const TTL_SECONDS = 60 * 60;

/**
 * A Web Push `Topic` for one kind of event on one thread.
 *
 * The header is spec-constrained — at most 32 URL-safe base64 characters — and
 * neither half of the natural key fits it (a title is prose, a session id is a
 * 36-character UUID), so it is hashed rather than truncated: a truncated UUID
 * would still collide, and a collision here silently *drops* a notification.
 * FNV-1a because this needs to be stable and cheap, not unguessable.
 */
function webpushTopic(title: string, sessionId: string | undefined): string {
  const input = `${title}:${sessionId ?? ""}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Which harness a message is from. A phone may have several, and one says nothing about another's requests. */
const serverMark = (): string => derive("push-server").slice(0, 16);

/** As many requests as fit beside the card. With more a phone is told nothing about them, since one left out would be taken back. */
const ASKS_LIMIT = 2_000;

/** Characters of a push body. FCM refuses a message over 4 KB, and as the
    `invalid-argument` that `send` takes for a device that is gone. */
const BODY_LIMIT = 300;

/**
 * A notice's body as one line for a lock screen. A signal may put a whole
 * report in its notice; the inbox shows all of it, a push only how it opens,
 * and never the source of a fenced block (a drawn answer).
 */
export function pushLine(body: string): string {
  const flat = body.split(/^\s*```/m, 1)[0]!.replace(/\s+/g, " ").trim();
  return flat.length > BODY_LIMIT ? `${flat.slice(0, BODY_LIMIT - 3)}...` : flat;
}

export class Push {
  private messaging: import("firebase-admin/messaging").Messaging | null = null;

  constructor(private fcm?: FcmConfig) {}

  get enabled(): boolean {
    return this.fcm !== undefined;
  }

  /** Public config a client needs to register for push: a browser's, and the
      Android app's when the project has one. */
  clientConfig() {
    if (!this.fcm) return null;
    const { webConfig, vapidKey, android } = this.fcm;
    const { apiKey, projectId, messagingSenderId } = webConfig;
    return {
      firebase: webConfig,
      vapidKey,
      ...(android ? { android: { apiKey, projectId, messagingSenderId, ...android } } : {}),
    };
  }

  async registerToken(token: string, live = false): Promise<void> {
    // Re-registering the same device is the common case, not an error.
    await db.insert(pushTokens).values({ token, live, createdAt: Date.now() }).onConflictDoUpdate({ target: pushTokens.token, set: { live } });
  }

  /** Whether a phone that draws the live card is registered. */
  async wantsLive(): Promise<boolean> {
    return this.enabled && (await liveTokens()).length > 0;
  }

  /** Stop sending to one device. The counterpart to `registerToken`: without it
      turning notifications off in the client is a preference nothing acts on. */
  async unregisterToken(token: string): Promise<void> {
    await db.delete(pushTokens).where(eq(pushTokens.token, token));
  }

  private async connect(fcm: FcmConfig): Promise<import("firebase-admin/messaging").Messaging> {
    if (!this.messaging) {
      const { initializeApp, cert } = await import("firebase-admin/app");
      const { getMessaging } = await import("firebase-admin/messaging");
      // A relative serviceAccountPath is relative to the server directory
      // ("data/…"), not to whatever cwd the process happened to start with.
      const path = fcm.serviceAccountPath;
      this.messaging = getMessaging(
        initializeApp({ credential: cert(isAbsolute(path) ? path : join(DATA_DIR, "..", path)) }),
      );
    }
    return this.messaging;
  }

  /**
   * The live card as it is now (`live-card.ts`), "" to take it away. Only the
   * newest is of use, so they share a collapse key, and `at` lets a phone drop
   * one that was overtaken on its way. High priority, because a lock screen is
   * read while the phone sleeps.
   */
  async sendLive(state: string, open: OpenAsks): Promise<void> {
    if (!this.fcm) return;
    const tokens = await liveTokens();
    if (tokens.length === 0) return;
    const messaging = await this.connect(this.fcm);
    const dead: string[] = [];
    const asks = open.asks.join(" ");
    for (let i = 0; i < tokens.length; i += MULTICAST_LIMIT) {
      const batch = tokens.slice(i, i + MULTICAST_LIMIT);
      const result = await messaging.sendEachForMulticast({
        tokens: batch,
        data: { event: "liveCard", state, at: String(open.at), server: serverMark(), ...(asks.length <= ASKS_LIMIT ? { asks } : {}) },
        android: { priority: "high", ttl: TTL_SECONDS * 1000, collapseKey: "live-card" },
      });
      for (const [n, { error }] of result.responses.entries()) {
        if (error?.code === "messaging/registration-token-not-registered") dead.push(batch[n]!);
        else if (error) console.error("[push] live card:", error.message);
      }
    }
    if (dead.length) await db.delete(pushTokens).where(inArray(pushTokens.token, dead));
  }

  async send(title: string, body: string, data: Record<string, string>): Promise<void> {
    if (!this.fcm) return;
    const messaging = await this.connect(this.fcm);
    const tokens = await listTokens();
    if (tokens.length === 0) return;
    const dead: string[] = [];
    // `sendEachForMulticast` rejects outright above MULTICAST_LIMIT, so an
    // install that crossed it would lose every notification rather than some.
    for (let i = 0; i < tokens.length; i += MULTICAST_LIMIT) {
      const batch = tokens.slice(i, i + MULTICAST_LIMIT);
      // Data-only, deliberately. A `notification` block is displayed by whatever
      // FCM code is running in the service worker, and there is none there any
      // more (client/src/sw.ts owns the `push` event itself so that it needs no
      // Firebase config to survive a worker restart). Sending both would mean two
      // notifications on any client that still has the old worker installed; the
      // title and body ride in `data` instead, which is the contract sw.ts reads.
      const result = await messaging.sendEachForMulticast({
        tokens: batch,
        data: { ...data, title, body: pushLine(body), server: serverMark() },
        // The Android app draws these itself (Messages.java). A data message is
        // held back from a sleeping phone unless it is said to be urgent. No
        // collapse key: a device may only have four of them waiting.
        android: { priority: "high", ttl: TTL_SECONDS * 1000 },
        webpush: {
          headers: {
            // These are turn-completions and questions the agent is blocked on —
            // delaying them to save a radio wake-up defeats the point.
            Urgency: "high",
            // ...and by the same argument they stop being worth delivering.
            // Without a TTL, FCM holds a message for four weeks: a phone that
            // was off overnight would wake to yesterday's finished turns.
            TTL: String(TTL_SECONDS),
            // Collapse a backlog the same way the worker's `tag` collapses one
            // on screen: while a device is unreachable the push service keeps
            // only the newest message per topic, so coming back online means
            // the current state of each thread, not forty rounds of history.
            Topic: webpushTopic(title, data.sessionId),
          },
        },
      });
      for (const [n, response] of result.responses.entries()) {
        const code = response.error?.code;
        if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-argument") {
          dead.push(batch[n]);
        } else if (response.error) {
          // Nothing is sent again, so this line is all there is of an alert that never came.
          console.error("[push] alert:", response.error.message);
        }
      }
    }
    if (dead.length) await db.delete(pushTokens).where(inArray(pushTokens.token, dead));
  }
}
