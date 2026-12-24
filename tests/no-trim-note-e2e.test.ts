// #86 option 3 (24 Dec 2026), end to end: a trim request for a model whose cars carry no trim says so with counts, still shows no car as a match, and never
// says it for models that do have trims. Real route, real PostgreSQL, synthetic cars. Skipped when TEST_DATABASE_URL is not set. NO real partner data. Use a disposable database only: it drops tables.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const DB = process.env.TEST_DATABASE_URL;
process.env.LISTING_SOURCE = "catalog_db";
process.env.DATABASE_URL = DB ?? "postgres://unused";
process.env.AUTO_DEV_API_KEY = "k"; process.env.IMAGE_PROXY_SECRET = "s3cret";

import { Pool } from "pg";
import { FEED_COLUMNS, buildTrackingUrl } from "../lib/catalog-db/normalize";
import { loadFeed } from "../lib/catalog-db/load";
import { setCatalogDbPoolForTests } from "../lib/catalog-db-source";

const DEALERS: Record<number, [string, string, string, string]> = { 1: ["Test Honda Beverly", "Beverly Hills", "CA", "90210"], 2: ["Test Auto LA", "Los Angeles", "CA", "90001"], 3: ["Test Motors Austin", "Austin", "TX", "78701"] };
const vinFor = (n: number) => `1HGCV1F3${String(n).padStart(2, "0")}A${String(100000 + n)}`.slice(0, 17).replace(/[IOQ]/g, "7");
type C = { n: number; year: number; make: string; model: string; trim: string; cond: "new" | "used"; price: number; odo: number; body: string; dealer: number };
const CARS: C[] = [
  { n: 1, year: 2027, make: "Toyota", model: "RAV4", trim: "", cond: "new", price: 33000, odo: 5, body: "SUV", dealer: 1 },
  { n: 2, year: 2027, make: "Toyota", model: "RAV4", trim: "", cond: "new", price: 35000, odo: 5, body: "SUV", dealer: 1 },
  { n: 3, year: 2027, make: "Toyota", model: "RAV4", trim: "", cond: "new", price: 36000, odo: 5, body: "SUV", dealer: 2 },
  { n: 4, year: 2027, make: "Honda", model: "Civic", trim: "Sport", cond: "new", price: 28000, odo: 5, body: "Sedan", dealer: 1 },
  { n: 5, year: 2027, make: "Honda", model: "Civic", trim: "", cond: "new", price: 27000, odo: 5, body: "Sedan", dealer: 1 },
  { n: 6, year: 2027, make: "Honda", model: "Civic", trim: "LX", cond: "new", price: 26000, odo: 5, body: "Sedan", dealer: 2 },
];
function line(c: C): string {
  const d = DEALERS[c.dealer]; const vin = vinFor(c.n); const id = `e2e${String(c.n).padStart(29, "0")}`;
  const v: Record<string, string> = { id, title: `${c.year} ${c.make} ${c.model}`, condition: c.cond, description: "d", price: c.price.toFixed(2), image_link: `https://img.example.com/${c.n}.jpg`,
    link: buildTrackingUrl({ id, vin, year: c.year, make: c.make, model: c.model }), availability: "InStock", identifier_exists: "no", dealer_id: String(c.dealer), dealer_name: d[0], dealer_street: "1 Test St",
    dealer_city: d[1], dealer_state: d[2], dealer_zip: d[3], dealer_radius: "200 miles", vehicle_vin: vin, vehicle_stock_number: "S", vehicle_year: `${c.year}.00`, vehicle_make: c.make, vehicle_model: c.model,
    vehicle_series: c.trim, vehicle_odometer: `${c.odo}.00`, vehicle_body: c.body, vehicle_door_number: "4.00", vehicle_exterior_color: "Blue", vehicle_interior_color: "Black" };
  return FEED_COLUMNS.map((k) => v[k]).join("\t");
}
async function* lines(): AsyncIterable<string> { yield FEED_COLUMNS.join("\t"); for (const c of CARS) yield line(c); }

let pool: Pool; let autoDev = 0;
const hdr = { "content-type": "application/json", accept: "application/json, text/event-stream" };
async function rpc(body: unknown) {
  const { POST } = await import("../app/[transport]/route");
  const r = await POST(new Request("http://localhost/mcp", { method: "POST", headers: hdr, body: JSON.stringify(body) }));
  const t = await r.text(); const m = t.match(/data: (.*)/); return JSON.parse(m ? m[1] : t);
}
const call = (id: number, args: Record<string, unknown>) => rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "find_matching_vehicle", arguments: args } });

before(async () => {
  if (!DB) return;
  globalThis.fetch = (async (u: string | URL) => {
    const s = String(u);
    if (s.includes("api.auto.dev")) { autoDev++; throw new Error("AUTO.DEV MUST NOT BE CALLED"); }
    return new Response("{}", { status: 404 }); // NHTSA etc. unavailable: must not break anything
  }) as typeof fetch;
  pool = new Pool({ connectionString: DB, max: 2 });
  await pool.query("DROP TABLE IF EXISTS listing, dealer, listing_stage, catalog_meta CASCADE");
  await loadFeed(pool, lines());
  setCatalogDbPoolForTests(pool);
  await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
});
after(async () => { if (!DB) return; setCatalogDbPoolForTests(null); await pool.end(); });

const opts = { skip: DB ? false : "TEST_DATABASE_URL not set" };

const textOf = (out: any): string => JSON.stringify(out.result.content ?? []) + JSON.stringify(out.result.structuredContent ?? {});
const cardsOf = (out: any): any[] => out.result.structuredContent?.results ?? [];

test("#86: RAV4 Limited, every RAV4 has no trim: the reply says so with counts, shows no card as a match, and still offers the closest cars", opts, async () => {
  const out = await call(2, { make: "Toyota", model: "RAV4", trimRequired: "Limited", condition: "new", state: "CA" });
  assert.equal(out.error, undefined); assert.notEqual(out.result.isError, true);
  assert.equal(cardsOf(out).length, 0, "a car with no trim is never shown as a Limited");
  const t = textOf(out);
  assert.ok(/All 3 new Toyota RAV4 cars we list have no trim recorded/.test(t), "counts are in the reply: " + t.slice(0, 600));
  assert.ok(/Closest new Toyota RAV4 options/.test(t), "the closest cars are still offered, as text: " + t.slice(0, 600));
  assert.ok(/cannot confirm \\?"Limited\\?"/.test(t));
  assert.equal(autoDev, 0);
});

test("#86: a model that has trims: a missing trim is still not shown as a match, and the note counts only the cars without a trim", opts, async () => {
  const out = await call(3, { make: "Honda", model: "Civic", trimRequired: "Touring", condition: "new", state: "CA" });
  assert.equal(cardsOf(out).length, 0);
  const t = textOf(out);
  assert.ok(/1 of the 3 new Honda Civic cars we list have no trim recorded/.test(t), t.slice(0, 600));
});

test("#86: no note when the asked trim exists (a normal match is untouched)", opts, async () => {
  const out = await call(4, { make: "Honda", model: "Civic", trimRequired: "Sport", condition: "new", state: "CA" });
  assert.ok(cardsOf(out).length >= 1, "the Sport Civic is a match");
  assert.ok(!/cars we list have no trim recorded/.test(textOf(out)));
});

test("#86: no trim requested: no note at all", opts, async () => {
  const out = await call(5, { make: "Toyota", model: "RAV4", condition: "new", state: "CA" });
  assert.ok(cardsOf(out).length >= 1);
  assert.ok(!/cars we list have no trim recorded/.test(textOf(out)));
});
