import { test } from "node:test";
import assert from "node:assert/strict";
import { BUILDER_SCHEMAS, type JsonSchema } from "../../src/signals/schemas.js";
import { listNodeTypes } from "../../src/signals/nodes/registry.js";

/** Every property key with no `title`, `type` or `description`, as a dotted path; a const tag needs no title. */
function undocumented(s: JsonSchema | undefined, path: string, out: string[] = []): string[] {
  if (!s || typeof s !== "object") return out;
  for (const [k, p] of Object.entries(s.properties ?? {})) {
    const at = `${path}.${k}`;
    if (!p.title && p.const === undefined) out.push(`${at}: title`);
    if (p.type === undefined && !p.oneOf) out.push(`${at}: type`);
    if (!p.description) out.push(`${at}: description`);
    undocumented(p, at, out);
  }
  if (s.items) undocumented(s.items, `${path}[]`, out);
  for (const o of s.oneOf ?? []) undocumented(o, `${path}|${o.title ?? ""}`, out);
  if (typeof s.additionalProperties === "object") undocumented(s.additionalProperties, `${path}{}`, out);
  return out;
}

test("every key of the builder schemas has a title, a type and a description", () => {
  const gaps = Object.entries(BUILDER_SCHEMAS).flatMap(([name, s]) => undocumented(s, name));
  assert.deepEqual(gaps, []);
});

test("a default is one of the key's enum values", () => {
  const bad: string[] = [];
  const walk = (s: JsonSchema | undefined, path: string) => {
    if (!s || typeof s !== "object") return;
    for (const [k, p] of Object.entries(s.properties ?? {})) {
      if (p.default !== undefined && p.enum && !p.enum.includes(p.default)) bad.push(`${path}.${k}`);
      walk(p, `${path}.${k}`);
    }
    if (s.items) walk(s.items, `${path}[]`);
    for (const o of s.oneOf ?? []) walk(o, path);
    if (typeof s.additionalProperties === "object") walk(s.additionalProperties, `${path}{}`);
  };
  for (const [name, s] of Object.entries(BUILDER_SCHEMAS)) walk(s, name);
  for (const spec of listNodeTypes()) for (const f of spec.fields) walk(f.schema, `${spec.type}.${f.key}`);
  assert.deepEqual(bad, []);
});

test("every key of a node field's schema has a title, a type and a description", () => {
  const gaps = listNodeTypes().flatMap((spec) => spec.fields.flatMap((f) => undocumented(f.schema, `${spec.type}.${f.key}`)));
  assert.deepEqual(gaps, []);
});
