import {
  addLocalDays,
  isInWindow,
  localParts,
  minutesToHm,
  nextInWindow,
  parseHm,
  slotAt,
  zonedTimeToUtc,
  type SlotDef,
  type WindowDef,
} from "./calendar.js";
import { resolveTimezone, timezoneOfCountry, timezoneOfPhone } from "./timezones.js";
import { matchesAnyGlob } from "./glob.js";

/**
 * A small, safe expression language for node parameters. No eval, no property
 * access on prototypes, no method calls: only operators, member access and a
 * fixed set of functions. See mawared docs/workflow-engine.md#expressions.
 *
 *   state.followUp.attempts >= settings.ghostedAfter
 *   last.bucket == "busy" ? "retry" : "done"
 *   addMinutes(now(), 5)
 */

export class ExpressionError extends Error {
  constructor(message: string, readonly expression: string) {
    super(`${message} in expression: ${expression}`);
    this.name = "ExpressionError";
  }
}

export type Scope = Record<string, unknown> & { $now?: number };

// ─── Tokenizer ───────────────────────────────────────────────────────────────

type Token =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "id"; v: string }
  | { t: "op"; v: string }
  | { t: "eof" };

const OPERATORS = ["===", "!==", "??", "&&", "||", "==", "!=", "<=", ">=", "=>", "+", "-", "*", "/", "%", "<", ">", "!", "?", ":", ".", ",", "(", ")", "[", "]", "{", "}"];

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let j = i;
      while (j < src.length && /[0-9._]/.test(src[j])) j++;
      tokens.push({ t: "num", v: Number(src.slice(i, j).replace(/_/g, "")) });
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let out = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") {
          const n = src[j + 1];
          out += n === "n" ? "\n" : n === "t" ? "\t" : n;
          j += 2;
        } else {
          out += src[j++];
        }
      }
      if (j >= src.length) throw new ExpressionError("Unterminated string", src);
      tokens.push({ t: "str", v: out });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
      tokens.push({ t: "id", v: src.slice(i, j) });
      i = j;
      continue;
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (!op) throw new ExpressionError(`Unexpected character "${c}"`, src);
    tokens.push({ t: "op", v: op });
    i += op.length;
  }
  tokens.push({ t: "eof" });
  return tokens;
}

// ─── Parser (Pratt) ──────────────────────────────────────────────────────────

type Ast =
  | { k: "lit"; v: unknown }
  | { k: "id"; name: string }
  | { k: "member"; obj: Ast; prop: Ast; computed: boolean; optional?: boolean }
  | { k: "call"; name: string; args: Ast[] }
  | { k: "unary"; op: string; arg: Ast }
  | { k: "bin"; op: string; left: Ast; right: Ast }
  | { k: "cond"; test: Ast; then: Ast; else: Ast }
  | { k: "arr"; items: Ast[] }
  | { k: "obj"; entries: Array<[string, Ast]> };

const BINARY_PRECEDENCE: Record<string, number> = {
  "??": 1,
  "||": 2,
  "&&": 3,
  "==": 4,
  "!=": 4,
  "===": 4,
  "!==": 4,
  "<": 5,
  "<=": 5,
  ">": 5,
  ">=": 5,
  "+": 6,
  "-": 6,
  "*": 7,
  "/": 7,
  "%": 7,
};

class Parser {
  private pos = 0;
  constructor(private readonly tokens: Token[], private readonly src: string) {}

  parse(): Ast {
    const ast = this.expression();
    if (this.peek().t !== "eof") this.fail("Unexpected token");
    return ast;
  }

  private peek(): Token {
    return this.tokens[this.pos];
  }

  private next(): Token {
    return this.tokens[this.pos++];
  }

  private isOp(v: string): boolean {
    const t = this.peek();
    return t.t === "op" && t.v === v;
  }

  private expect(v: string): void {
    if (!this.isOp(v)) this.fail(`Expected "${v}"`);
    this.pos++;
  }

  private fail(message: string): never {
    throw new ExpressionError(message, this.src);
  }

  private expression(): Ast {
    const test = this.binary(0);
    if (this.isOp("?")) {
      this.pos++;
      const then = this.expression();
      this.expect(":");
      const otherwise = this.expression();
      return { k: "cond", test, then, else: otherwise };
    }
    return test;
  }

  private binary(minPrec: number): Ast {
    let left = this.unary();
    for (;;) {
      const t = this.peek();
      if (t.t !== "op") break;
      const prec = BINARY_PRECEDENCE[t.v];
      if (prec === undefined || prec <= minPrec) break;
      this.pos++;
      const right = this.binary(prec);
      left = { k: "bin", op: t.v, left, right };
    }
    return left;
  }

  private unary(): Ast {
    if (this.isOp("!") || this.isOp("-")) {
      const op = (this.next() as { v: string }).v;
      return { k: "unary", op, arg: this.unary() };
    }
    return this.postfix(this.primary());
  }

  private postfix(base: Ast): Ast {
    let node = base;
    for (;;) {
      if (this.isOp(".")) {
        this.pos++;
        const t = this.next();
        if (t.t !== "id") this.fail("Expected property name");
        node = { k: "member", obj: node, prop: { k: "lit", v: t.v }, computed: false };
      } else if (this.isOp("[")) {
        this.pos++;
        const prop = this.expression();
        this.expect("]");
        node = { k: "member", obj: node, prop, computed: true };
      } else {
        return node;
      }
    }
  }

  private primary(): Ast {
    const t = this.next();
    switch (t.t) {
      case "num":
      case "str":
        return { k: "lit", v: t.v };
      case "id": {
        if (t.v === "true") return { k: "lit", v: true };
        if (t.v === "false") return { k: "lit", v: false };
        if (t.v === "null" || t.v === "undefined") return { k: "lit", v: null };
        if (this.isOp("(")) {
          this.pos++;
          const args: Ast[] = [];
          if (!this.isOp(")")) {
            do args.push(this.expression());
            while (this.isOp(",") && ++this.pos);
          }
          this.expect(")");
          if (!(t.v in FUNCTIONS)) this.fail(`Unknown function "${t.v}"`);
          return { k: "call", name: t.v, args };
        }
        return { k: "id", name: t.v };
      }
      case "op":
        if (t.v === "(") {
          const inner = this.expression();
          this.expect(")");
          return inner;
        }
        if (t.v === "[") {
          const items: Ast[] = [];
          if (!this.isOp("]")) {
            do items.push(this.expression());
            while (this.isOp(",") && ++this.pos);
          }
          this.expect("]");
          return { k: "arr", items };
        }
        if (t.v === "{") {
          const entries: Array<[string, Ast]> = [];
          if (!this.isOp("}")) {
            do {
              const keyTok = this.next();
              if (keyTok.t !== "id" && keyTok.t !== "str") this.fail("Expected object key");
              this.expect(":");
              entries.push([String(keyTok.v), this.expression()]);
            } while (this.isOp(",") && ++this.pos);
          }
          this.expect("}");
          return { k: "obj", entries };
        }
        break;
      default:
        break;
    }
    this.fail("Unexpected end of expression");
  }
}

const astCache = new Map<string, Ast>();

export function parseExpression(src: string): Ast {
  const cached = astCache.get(src);
  if (cached) return cached;
  const ast = new Parser(tokenize(src), src).parse();
  if (astCache.size > 2000) astCache.clear();
  astCache.set(src, ast);
  return ast;
}

// ─── Evaluation ──────────────────────────────────────────────────────────────

const BLOCKED_PROPS = new Set(["__proto__", "prototype", "constructor"]);

function getProp(obj: unknown, prop: unknown): unknown {
  if (obj === null || obj === undefined) return null;
  const key = String(prop);
  if (BLOCKED_PROPS.has(key)) return null;
  if (key === "length" && (typeof obj === "string" || Array.isArray(obj))) return obj.length;
  if (typeof obj !== "object") return null;
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return null;
  const value = (obj as Record<string, unknown>)[key];
  return value === undefined ? null : value;
}

function looseEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (typeof a === "object" || typeof b === "object") return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return Boolean(v);
}

function evalAst(ast: Ast, scope: Scope, src: string): unknown {
  switch (ast.k) {
    case "lit":
      return ast.v;
    case "id":
      if (BLOCKED_PROPS.has(ast.name)) return null;
      return Object.prototype.hasOwnProperty.call(scope, ast.name) ? (scope[ast.name] ?? null) : null;
    case "member":
      return getProp(evalAst(ast.obj, scope, src), evalAst(ast.prop, scope, src));
    case "unary": {
      const v = evalAst(ast.arg, scope, src);
      return ast.op === "!" ? !truthy(v) : -Number(v);
    }
    case "cond":
      return truthy(evalAst(ast.test, scope, src)) ? evalAst(ast.then, scope, src) : evalAst(ast.else, scope, src);
    case "arr":
      return ast.items.map((i) => evalAst(i, scope, src));
    case "obj":
      return Object.fromEntries(ast.entries.map(([k, v]) => [k, evalAst(v, scope, src)]));
    case "call": {
      const fn = FUNCTIONS[ast.name];
      return fn(ast.args.map((a) => evalAst(a, scope, src)), scope);
    }
    case "bin": {
      if (ast.op === "&&") {
        const l = evalAst(ast.left, scope, src);
        return truthy(l) ? evalAst(ast.right, scope, src) : l;
      }
      if (ast.op === "||") {
        const l = evalAst(ast.left, scope, src);
        return truthy(l) ? l : evalAst(ast.right, scope, src);
      }
      if (ast.op === "??") {
        const l = evalAst(ast.left, scope, src);
        return l ?? evalAst(ast.right, scope, src);
      }
      const l = evalAst(ast.left, scope, src);
      const r = evalAst(ast.right, scope, src);
      switch (ast.op) {
        case "+":
          return typeof l === "string" || typeof r === "string" ? `${l ?? ""}${r ?? ""}` : Number(l) + Number(r);
        case "-":
          return Number(l) - Number(r);
        case "*":
          return Number(l) * Number(r);
        case "/":
          return Number(l) / Number(r);
        case "%":
          return Number(l) % Number(r);
        case "==":
        case "===":
          return looseEquals(l, r);
        case "!=":
        case "!==":
          return !looseEquals(l, r);
        case "<":
          return (l as number) < (r as number);
        case "<=":
          return (l as number) <= (r as number);
        case ">":
          return (l as number) > (r as number);
        case ">=":
          return (l as number) >= (r as number);
        default:
          throw new ExpressionError(`Unknown operator ${ast.op}`, src);
      }
    }
  }
}

export function evaluate(src: string, scope: Scope): unknown {
  try {
    return evalAst(parseExpression(src), scope, src);
  } catch (err) {
    if (err instanceof ExpressionError) throw err;
    throw new ExpressionError(err instanceof Error ? err.message : String(err), src);
  }
}

/** Parse only, for validation in the builder. Returns the error message or null. */
export function checkExpression(src: string): string | null {
  try {
    parseExpression(src);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// ─── Values: literal, "=expression", or "{{ template }}" ─────────────────────

const TEMPLATE_RE = /\{\{([\s\S]+?)\}\}/g;

function stringify(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Resolve a parameter value against a scope, recursively. */
export function resolveValue(value: unknown, scope: Scope): unknown {
  if (typeof value === "string") {
    if (value.startsWith("=")) return evaluate(value.slice(1), scope);
    if (value.includes("{{")) {
      // A template that is only one placeholder keeps the value's type. The
      // body may not contain "}}": anchored, a lazy match would otherwise
      // stretch over "{{a}}: {{b}}" and evaluate `a}}: {{b` as one expression.
      const single = value.match(/^\{\{((?:(?!\}\})[\s\S])+)\}\}$/);
      if (single) return evaluate(single[1], scope);
      return value.replace(TEMPLATE_RE, (_m, expr: string) => stringify(evaluate(expr, scope)));
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveValue(v, scope));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveValue(v, scope)]));
  }
  return value;
}

/** Every expression inside a value, for validation. */
export function collectExpressions(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (value.startsWith("=")) out.push(value.slice(1));
    else for (const m of value.matchAll(TEMPLATE_RE)) out.push(m[1]);
  } else if (Array.isArray(value)) {
    for (const v of value) collectExpressions(v, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectExpressions(v, out);
  }
  return out;
}

// ─── Functions ───────────────────────────────────────────────────────────────

/** Accepts ms, ISO strings and Dates; null for anything else. */
export function toMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : ms;
  }
  if (v instanceof Date) return v.getTime();
  return null;
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function nowOf(scope: Scope): number {
  return typeof scope.$now === "number" ? scope.$now : Date.now();
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v == null ? [] : [v];
}

type Fn = (args: unknown[], scope: Scope) => unknown;

const FUNCTIONS: Record<string, Fn> = {
  // values
  len: ([v]) => (typeof v === "string" || Array.isArray(v) ? v.length : v && typeof v === "object" ? Object.keys(v).length : 0),
  keys: ([v]) => (v && typeof v === "object" ? Object.keys(v) : []),
  values: ([v]) => (v && typeof v === "object" ? Object.values(v) : []),
  str: ([v]) => stringify(v),
  num: ([v]) => (v === null || v === "" ? null : Number(v)),
  int: ([v]) => (v === null || v === "" ? null : Math.trunc(Number(v))),
  bool: ([v]) => truthy(v),
  json: ([v]) => JSON.stringify(v ?? null),
  parseJson: ([v]) => {
    if (typeof v !== "string") return v ?? null;
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  },
  coalesce: (args) => args.find((a) => a !== null && a !== undefined && a !== "") ?? null,
  default: ([v, d]) => (v === null || v === undefined || v === "" ? d : v),
  // strings
  lower: ([v]) => stringify(v).toLowerCase(),
  upper: ([v]) => stringify(v).toUpperCase(),
  trim: ([v]) => stringify(v).trim(),
  contains: ([s, sub]) => stringify(s).toLowerCase().includes(stringify(sub).toLowerCase()),
  startsWith: ([s, p]) => stringify(s).startsWith(stringify(p)),
  replace: ([s, a, b]) => stringify(s).split(stringify(a)).join(stringify(b)),
  split: ([s, sep]) => stringify(s).split(stringify(sep)),
  digits: ([s]) => stringify(s).replace(/\D/g, ""),
  matchesAny: ([s, list]) => {
    const text = stringify(s).toLowerCase();
    return arr(list).some((p) => text.includes(stringify(p).toLowerCase()));
  },
  globAny: ([paths, patterns]) => matchesAnyGlob(arr(paths).map(stringify), arr(patterns).map(stringify)),
  // numbers
  round: ([v, d]) => {
    const f = 10 ** Number(d ?? 0);
    return Math.round(Number(v) * f) / f;
  },
  floor: ([v]) => Math.floor(Number(v)),
  ceil: ([v]) => Math.ceil(Number(v)),
  abs: ([v]) => Math.abs(Number(v)),
  min: (args) => Math.min(...args.flatMap((a) => arr(a)).map(Number)),
  max: (args) => Math.max(...args.flatMap((a) => arr(a)).map(Number)),
  sum: ([v]) => arr(v).reduce<number>((s, x) => s + Number(x ?? 0), 0),
  avg: ([v]) => {
    const a = arr(v);
    return a.length ? a.reduce<number>((s, x) => s + Number(x ?? 0), 0) / a.length : null;
  },
  // arrays
  includes: ([a, v]) => (typeof a === "string" ? a.includes(stringify(v)) : arr(a).some((x) => looseEquals(x, v))),
  first: ([a]) => arr(a)[0] ?? null,
  indexOf: ([a, v]) => arr(a).findIndex((x) => looseEquals(x, v)),
  at: ([a, i]) => arr(a)[Number(i)] ?? null,
  last: ([a]) => {
    const list = arr(a);
    return list[list.length - 1] ?? null;
  },
  slice: ([a, s, e]) => arr(a).slice(Number(s ?? 0), e == null ? undefined : Number(e)),
  concat: (args) => args.flatMap((a) => arr(a)),
  append: ([a, v]) => [...arr(a), v],
  unique: ([a]) => {
    const seen = new Set<string>();
    return arr(a).filter((x) => {
      const k = JSON.stringify(x);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  },
  join: ([a, sep]) => arr(a).map(stringify).join(sep == null ? "," : stringify(sep)),
  pluck: ([a, key]) => arr(a).map((x) => getProp(x, key)),
  where: ([a, key, value]) => arr(a).filter((x) => looseEquals(getProp(x, key), value)),
  whereNot: ([a, key, value]) => arr(a).filter((x) => !looseEquals(getProp(x, key), value)),
  whereIn: ([a, key, values]) => arr(a).filter((x) => arr(values).some((v) => looseEquals(getProp(x, key), v))),
  sortBy: ([a, key, dir]) => {
    const sign = dir === "desc" ? -1 : 1;
    return [...arr(a)].sort((x, y) => {
      const vx = getProp(x, key) as number | string;
      const vy = getProp(y, key) as number | string;
      return vx === vy ? 0 : vx > vy ? sign : -sign;
    });
  },
  count: ([a, key, value]) => (key == null ? arr(a).length : arr(a).filter((x) => looseEquals(getProp(x, key), value)).length),
  merge: (args) => Object.assign({}, ...args.filter((a) => a && typeof a === "object" && !Array.isArray(a))),
  pick: ([o, ...ks]) => Object.fromEntries(ks.flatMap((k) => arr(k)).map((k) => [String(k), getProp(o, k)])),
  // time (ISO strings in, ISO strings out)
  now: (_a, scope) => iso(nowOf(scope)),
  nowMs: (_a, scope) => nowOf(scope),
  toMs: ([v]) => toMs(v),
  date: ([v]) => iso(toMs(v)),
  addMinutes: ([t, n]) => iso((toMs(t) ?? 0) + Number(n) * 60_000),
  addHours: ([t, n]) => iso((toMs(t) ?? 0) + Number(n) * 3_600_000),
  addDays: ([t, n]) => iso((toMs(t) ?? 0) + Number(n) * 86_400_000),
  diffMinutes: ([a, b]) => ((toMs(a) ?? 0) - (toMs(b) ?? 0)) / 60_000,
  isBefore: ([a, b]) => (toMs(a) ?? 0) < (toMs(b) ?? 0),
  isAfter: ([a, b]) => (toMs(a) ?? 0) > (toMs(b) ?? 0),
  earliest: (args) => iso(Math.min(...args.flatMap((a) => arr(a)).map((x) => toMs(x)).filter((x): x is number => x !== null))),
  latest: (args) => iso(Math.max(...args.flatMap((a) => arr(a)).map((x) => toMs(x)).filter((x): x is number => x !== null))),
  // local time
  tzFor: ([tz]) => resolveTimezone(tz == null ? null : stringify(tz)),
  tzOfCountry: ([country]) => timezoneOfCountry(country),
  tzOfPhone: ([phone]) => timezoneOfPhone(phone),
  localDate: ([t, tz]) => localParts(toMs(t) ?? 0, String(tz)).dateKey,
  localTime: ([t, tz]) => minutesToHm(localParts(toMs(t) ?? 0, String(tz)).minutes),
  localHour: ([t, tz]) => Math.floor(localParts(toMs(t) ?? 0, String(tz)).minutes / 60),
  localWeekday: ([t, tz]) => localParts(toMs(t) ?? 0, String(tz)).weekday,
  /** fromLocal("2026-12-01", "16:00", "Europe/Berlin") -> ISO */
  fromLocal: ([day, hm, tz]) => iso(zonedTimeToUtc(String(day), parseHm(String(hm)), String(tz))),
  addLocalDays: ([day, n]) => addLocalDays(String(day), Number(n)),
  inWindow: ([t, tz, window]) => isInWindow(toMs(t) ?? 0, String(tz), window as WindowDef),
  /** The time when inside the window, else the next window opening. */
  clampToWindow: ([t, tz, window]) => iso(nextInWindow(toMs(t) ?? 0, String(tz), window as WindowDef)),
  /** "2026-12-01 16:00" (or "2026-12-01T16:00") read as local time in tz -> ISO. */
  parseLocal: ([s, tz]) => {
    const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2})/.exec(stringify(s).trim());
    return m ? iso(zonedTimeToUtc(m[1], parseHm(m[2]), String(tz))) : null;
  },
  /** Format a time in tz: "YYYY-MM-DD HH:mm:ss" by default; tokens YYYY MM DD HH mm ss. */
  formatDate: ([t, tz, pattern]) => {
    const ms = toMs(t);
    if (ms === null) return null;
    const p = localParts(ms, String(tz ?? "UTC"));
    const pad = (n: number) => String(n).padStart(2, "0");
    const seconds = new Date(ms).getUTCSeconds();
    return stringify(pattern ?? "YYYY-MM-DD HH:mm:ss")
      .replace("YYYY", String(p.year))
      .replace("MM", pad(p.month))
      .replace("DD", pad(p.day))
      .replace("HH", pad(Math.floor(p.minutes / 60)))
      .replace("mm", pad(p.minutes % 60))
      .replace("ss", pad(seconds));
  },
  slotOf: ([t, tz, slots]) => slotAt(toMs(t) ?? 0, String(tz), slots as SlotDef[])?.id ?? null,
  distinctDays: ([times, tz]) => new Set(arr(times).map((t) => localParts(toMs(t) ?? 0, String(tz)).dateKey)).size,
};

export const EXPRESSION_FUNCTIONS = Object.keys(FUNCTIONS).sort();
