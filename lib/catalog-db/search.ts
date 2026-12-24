/**
 * Catalogue database search. Pure SQL building plus execution against anything with a pg-style query().
 * Filters mirror the app's ListingsQuery. Colours are matched here (see colourRegex). Fields the feed cannot answer
 * (transmission, cylinders, accident history, owners) are ignored here and reported as not applied in the reply.
 * Drivetrain is not a column either: it is checked after the search against the VIN decode (lib/drivetrain-filter.ts).
 */
import zipcodes from "zipcodes";
import type { ListingsQuery } from "../listing-types";
import { alnumKey, bodyClassesFor } from "./normalize";

export interface Queryable { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }

export interface DbRow {
  id: string; vin: string; year: number | null; make: string; model: string; trim: string | null;
  condition: string | null; price: number | null; odometer: number | null; body_raw: string | null; body_class: string | null;
  doors: number | null; ext_color: string | null; int_color: string | null; dealer_id: number | null; state: string | null; zip: string | null;
  image_url: string | null; link_override: string | null; dealer_name: string | null; dealer_city: string | null; dealer_street: string | null;
  distance: number | null;
  first_seen?: string | null; price_prev?: number | null; price_changed_at?: string | null; // tracking columns (absent until the loader has added them)
}
export interface DbSearchResult { rows: DbRow[]; total: number | null; localApplied: boolean }

const DEFAULT_LIMIT = 300;
const MAX_LIMIT = 600; // R4-5: best value scores the nearest 600 local cars; every other search still asks for 300 (CANDIDATE_POOL_SIZE in route.ts)
const TOTAL_CAP = 10_000;
export const DEFAULT_RADIUS_MILES = 50;
export const MAX_RADIUS = 1000;

const COLOUR_WORDS: Record<string, string[]> = {
  gray: ["gray", "grey", "charcoal", "graphite", "gunmetal"], grey: ["gray", "grey", "charcoal", "graphite", "gunmetal"], silver: ["silver"], white: ["white", "ivory"],
  black: ["black"], blue: ["blue"], red: ["red", "crimson"], green: ["green"], brown: ["brown", "bronze", "chocolate"], orange: ["orange"], yellow: ["yellow"],
  gold: ["gold"], burgundy: ["burgundy", "maroon", "wine"], beige: ["beige", "tan", "sand", "cashmere"], tan: ["tan", "beige", "sand"],
};
/** Regex (PostgreSQL syntax) for a requested colour list, or null. The feed uses marketing names ("Glacier White", "Brooklyn Grey Metallic"), so this matches whole words. */
export function colourRegex(spec: string | undefined): string | null {
  const words = new Set<string>();
  for (const raw of String(spec ?? "").toLowerCase().split(/[,/]/)) {
    const t = raw.trim().replace(/[^a-z ]/g, "");
    if (!t) continue;
    for (const w of COLOUR_WORDS[t] ?? [t]) words.add(w);
  }
  return words.size ? `\\y(${[...words].join("|")})\\y` : null;
}

class Params {
  readonly values: unknown[] = [];
  add(v: unknown): string { this.values.push(v); return `$${this.values.length}`; }
}

const SELECT_COLS_BASE = `l.id, l.vin, l.year, l.make, l.model, l.trim, l.condition, l.price, l.odometer, l.body_raw, l.body_class, l.doors,
  l.ext_color, l.int_color, l.dealer_id, l.state, l.zip, l.image_url, l.link_override, d.name AS dealer_name, d.city AS dealer_city, d.street AS dealer_street`;
const FROM = `FROM listing l LEFT JOIN dealer d ON d.id = l.dealer_id`;

// Tracking columns (first seen, previous price, price-change date) are created by the loader. The app must work before AND after that
// migration, so it checks once (and again every 5 minutes until they exist) instead of assuming. Dates are read as text (YYYY-MM-DD).
const TRACK_COLS = `, l.first_seen::text AS first_seen, l.price_prev, l.price_changed_at::text AS price_changed_at`;
let SELECT_COLS = SELECT_COLS_BASE;
let trackingChecked = 0;
let trackingPresent = false;
async function ensureTrackingCols(db: Queryable): Promise<void> {
  if (trackingPresent || Date.now() - trackingChecked < 300_000) return;
  trackingChecked = Date.now();
  try {
    const r = await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'listing' AND column_name = 'first_seen' LIMIT 1`);
    trackingPresent = r.rows.length > 0;
  } catch { trackingPresent = false; }
  SELECT_COLS = SELECT_COLS_BASE + (trackingPresent ? TRACK_COLS : "");
}
export function resetTrackingCheckForTests(): void { trackingChecked = 0; trackingPresent = false; SELECT_COLS = SELECT_COLS_BASE; }

function haversine(p: Params, lat: number, lon: number): string {
  const a = p.add(lat), b = p.add(lon);
  return `(3958.8 * 2 * asin(sqrt(power(sin(radians(l.lat - ${a}) / 2), 2) + cos(radians(${a})) * cos(radians(l.lat)) * power(sin(radians(l.lon - ${b}) / 2), 2))))`;
}

export function whereFor(q: ListingsQuery, models: string[] | null, p: Params, opts: { skipModel?: boolean; strictColour?: boolean } = {}): string[] {
  const w: string[] = [];
  if (q.make) w.push(`l.make_key = ${p.add(alnumKey(q.make))}`);
  // A required trim, already resolved to the exact trim strings the database holds (lib/trim-resolution.ts). Cars with no trim stay in so the
  // later checks decide them as before; without this filter a rare trim could fall outside the candidate rows for a popular model.
  if (q.trimIn && q.trimIn.length) w.push(`(l.trim = ANY(${p.add(q.trimIn)}) OR l.trim IS NULL)`);
  if (!opts.skipModel && models && models.length) {
    const keys = models.map(alnumKey).filter(Boolean);
    const extra = (q.electrified?.extraModels ?? []).map(alnumKey).filter(Boolean);
    w.push(extra.length ? `(l.model_key = ANY(${p.add(keys)}) OR l.model_key = ANY(${p.add(extra)}))` : `l.model_key = ANY(${p.add(keys)})`);
  }
  const bodies = bodyClassesFor(q.bodyType) ?? bodyClassesFor(q.vehicleType);
  if (bodies) w.push(`l.body_class = ANY(${p.add(bodies)})`);
  if (q.priceMin != null) w.push(`l.price >= ${p.add(q.priceMin)}`);
  if (q.priceMax != null) w.push(`l.price <= ${p.add(q.priceMax)}`);
  if (q.yearMin != null) w.push(`l.year >= ${p.add(q.yearMin)}`);
  if (q.yearMax != null) w.push(`l.year <= ${p.add(q.yearMax)}`);
  // a new car with no odometer reading is fine for a mileage cap; a used car with none is not
  if (q.mileageMax != null) w.push(`(l.odometer <= ${p.add(q.mileageMax)} OR (l.odometer IS NULL AND l.condition = 'n'))`);
  if (q.used === true) w.push(`l.condition = 'u'`);
  if (q.used === false) w.push(`l.condition = 'n'`);
  if (q.state && /^[A-Za-z]{2}$/.test(q.state)) w.push(`l.state = ${p.add(q.state.toUpperCase())}`);
  if (q.doors != null) w.push(`l.doors = ${p.add(q.doors)}`);
  if (opts.strictColour) { // colour as a real filter (used first; the caller falls back to ranking when too few match)
    const ext = colourRegex(q.exteriorColor), int = colourRegex(q.interiorColor);
    if (ext) w.push(`l.ext_color ~* ${p.add(ext)}`);
    if (int) w.push(`l.int_color ~* ${p.add(int)}`);
  }
  return w;
}

/** Colour is a RANKING boost, not a filter: matching cars sort first so they fall inside the candidate pool; others stay (the per-car colour check still flags a mismatch). */
function colourRank(q: ListingsQuery, p: Params): string {
  const parts: string[] = [];
  const ext = colourRegex(q.exteriorColor), int = colourRegex(q.interiorColor);
  if (ext) parts.push(`(CASE WHEN l.ext_color ~* ${p.add(ext)} THEN 0 ELSE 1 END)`);
  if (int) parts.push(`(CASE WHEN l.int_color ~* ${p.add(int)} THEN 0 ELSE 1 END)`);
  return parts.length ? parts.join(" + ") : "0";
}

/** Electrified request (R4): cars whose model or trim wording matches sort first, so a bounded candidate pool is spent on them. Wording only ranks; nothing is excluded. */
function electrifiedRank(q: ListingsQuery, p: Params): string {
  const e = q.electrified;
  if (!e) return "0";
  const parts: string[] = [];
  const worded = (e.wordedModels ?? []).map(alnumKey).filter(Boolean);
  if (worded.length) parts.push(`l.model_key = ANY(${p.add(worded)})`);
  if (e.trimWording) parts.push(`(l.trim IS NOT NULL AND l.trim ~* ${p.add(e.trimWording)})`);
  for (const k of e.knownHybridOnly ?? []) parts.push(`(l.model_key = ${p.add(k.modelKey)} AND l.year >= ${p.add(k.fromYear)})`);
  // Battery-electric-only makes and models (review F1): an electric request ranks them first although their names carry no electric wording ("Model Y", "iX").
  const bevMakes = (e.bevMakes ?? []).filter(Boolean);
  if (bevMakes.length) parts.push(`l.make_key = ANY(${p.add(bevMakes)})`);
  const bevModels = (e.knownBevOnly ?? []).map((k) => `${k.makeKey}|${k.modelKey}`);
  if (bevModels.length) parts.push(`(l.make_key || '|' || l.model_key) = ANY(${p.add(bevModels)})`); // one array lookup, not one clause per model: cheap on a million rows
  return parts.length ? `(CASE WHEN ${parts.join(" OR ")} THEN 0 ELSE 1 END)` : "0";
}

/** The requested priority (cheapest, lowest mileage, newest) goes first in the local search; distance is the tie-break. */
export function localSortFor(sort: string | undefined, priceCap?: number | null): string {
  switch ((sort ?? "").toLowerCase()) {
    case "price.asc": return "(x.odometer IS NULL) ASC, x.price ASC NULLS LAST, ";
    case "mileage.asc": case "miles.asc": return "x.odometer ASC NULLS LAST, ";
    case "year.desc": return "x.year DESC NULLS LAST, ";
    case "distance.asc": return ""; // R4-5 best value: nearest first (the caller adds x.distance ASC)
    default: return priceCap != null && Number.isFinite(priceCap) && priceCap > 0 ? `(x.price >= ${Math.floor(priceCap * 0.75)}) DESC, x.year DESC NULLS LAST, x.odometer ASC NULLS LAST, ` : ""; // with a ceiling, cars in the top quarter of the budget enter the candidate pool first, newest and lowest mileage first, so cheap nearby cars cannot crowd them out (everything is already inside the asked radius)
  }
}

// Group 2, item 2 (9 Nov 2026): none of these orderings had a final tiebreak, so cars tied on every earlier key could come back in a different order from one run to the next (seen once on the
// three-row, 7-seat search). The VIN, then the feed's own listing id (stable between nightly loads), makes the order the same every time. Measured on the test branch before the change: the same
// plan and the same time with and without the two extra keys (446 ms against 434 ms, warm, 1.49 million rows).
const TIE = ", l.vin ASC, l.id ASC";
function orderFor(sort: string | undefined, hasCeiling = false): string {
  switch ((sort ?? "").toLowerCase()) {
    case "price.asc": return "l.price ASC NULLS LAST, l.year DESC NULLS LAST" + TIE;
    case "price.desc": return "l.price DESC NULLS LAST, l.year DESC NULLS LAST" + TIE;
    case "year.desc": return "l.year DESC NULLS LAST, l.price ASC NULLS LAST" + TIE;
    case "mileage.asc": case "miles.asc": return "l.odometer ASC NULLS LAST, l.price ASC NULLS LAST" + TIE;
    default: return (hasCeiling ? "l.year DESC NULLS LAST, l.price DESC NULLS LAST" : "l.year DESC NULLS LAST, l.price ASC NULLS LAST") + TIE;
  }
}

function limitOf(q: ListingsQuery): number {
  const n = q.limit != null && Number.isFinite(q.limit) ? Math.floor(q.limit) : DEFAULT_LIMIT;
  return Math.min(Math.max(n, 1), MAX_LIMIT);
}

async function countCapped(db: Queryable, whereSql: string, values: unknown[]): Promise<number | null> {
  const r = await db.query(`SELECT count(*)::int AS n FROM (SELECT 1 ${FROM} ${whereSql} LIMIT ${TOTAL_CAP + 1}) t`, values);
  const n = Number(r.rows[0]?.n ?? 0);
  return n > TOTAL_CAP ? null : n; // null = "more than we count", which the app treats as unknown, never as zero
}

/**
 * Per-model share of the candidate rows when a request names two or more models (SYS-20261021-017, option A). Without it the best-ranked 300 rows can all belong to one model
 * (many new cars at one dealer) and the others never reach the result. A model keeps at most this many of its best-ranked rows, the global order is unchanged, and the shares always
 * add up to no more than the limit (review BA22-04: a floor of 60 per model let six families ask for 360 rows against a pool of 300, and the global cut then removed one family
 * entirely, with no note). So every model with a match keeps at least its best row in the pool. Null (no change at all) for one model or none.
 */
function modelQuota(q: ListingsQuery, models: string[] | null, lim: number): number | null {
  if (!models || models.length === 0) return null;
  const keys = new Set([...models.map(alnumKey), ...(q.electrified?.extraModels ?? []).map(alnumKey)].filter(Boolean));
  if (keys.size < 2) return null;
  return Math.max(1, Math.floor(lim / keys.size));
}

async function plainSearch(db: Queryable, q: ListingsQuery, models: string[] | null, strict = false): Promise<DbSearchResult> {
  const p = new Params();
  const w = whereFor(q, models, p, { strictColour: strict });
  const whereSql = w.length ? `WHERE ${w.join(" AND ")}` : "";
  const nWhere = p.values.length; // the count query uses only the filter parameters, not the ranking ones added below
  const cr = colourRank(q, p);
  const er = electrifiedRank(q, p);
  const quota = modelQuota(q, models, limitOf(q));
  const ord = `${er === "0" ? "" : er + ", "}${cr === "0" ? "" : cr + ", "}${orderFor(q.sort, q.priceMax != null)}`;
  const rows = quota == null
    ? await db.query(`SELECT ${SELECT_COLS}, NULL::float AS distance ${FROM} ${whereSql} ORDER BY ${ord} LIMIT ${limitOf(q)}`, p.values)
    : await db.query(
        `SELECT x.* FROM (SELECT ${SELECT_COLS}, NULL::float AS distance, ${er} AS elec_rank, ${cr} AS colour_rank, row_number() OVER (PARTITION BY l.model_key ORDER BY ${ord}) AS rn ${FROM} ${whereSql}) x ` +
          `WHERE x.rn <= ${quota} ORDER BY x.elec_rank ASC, x.colour_rank ASC, ${orderFor(q.sort, q.priceMax != null).replace(/\bl\./g, "x.")} LIMIT ${limitOf(q)}`,
        p.values,
      );
  const total = await countCapped(db, whereSql, p.values.slice(0, nWhere));
  return { rows: rows.rows as unknown as DbRow[], total, localApplied: false };
}

async function localSearch(db: Queryable, q: ListingsQuery, models: string[] | null, origin: { lat: number; lon: number }, radius: number, strict = false): Promise<DbSearchResult> {
  const lim = limitOf(q);
  const run = async (r: number | null, limit: number) => {
    const p = new Params();
    const w = whereFor(q, models, p, { strictColour: strict });
    const dist = haversine(p, origin.lat, origin.lon);
    w.push("l.lat IS NOT NULL");
    if (r != null) {
      const dLat = r / 69, dLon = r / (69 * Math.max(Math.cos((origin.lat * Math.PI) / 180), 0.2));
      w.push(`l.lat BETWEEN ${p.add(origin.lat - dLat)} AND ${p.add(origin.lat + dLat)}`, `l.lon BETWEEN ${p.add(origin.lon - dLon)} AND ${p.add(origin.lon + dLon)}`);
    }
    const cr = colourRank(q, p);
    const er = electrifiedRank(q, p);
    const inner = `SELECT ${SELECT_COLS}, ${dist} AS distance, ${cr} AS colour_rank, ${er} AS elec_rank, l.model_key AS model_key ${FROM} WHERE ${w.join(" AND ")}`;
    const ordX = `x.elec_rank ASC, x.colour_rank ASC, ${localSortFor(q.sort, q.priceMax)}x.distance ASC, x.price ASC NULLS LAST`;
    const quota = modelQuota(q, models, limit);
    const within = r != null ? `WHERE x.distance <= ${p.add(r)}` : "";
    const rows = quota == null
      ? await db.query(`SELECT * FROM (${inner}) x ${within} ORDER BY ${ordX} LIMIT ${limit}`, p.values)
      : await db.query(`SELECT x.* FROM (SELECT x.*, row_number() OVER (PARTITION BY x.model_key ORDER BY ${ordX}) AS rn FROM (${inner}) x ${within}) x WHERE x.rn <= ${quota} ORDER BY ${ordX} LIMIT ${limit}`, p.values);
    return rows.rows as unknown as DbRow[];
  };
  // Only the radius the buyer asked for. Never widened here: a thin result is reported, and widening is offered in the reply.
  const rows = await run(radius, lim);
  if (strict) return { rows, total: rows.length < lim ? rows.length : null, localApplied: true }; // strict colour: no "nearest anywhere" fallback, the caller decides
  if (rows.length === 0) return { rows: [], total: 0, localApplied: true }; // nothing within the radius: say so; never show remote cars
  return { rows, total: rows.length < lim ? rows.length : null, localApplied: true };
}

/** A colour request filters only when at least this many cars match; below that it only ranks (so a search is never emptied by colour naming). */
export const MIN_COLOUR_MATCHES = 3;

export async function searchRows(db: Queryable, q: ListingsQuery, models: string[] | null): Promise<DbSearchResult> {
  await ensureTrackingCols(db);
  const origin = q.zip && /^\d{5}$/.test(q.zip) ? zipcodes.lookup(q.zip) : undefined;
  const radius = q.radius != null && q.radius > 0 ? Math.min(q.radius, MAX_RADIUS) : DEFAULT_RADIUS_MILES;
  if (colourRegex(q.exteriorColor) || colourRegex(q.interiorColor)) {
    const strict = origin ? await localSearch(db, q, models, { lat: origin.latitude, lon: origin.longitude }, radius, true) : await plainSearch(db, q, models, true);
    if (strict.rows.length >= MIN_COLOUR_MATCHES) return strict;
  }
  if (origin) return localSearch(db, q, models, { lat: origin.latitude, lon: origin.longitude }, radius);
  return plainSearch(db, q, models);
}

export async function rowByVin(db: Queryable, vin: string): Promise<DbRow | null> {
  await ensureTrackingCols(db);
  const r = await db.query(`SELECT ${SELECT_COLS}, NULL::float AS distance ${FROM} WHERE l.vin = $1 LIMIT 1`, [vin.toUpperCase()]);
  return (r.rows[0] as unknown as DbRow) ?? null;
}

export async function modelFacets(db: Queryable, q: ListingsQuery, limit = 30): Promise<Array<{ value: string; count: number }>> {
  const p = new Params();
  const w = whereFor({ ...q, trimIn: undefined, electrified: undefined }, null, p, { skipModel: true });
  const r = await db.query(`SELECT l.model AS value, count(*)::int AS count ${FROM} ${w.length ? `WHERE ${w.join(" AND ")}` : ""} GROUP BY l.model ORDER BY count DESC, l.model LIMIT ${Math.max(1, Math.floor(limit))}`, p.values);
  return r.rows.map((x) => ({ value: String(x.value), count: Number(x.count) }));
}

/** Every model name in the catalogue, whatever the make. The caller caches it (lib/catalog-db-source.ts); used to find a model's electrified variants when a request names models but no make. */
export async function allModelNames(db: Queryable): Promise<string[]> {
  const r = await db.query("SELECT l.model AS value FROM listing l WHERE l.model IS NOT NULL AND l.model <> '' GROUP BY l.model");
  return r.rows.map((x) => String(x.value));
}

/** The trim names that exist for the asked make and model (any price, nationwide), with counts: lets the AI retry with a real trim name. */
export async function trimFacets(db: Queryable, q: ListingsQuery, models: string[] | null, limit = 12): Promise<Array<{ value: string; count: number }>> {
  const p = new Params();
  const w = whereFor({ ...q, priceMin: undefined, priceMax: undefined, zip: undefined, state: undefined, trimIn: undefined }, models, p);
  w.push("l.trim IS NOT NULL AND l.trim <> ''");
  const r = await db.query(`SELECT l.trim AS value, count(*)::int AS count ${FROM} WHERE ${w.join(" AND ")} GROUP BY l.trim ORDER BY count DESC, l.trim LIMIT ${Math.max(1, Math.floor(limit))}`, p.values);
  return r.rows.map((x) => ({ value: String(x.value), count: Number(x.count) }));
}

/** #86 (24 Dec 2026): how many cars of the asked make and model (any price, nationwide, same condition and years) carry no trim at all, out of all of them. Counts only. */
export async function noTrimCounts(db: Queryable, q: ListingsQuery, models: string[] | null): Promise<{ noTrim: number; total: number }> {
  const p = new Params();
  const w = whereFor({ ...q, priceMin: undefined, priceMax: undefined, zip: undefined, state: undefined, trimIn: undefined }, models, p);
  const r = await db.query(`SELECT count(*)::int AS total, (count(*) FILTER (WHERE l.trim IS NULL OR l.trim = ''))::int AS no_trim ${FROM} WHERE ${w.join(" AND ")}`, p.values);
  const row = r.rows[0] ?? {};
  return { noTrim: Number(row.no_trim ?? 0), total: Number(row.total ?? 0) };
}

/**
 * Stock photos for cars that have none of their own (23 Oct 2026): for each request, ONE photo of another listing of the same make, model and year (never the same VIN), preferring the
 * same colour, then the same trim, then a new car's photo (cleaner than a used car's). One query for all requests, using the (make_key, model_key, year) index. Only photos from the stock sources in lib/stock-photo-sources.ts qualify (a photo with text on it is never used). A request with no
 * donor simply gets no row. A donor with NO colour (or trim) must never outrank one that matches: in PostgreSQL a NULL sorts FIRST in a descending order, so each comparison is wrapped in COALESCE(..., false) (found on the real data, 23 Oct 2026: a white car got a different colour although white donors existed).
 */
import { stockPhotoSourcePatterns } from "../stock-photo-sources";
export interface StockPhotoRequest { vin: string; makeKey: string; modelKey: string; year: number; color: string; trim: string }
export interface StockPhoto { vin: string; imageUrl: string; colourMatched: boolean }
export async function stockPhotos(db: Queryable, reqs: StockPhotoRequest[]): Promise<StockPhoto[]> {
  if (reqs.length === 0) return [];
  const r = await db.query(
    `SELECT q.q_vin AS vin, d.image_url, d.colour_ok
       FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::text[], $6::text[]) AS q(q_vin, q_make, q_model, q_year, q_color, q_trim)
       CROSS JOIN LATERAL (
         SELECT l.image_url, COALESCE(q.q_color <> '' AND lower(l.ext_color) = q.q_color, false) AS colour_ok
           FROM listing l
          WHERE l.make_key = q.q_make AND l.model_key = q.q_model AND l.year = q.q_year AND l.image_url IS NOT NULL AND l.vin <> q.q_vin AND l.image_url LIKE ANY($7::text[])
          ORDER BY COALESCE(q.q_color <> '' AND lower(l.ext_color) = q.q_color, false) DESC, COALESCE(q.q_trim <> '' AND l.trim = q.q_trim, false) DESC, COALESCE(l.condition = 'n', false) DESC, l.id
          LIMIT 1
       ) d`,
    [reqs.map((x) => x.vin), reqs.map((x) => x.makeKey), reqs.map((x) => x.modelKey), reqs.map((x) => x.year), reqs.map((x) => x.color), reqs.map((x) => x.trim), stockPhotoSourcePatterns()],
  );
  return (r.rows as Array<{ vin: string; image_url: string; colour_ok: boolean }>).map((x) => ({ vin: x.vin, imageUrl: x.image_url, colourMatched: !!x.colour_ok }));
}

// ---- R4-5 best value: the comparable listings for a set of (make, model, year, trim, condition) groups ----
export interface ValueGroupKey { makeKey: string; modelKey: string; year: number; trim: string; used: boolean }
export interface ValueComparableRow { vin: string; makeKey: string; modelKey: string; year: number; trim: string; used: boolean; price: number; miles: number | null; distance: number }
export const VALUE_COMPARABLE_ROW_CAP = 30_000;
/**
 * Same make, model, year, trim and condition as the groups asked for, anywhere inside maxRadiusMiles of the ZIP (null = nationwide), one row per VIN, with the distance in miles.
 * The shopper's price ceiling is deliberately NOT applied (it limits the cars returned, never the benchmark). Mileage rules are applied by the caller.
 * Measured on the test database (10 Nov 2026): at most about 10,700 rows for the widest case, about 5 s for twelve such fetches in one statement.
 */
export async function valueComparables(db: Queryable, zip: string, groups: ValueGroupKey[], maxRadiusMiles: number | null): Promise<ValueComparableRow[]> {
  if (groups.length === 0) return [];
  const origin = /^\d{5}$/.test(zip) ? zipcodes.lookup(zip) : undefined;
  if (!origin) return [];
  const p = new Params();
  const mk = p.add(groups.map((g) => g.makeKey)), md = p.add(groups.map((g) => g.modelKey)), yr = p.add(groups.map((g) => g.year)), tr = p.add(groups.map((g) => g.trim)), cd = p.add(groups.map((g) => (g.used ? "u" : "n")));
  const dist = haversine(p, origin.latitude, origin.longitude);
  const where = ["l.price >= 1000", "l.lat IS NOT NULL", "l.lon IS NOT NULL"];
  if (maxRadiusMiles != null && maxRadiusMiles > 0) {
    const r = Math.min(maxRadiusMiles, MAX_RADIUS), dLat = r / 69, dLon = r / (69 * Math.max(Math.cos((origin.latitude * Math.PI) / 180), 0.2));
    where.push(`l.lat BETWEEN ${p.add(origin.latitude - dLat)} AND ${p.add(origin.latitude + dLat)}`, `l.lon BETWEEN ${p.add(origin.longitude - dLon)} AND ${p.add(origin.longitude + dLon)}`);
  }
  const within = maxRadiusMiles != null && maxRadiusMiles > 0 ? `WHERE x.distance <= ${p.add(Math.min(maxRadiusMiles, MAX_RADIUS))}` : "";
  const sql = `SELECT x.* FROM (SELECT DISTINCT ON (l.vin) l.vin, l.make_key, l.model_key, l.year, l.trim, l.condition, l.price, l.odometer, ${dist} AS distance ` +
    `FROM listing l JOIN unnest(${mk}::text[], ${md}::text[], ${yr}::int[], ${tr}::text[], ${cd}::text[]) AS g(mk, md, yr, tr, cd) ` +
    `ON l.make_key = g.mk AND l.model_key = g.md AND l.year = g.yr AND l.trim = g.tr AND l.condition = g.cd ` +
    `WHERE ${where.join(" AND ")} ORDER BY l.vin, l.id) x ${within} LIMIT ${VALUE_COMPARABLE_ROW_CAP}`;
  const res = await db.query(sql, p.values);
  return res.rows.map((r) => ({
    vin: String(r.vin).trim().toUpperCase(), makeKey: String(r.make_key), modelKey: String(r.model_key), year: Number(r.year), trim: String(r.trim), used: r.condition === "u",
    price: Number(r.price), miles: r.odometer == null ? null : Number(r.odometer), distance: Number(r.distance),
  }));
}
