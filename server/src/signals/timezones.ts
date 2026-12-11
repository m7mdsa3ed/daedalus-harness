import { isValidTimezone } from "./calendar.js";
import { resolveValue } from "./expr.js";

/**
 * Which timezone a run's local-time rules use: an explicit one, else the
 * server's default (`SIGNAL_DEFAULT_TZ`, else the process's own zone).
 *
 * Upstream inferred a contact's zone from a country name or a phone's dial
 * code. That was their product (one subject = one phone number); here a
 * subject is a PR, a thread or a project, so a zone is said, never guessed.
 */

/** The process zone, read once: what `Intl` resolves with no zone given. */
const PROCESS_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function defaultTimezone(): string {
  const configured = process.env.SIGNAL_DEFAULT_TZ?.trim();
  return configured && isValidTimezone(configured) ? configured : PROCESS_TZ;
}

/** An explicit zone when it is a valid IANA name, else the default. */
export function resolveTimezone(explicit?: string | null): string {
  const tz = typeof explicit === "string" ? explicit.trim() : "";
  return tz && isValidTimezone(tz) ? tz : defaultTimezone();
}

/**
 * A trigger's timezone field as the scheduler reads it: `=settings.tz` and
 * `{{settings.tz}}` resolve against the signal's settings (the template that
 * ships `tz: "=settings.tz"` is counting on exactly that), a literal IANA
 * name stands, and anything else — empty, unresolved, not a zone — is the
 * default. Resolving here is what keeps `Intl` from ever seeing the raw
 * expression (`Invalid time zone specified: =settings.tz`).
 */
export function triggerTimezone(value: unknown, scope: Record<string, unknown>): string {
  const resolved = resolveValue(value, scope);
  return resolveTimezone(typeof resolved === "string" ? resolved : null);
}
