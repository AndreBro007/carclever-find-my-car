// #85 (24 Dec 2026), end to end: a model written with its make ("Mazda3", "Mazda 3") finds the feed's model "3", through the real route, against a
// real PostgreSQL loaded with synthetic cars. Never matches a CX-3. Skipped when TEST_DATABASE_URL is not set. NO real partner data. Use a disposable database only: it drops tables.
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
  { n: 1, year: 2026, make: "Mazda", model: "3", trim: "Select", cond: "new", price: 25000, odo: 5, body: "Sedan", dealer: 1 },
  { n: 2, year: 2025, make: "Mazda", model: "3", trim: "Preferred", cond: "used", price: 22000, odo: 12000, body: "Hatchback", dealer: 1 },
  { n: 3, year: 2025, make: "Mazda", model: "CX-3", trim: "Sport", cond: "used", price: 21000, odo: 20000, body: "SUV", dealer: 2 },
  { n: 4, year: 2025, make: "Mazda", model: "CX-5", trim: "Select", cond: "used", price: 27000, odo: 9000, body: "SUV", dealer: 2 },
  { n: 5, year: 2025, make: "BMW", model: "3", trim: "Base", cond: "used", price: 30000, odo: 9000, body: "Sedan", dealer: 3 },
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

const modelsOf = (out: any): string[] => (out.result.structuredContent?.results ?? []).map((c: any) => `${c.identity.make} ${c.identity.model}`);

for (const typed of ["Mazda3", "Mazda 3", "3"]) {
  test(`#85: make Mazda + model "${typed}" returns the Mazda 3 cars and no other model`, opts, async () => {
    const out = await call(2, { make: "Mazda", model: typed, state: "CA" });
    assert.equal(out.error, undefined); assert.notEqual(out.result.isError, true);
    const got = modelsOf(out);
    assert.ok(got.length >= 1, `expected Mazda 3 cars for "${typed}", got ${JSON.stringify(got)}`);
    assert.ok(got.every((m) => m === "Mazda 3"), `only Mazda 3, got ${JSON.stringify(got)}`);
    assert.equal(autoDev, 0);
  });
}

test("#85: a Mazda3 request never returns the BMW 3", opts, async () => {
  const out = await call(3, { make: "Mazda", model: "Mazda3" });
  assert.ok(!modelsOf(out).some((m) => m.startsWith("BMW")), JSON.stringify(modelsOf(out)));
});
