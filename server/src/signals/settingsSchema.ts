import { z } from "zod";
import type { ValidationIssue } from "./validate.js";

/**
 * Problems of `value` against a JSON Schema, one line each ("path: message").
 * No schema: none. Used for signal settings, manual-start input and webhook
 * bodies.
 */
export function schemaProblems(schema: unknown, value: unknown, what = "schema"): string[] {
  if (schema === undefined || schema === null) return [];
  if (typeof schema !== "object" || Array.isArray(schema)) return [`${what} must be a JSON Schema object`];
  let compiled: z.ZodType;
  try {
    compiled = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err) {
    return [`${what} is not a valid JSON Schema: ${err instanceof Error ? err.message : String(err)}`];
  }
  const res = compiled.safeParse(value);
  if (res.success) return [];
  return res.error.issues.map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`);
}

/**
 * Signal settings are checked against the definition's `settingsSchema`
 * (JSON Schema) when a version is published, so a run never reads settings of
 * the wrong shape. Values may be expressions only where the schema allows a
 * string. No schema: anything goes.
 */
export function validateSettings(schema: unknown, settings: Record<string, unknown>): ValidationIssue[] {
  if (schema !== undefined && schema !== null && (typeof schema !== "object" || Array.isArray(schema))) {
    return [{ level: "error", message: "settingsSchema must be a JSON Schema object" }];
  }
  return schemaProblems(schema, settings, "settingsSchema").map((p) => ({
    level: "error" as const,
    message: p.startsWith("settingsSchema ") ? p : `Setting ${p}`,
  }));
}
