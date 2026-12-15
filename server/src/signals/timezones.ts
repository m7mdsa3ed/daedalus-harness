import { isValidTimezone } from "./calendar.js";
import { resolveValue } from "./expr.js";

/**
 * Which timezone a run's local-time rules use: an explicit one, else the
 * server's default (`SIGNAL_DEFAULT_TZ`, else the process's own zone).
 *
 * Upstream inferred a contact's zone from a country name or a phone's dial
 * code on its own. That was their product (one subject = one phone number);
 * here a subject is a PR, a thread or a project, so the engine never guesses
 * one. A flow whose subject is a person asks for it instead, by name, with the
 * two lookups at the foot of this file (`tzOfCountry`, `tzOfPhone` in
 * expressions) and writes the answer where the cadences read it (`state.tz`).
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

// ─── A person's zone, when a flow asks ───────────────────────────────────────

type ZonedLocale = Intl.Locale & { getTimeZones?: () => string[]; timeZones?: string[] };

/**
 * The zone a country is read in when it has several: the one most of its
 * people live in. Everything else takes the first zone ICU lists for it.
 */
const PRIMARY_ZONE: Record<string, string> = {
  US: "America/New_York", CA: "America/Toronto", MX: "America/Mexico_City", BR: "America/Sao_Paulo", AR: "America/Argentina/Buenos_Aires",
  CL: "America/Santiago", EC: "America/Guayaquil", RU: "Europe/Moscow", KZ: "Asia/Almaty", MN: "Asia/Ulaanbaatar", CN: "Asia/Shanghai",
  ID: "Asia/Jakarta", AU: "Australia/Sydney", NZ: "Pacific/Auckland", PT: "Europe/Lisbon", ES: "Europe/Madrid", DE: "Europe/Berlin",
  UA: "Europe/Kyiv", CD: "Africa/Kinshasa", GL: "America/Nuuk", PG: "Pacific/Port_Moresby", MY: "Asia/Kuala_Lumpur", UZ: "Asia/Tashkent",
  FM: "Pacific/Pohnpei", KI: "Pacific/Tarawa", PF: "Pacific/Tahiti", CY: "Asia/Nicosia", PS: "Asia/Hebron", GB: "Europe/London",
};

/** What people write for a country that no locale's own name for it covers. */
const REGION_ALIASES: Record<string, string> = {
  uae: "AE", emirates: "AE", ksa: "SA", "saudi": "SA", uk: "GB", "great britain": "GB", england: "GB", britain: "GB",
  usa: "US", america: "US", "united states of america": "US", russia: "RU", "south korea": "KR", korea: "KR", turkey: "TR",
  "ivory coast": "CI", "czech republic": "CZ", holland: "NL", syria: "SY", iran: "IR", palestine: "PS",
  "السعودية": "SA", "الإمارات": "AE",
};

/** E.164 country calling codes -> region. `1` is the whole North American plan, read as the US; `7` is Russia, with 76/77 Kazakhstan. */
const DIAL_CODES: Record<string, string> = Object.fromEntries(
  (
    "1:US 7:RU 76:KZ 77:KZ 20:EG 27:ZA 30:GR 31:NL 32:BE 33:FR 34:ES 36:HU 39:IT 40:RO 41:CH 43:AT 44:GB 45:DK 46:SE 47:NO 48:PL 49:DE " +
    "51:PE 52:MX 53:CU 54:AR 55:BR 56:CL 57:CO 58:VE 60:MY 61:AU 62:ID 63:PH 64:NZ 65:SG 66:TH 81:JP 82:KR 84:VN 86:CN 90:TR 91:IN 92:PK 93:AF 94:LK 95:MM 98:IR " +
    "211:SS 212:MA 213:DZ 216:TN 218:LY 220:GM 221:SN 222:MR 223:ML 224:GN 225:CI 226:BF 227:NE 228:TG 229:BJ 230:MU 231:LR 232:SL 233:GH 234:NG 235:TD 236:CF 237:CM 238:CV 239:ST " +
    "240:GQ 241:GA 242:CG 243:CD 244:AO 245:GW 248:SC 249:SD 250:RW 251:ET 252:SO 253:DJ 254:KE 255:TZ 256:UG 257:BI 258:MZ 260:ZM 261:MG 262:RE 263:ZW 264:NA 265:MW 266:LS 267:BW 268:SZ 269:KM " +
    "290:SH 291:ER 297:AW 298:FO 299:GL 350:GI 351:PT 352:LU 353:IE 354:IS 355:AL 356:MT 357:CY 358:FI 359:BG 370:LT 371:LV 372:EE 373:MD 374:AM 375:BY 376:AD 377:MC 378:SM 380:UA 381:RS 382:ME 385:HR 386:SI 387:BA 389:MK " +
    "420:CZ 421:SK 423:LI 500:FK 501:BZ 502:GT 503:SV 504:HN 505:NI 506:CR 507:PA 508:PM 509:HT 590:GP 591:BO 592:GY 593:EC 594:GF 595:PY 596:MQ 597:SR 598:UY 599:CW " +
    "670:TL 673:BN 674:NR 675:PG 676:TO 677:SB 678:VU 679:FJ 680:PW 682:CK 685:WS 686:KI 687:NC 688:TV 689:PF 691:FM 692:MH " +
    "850:KP 852:HK 853:MO 855:KH 856:LA 880:BD 886:TW 960:MV 961:LB 962:JO 963:SY 964:IQ 965:KW 966:SA 967:YE 968:OM 970:PS 971:AE 972:IL 973:BH 974:QA 975:BT 976:MN 977:NP " +
    "992:TJ 993:TM 994:AZ 995:GE 996:KG 998:UZ"
  )
    .split(" ")
    .map((pair) => pair.split(":") as [string, string]),
);

const nameKey = (name: string) => name.normalize("NFKD").replace(/[\u0300-\u036f\u064b-\u065f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/^the /, "");

let regionsByName: Map<string, string> | null = null;

/** Every region's name in English and Arabic -> its code, built once from ICU (no table to keep). */
function regionNames(): Map<string, string> {
  if (regionsByName) return regionsByName;
  const map = new Map<string, string>();
  const displays = ["en", "ar"].map((locale) => new Intl.DisplayNames([locale], { type: "region", fallback: "none" }));
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const a of A) {
    for (const b of A) {
      const code = a + b;
      for (const display of displays) {
        const name = display.of(code);
        if (name) map.set(nameKey(name), code);
      }
    }
  }
  for (const [alias, code] of Object.entries(REGION_ALIASES)) map.set(nameKey(alias), code);
  regionsByName = map;
  return map;
}

/** The ISO 3166 region of a country said as a code ("EG") or a name in English or Arabic ("Egypt", "مصر"); null when unknown. */
export function regionOf(country: unknown): string | null {
  if (typeof country !== "string") return null;
  const raw = country.trim();
  if (!raw) return null;
  if (/^[A-Za-z]{2}$/.test(raw) && zonesOf(raw.toUpperCase()).length > 0) return raw.toUpperCase();
  return regionNames().get(nameKey(raw)) ?? null;
}

function zonesOf(region: string): string[] {
  try {
    const locale = new Intl.Locale(`und-${region}`) as ZonedLocale;
    return locale.getTimeZones?.() ?? locale.timeZones ?? [];
  } catch {
    return [];
  }
}

function zoneOfRegion(region: string | null): string | null {
  if (!region) return null;
  const primary = PRIMARY_ZONE[region];
  if (primary && isValidTimezone(primary)) return primary;
  return zonesOf(region).find(isValidTimezone) ?? null;
}

/**
 * The timezone of a country (a code, or its English or Arabic name); null when
 * the country is not recognised. A country with several zones answers its most
 * populous one: a flow that needs better says the zone itself.
 */
export function timezoneOfCountry(country: unknown): string | null {
  return zoneOfRegion(regionOf(country));
}

/**
 * The timezone of a phone number's country calling code. Only an
 * international number (`+20...` or `0020...`) says its country; a local one
 * answers null. A code several countries share (+1) reads as its largest.
 */
export function timezoneOfPhone(phone: unknown): string | null {
  if (typeof phone !== "string" && typeof phone !== "number") return null;
  const raw = String(phone).trim();
  const international = raw.startsWith("+") || raw.startsWith("00");
  if (!international) return null;
  const digits = raw.replace(/\D/g, "").replace(/^00/, "");
  // Longest code first, so 76 and 77 (Kazakhstan) are read before 7 (Russia).
  for (let length = 3; length >= 1; length--) {
    const region = DIAL_CODES[digits.slice(0, length)];
    if (region) return zoneOfRegion(region);
  }
  return null;
}
