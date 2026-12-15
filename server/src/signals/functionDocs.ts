import { EXPRESSION_FUNCTIONS } from "./expr.js";

/**
 * Builder metadata for the expression language: one signature and one line
 * per function in expr.ts FUNCTIONS, written from the implementation. Times
 * are ISO strings in and out unless noted; `tz` is an IANA zone.
 */
export type FunctionDoc = { name: string; signature: string; description: string; group: string };

const DOCS: Record<string, Omit<FunctionDoc, "name">> = {
  // values
  len: { group: "values", signature: "len(value)", description: "Length of a string or list, number of keys of an object, else 0." },
  keys: { group: "values", signature: "keys(object)", description: "The object's keys (a list's indexes as strings); [] for non-objects." },
  values: { group: "values", signature: "values(object)", description: "The object's values; [] for non-objects." },
  str: { group: "values", signature: "str(value)", description: "Text form: objects as JSON, null as empty string." },
  num: { group: "values", signature: "num(value)", description: "Number(value); null for null or empty string (NaN for non-numeric text)." },
  int: { group: "values", signature: "int(value)", description: "Number truncated toward zero; null for null or empty string." },
  bool: { group: "values", signature: "bool(value)", description: "Truthiness; an empty list is false." },
  json: { group: "values", signature: "json(value)", description: "JSON.stringify of the value (null when missing)." },
  parseJson: { group: "values", signature: "parseJson(text)", description: "Parse JSON text; null when invalid. Non-strings are returned as is." },
  coalesce: { group: "values", signature: "coalesce(a, b, ...)", description: "First argument that is not null and not an empty string." },
  default: { group: "values", signature: "default(value, fallback)", description: "fallback when value is null or an empty string, else value." },
  // strings
  lower: { group: "strings", signature: "lower(text)", description: "Lower-case text." },
  upper: { group: "strings", signature: "upper(text)", description: "Upper-case text." },
  trim: { group: "strings", signature: "trim(text)", description: "Text without leading and trailing whitespace." },
  contains: { group: "strings", signature: "contains(text, part)", description: "Whether text contains part, ignoring case." },
  startsWith: { group: "strings", signature: "startsWith(text, prefix)", description: "Whether text starts with prefix (case-sensitive)." },
  replace: { group: "strings", signature: "replace(text, find, with)", description: "Replace every occurrence of find (plain text, not a regex)." },
  split: { group: "strings", signature: "split(text, separator)", description: "Split text into a list by separator." },
  digits: { group: "strings", signature: "digits(text)", description: "Only the digits of text, e.g. a phone number without + or spaces." },
  matchesAny: { group: "strings", signature: "matchesAny(text, parts)", description: "Whether text contains any item of the list, ignoring case." },
  globAny: { group: "strings", signature: "globAny(paths, patterns)", description: "Whether any path matches any glob (* within a segment, ** across, a trailing / for a directory), e.g. globAny(event.paths, [\"src/**/*.ts\"])." },
  // numbers
  round: { group: "numbers", signature: "round(number, decimals?)", description: "Round to decimals places (default 0)." },
  floor: { group: "numbers", signature: "floor(number)", description: "Round down." },
  ceil: { group: "numbers", signature: "ceil(number)", description: "Round up." },
  abs: { group: "numbers", signature: "abs(number)", description: "Absolute value." },
  min: { group: "numbers", signature: "min(a, b, ...)", description: "Smallest number; lists are flattened into the arguments." },
  max: { group: "numbers", signature: "max(a, b, ...)", description: "Largest number; lists are flattened into the arguments." },
  sum: { group: "numbers", signature: "sum(list)", description: "Sum of the list (null counts as 0)." },
  avg: { group: "numbers", signature: "avg(list)", description: "Average of the list; null for an empty list." },
  // lists
  includes: { group: "lists", signature: "includes(listOrText, value)", description: "List contains value (deep equality), or text contains value (case-sensitive)." },
  first: { group: "lists", signature: "first(list)", description: "First item, or null." },
  indexOf: { group: "lists", signature: "indexOf(list, value)", description: "Index of value in the list (deep equality), -1 when absent." },
  at: { group: "lists", signature: "at(list, index)", description: "Item at index, or null." },
  last: { group: "lists", signature: "last(list)", description: "Last item, or null. (The function; the root `last` is the previous step's output.)" },
  slice: { group: "lists", signature: "slice(list, start, end?)", description: "Items from start up to (not including) end." },
  concat: { group: "lists", signature: "concat(a, b, ...)", description: "One list of all arguments; lists are flattened one level." },
  append: { group: "lists", signature: "append(list, value)", description: "A new list with value added at the end." },
  unique: { group: "lists", signature: "unique(list)", description: "List without duplicates (compared as JSON)." },
  join: { group: "lists", signature: "join(list, separator?)", description: "Items as text joined by separator (default \",\")." },
  pluck: { group: "lists", signature: "pluck(list, key)", description: "The key of every item, e.g. pluck(rows, \"id\")." },
  where: { group: "lists", signature: "where(list, key, value)", description: "Items whose key equals value." },
  whereNot: { group: "lists", signature: "whereNot(list, key, value)", description: "Items whose key does not equal value." },
  whereIn: { group: "lists", signature: "whereIn(list, key, values)", description: "Items whose key equals any of values." },
  sortBy: { group: "lists", signature: "sortBy(list, key, \"asc\"|\"desc\"?)", description: "A sorted copy by the key (ascending by default)." },
  count: { group: "lists", signature: "count(list, key?, value?)", description: "Number of items, or of items whose key equals value." },
  merge: { group: "lists", signature: "merge(a, b, ...)", description: "Shallow-merge objects left to right; non-objects are ignored." },
  pick: { group: "lists", signature: "pick(object, key, ...)", description: "An object with only the given keys (keys may be lists)." },
  // time
  now: { group: "time", signature: "now()", description: "Current time as ISO (the simulated clock in simulations)." },
  nowMs: { group: "time", signature: "nowMs()", description: "Current time in epoch milliseconds." },
  toMs: { group: "time", signature: "toMs(time)", description: "Epoch ms from ms, an ISO string or a Date; null when invalid." },
  date: { group: "time", signature: "date(time)", description: "Normalize ms or a date string to ISO; null when invalid." },
  addMinutes: { group: "time", signature: "addMinutes(time, n)", description: "time plus n minutes, as ISO (negative n goes back)." },
  addHours: { group: "time", signature: "addHours(time, n)", description: "time plus n hours, as ISO." },
  addDays: { group: "time", signature: "addDays(time, n)", description: "time plus n x 24 hours, as ISO (not DST-aware; see addLocalDays)." },
  diffMinutes: { group: "time", signature: "diffMinutes(a, b)", description: "Minutes from b to a (a - b), fractional." },
  isBefore: { group: "time", signature: "isBefore(a, b)", description: "Whether time a is before time b." },
  isAfter: { group: "time", signature: "isAfter(a, b)", description: "Whether time a is after time b." },
  earliest: { group: "time", signature: "earliest(a, b, ...)", description: "Earliest valid time (lists flattened), as ISO." },
  latest: { group: "time", signature: "latest(a, b, ...)", description: "Latest valid time (lists flattened), as ISO." },
  // local time
  tzFor: { group: "local time", signature: "tzFor(tz?)", description: "The zone given when it is a valid IANA name, else SIGNAL_DEFAULT_TZ (the server zone)." },
  tzOfCountry: { group: "local time", signature: "tzOfCountry(country)", description: "The zone of a country said as a code (\"EG\") or a name in English or Arabic; null when unknown. Several zones: the most populous one." },
  tzOfPhone: { group: "local time", signature: "tzOfPhone(phone)", description: "The zone of an international number's country code (+20..., 0020...); null for a local number. Use coalesce(tzOfCountry(c), tzOfPhone(p)) and wrap it in tzFor for a default." },
  localDate: { group: "local time", signature: "localDate(time, tz)", description: "Local calendar day \"YYYY-MM-DD\" in tz." },
  localTime: { group: "local time", signature: "localTime(time, tz)", description: "Local clock time \"HH:MM\" in tz." },
  localHour: { group: "local time", signature: "localHour(time, tz)", description: "Local hour 0-23 in tz." },
  localWeekday: { group: "local time", signature: "localWeekday(time, tz)", description: "ISO weekday in tz: 1 = Monday ... 7 = Sunday." },
  fromLocal: { group: "local time", signature: "fromLocal(day, \"HH:MM\", tz)", description: "The instant of a local day and time in tz, as ISO." },
  addLocalDays: { group: "local time", signature: "addLocalDays(day, n)", description: "Calendar day \"YYYY-MM-DD\" n days later (DST-safe)." },
  inWindow: { group: "local time", signature: "inWindow(time, tz, window)", description: "Whether time falls in the window { start, end, days? } in tz." },
  clampToWindow: { group: "local time", signature: "clampToWindow(time, tz, window)", description: "time when inside the window, else the next window opening, as ISO." },
  parseLocal: { group: "local time", signature: "parseLocal(\"YYYY-MM-DD HH:MM\", tz)", description: "Read a local date-time in tz as ISO; null when it does not match." },
  formatDate: { group: "local time", signature: "formatDate(time, tz?, pattern?)", description: "Format in tz (default UTC) with YYYY MM DD HH mm ss; default \"YYYY-MM-DD HH:mm:ss\"." },
  slotOf: { group: "local time", signature: "slotOf(time, tz, slots)", description: "id of the slot { id, start, end } that time falls in, or null." },
  distinctDays: { group: "local time", signature: "distinctDays(times, tz)", description: "Number of different local days among the times." },
};

export const FUNCTION_DOCS: FunctionDoc[] = EXPRESSION_FUNCTIONS.map((name) => {
  const doc = DOCS[name];
  return doc ? { name, ...doc } : { name, group: "other", signature: `${name}(...)`, description: "" };
});

/** Functions in expr.ts with no doc here; empty when the table is complete. */
export const UNDOCUMENTED_FUNCTIONS = EXPRESSION_FUNCTIONS.filter((n) => !DOCS[n]);

/** Names every expression can read (runtime.ts `scope`). */
export const EXPRESSION_ROOTS: Array<{ name: string; description: string }> = [
  { name: "input", description: "What the instance was started with (trigger payload or subflow input)." },
  { name: "state", description: "The instance's memory, written by Set state steps." },
  { name: "settings", description: "This signal's settings JSON." },
  { name: "subject", description: "{ type, id } the instance runs for (e.g. a lead)." },
  { name: "nodes", description: "Outputs of steps that already ran: nodes.<stepId>." },
  { name: "last", description: "Output of the previous step." },
  { name: "event", description: "Payload of the last event that woke the instance." },
  { name: "instance", description: "{ id, createdAt, signal, waiting, node } of this instance." },
];

/** Extra names some fields see on top of the roots: "<nodeType>.<fieldKey>" -> names. */
export const FIELD_LOCALS: Record<string, Array<{ name: string; description: string }>> = {
  "select.filter": [{ name: "item", description: "The candidate being tested." }],
  "select.by": [{ name: "item", description: "The candidate being scored." }],
  "select.counterKey": [{ name: "item", description: "The candidate whose counter is read." }],
  "subflow.subject": [{ name: "item", description: "The current item when `For each item` is set." }],
  "subflow.input": [{ name: "item", description: "The current item when `For each item` is set." }],
  "switch.cases": [{ name: "value", description: "The evaluated switch value (inside `when`)." }],
  "tool.pick": [{ name: "result", description: "The tool's parsed result." }],
};
