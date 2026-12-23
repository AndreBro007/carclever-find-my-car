import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { searchCatalogDbListings, lookupCatalogDbVin, setCatalogDbPoolForTests } from "../lib/catalog-db-source";
import { resetDbFailureLogForTests } from "../lib/db-failure";

function fakePool(failures: Error[]) {
  const state = { calls: 0 };
  const pool = { totalCount: 1, idleCount: 0, waitingCount: 0, query: async () => { state.calls++; const e = failures.shift(); if (e) throw e; return { rows: [] }; } };
  setCatalogDbPoolForTests(pool as any);
  return state;
}
const timeout = () => new Error("Query read timeout");
beforeEach(() => resetDbFailureLogForTests());

test("one timeout is retried and the buyer gets an answer", async () => {
  const s = fakePool([timeout()]);
  assert.deepEqual(await lookupCatalogDbVin("1GNEVJKS9VJ202176"), { status: "absent" });
  assert.equal(s.calls, 2);
});
test("a second timeout gives the same service error as before, with no third try", async () => {
  const s = fakePool([timeout(), timeout()]);
  assert.deepEqual(await lookupCatalogDbVin("1GNEVJKS9VJ202176"), { status: "error" });
  assert.equal(s.calls, 2);
});
test("an SQL error is not retried", async () => {
  const s = fakePool([Object.assign(new Error("syntax error"), { code: "42601" })]);
  assert.deepEqual(await lookupCatalogDbVin("1GNEVJKS9VJ202176"), { status: "error" });
  assert.equal(s.calls, 1);
});
test("a search survives one timeout", async () => {
  fakePool([timeout()]);
  const r = await searchCatalogDbListings({ zip: "90210" } as any);
  assert.equal(r.error, undefined);
});
