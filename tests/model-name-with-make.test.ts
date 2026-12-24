/** #85 (24 Dec 2026): a model written with its make ("Mazda3", "Mazda 3") must find the feed's model ("3"). Pure; no database. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { modelSatisfiesRequested } from "../lib/model-match";
import { modelsFor } from "../lib/catalog-db-source";
import { verifyAgainstConstraints } from "../lib/post-verify";
import type { ListingsQuery, VehicleListing } from "../lib/listing-types";

test("modelsFor: keeps the typed model and adds it without the make", () => {
  assert.deepEqual(modelsFor({ make: "Mazda", model: "Mazda3" } as ListingsQuery), ["Mazda3", "3"]);
  assert.deepEqual(modelsFor({ make: "Mazda", model: "Mazda 3" } as ListingsQuery), ["Mazda 3", "3"]);
  assert.deepEqual(modelsFor({ make: "Mercedes-Benz", model: "Mercedes-Benz GLC" } as ListingsQuery), ["Mercedes-Benz GLC", "GLC"]);
  assert.deepEqual(modelsFor({ make: "Ram", model: "Ram 1500, Ram 2500" } as ListingsQuery), ["Ram 1500", "Ram 2500", "1500", "2500"]);
});

test("modelsFor: unchanged when nothing needs adding", () => {
  assert.equal(modelsFor({ model: undefined } as ListingsQuery), null);
  assert.deepEqual(modelsFor({ make: "Mazda", model: "CX-5" } as ListingsQuery), ["CX-5"]);
  assert.deepEqual(modelsFor({ model: "Mazda3" } as ListingsQuery), ["Mazda3"], "no make given: nothing to remove");
  assert.deepEqual(modelsFor({ make: "Mazda", model: "Mazda" } as ListingsQuery), ["Mazda"]);
  assert.deepEqual(modelsFor({ make: "Mazda", model: "Mazdaspeed3" } as ListingsQuery), ["Mazdaspeed3"], "a letter after the make is part of the name");
  assert.deepEqual(modelsFor({ make: "Honda", model: "CR-V, Civic" } as ListingsQuery), ["CR-V", "Civic"]);
});

test("model-match: the listing's own make in front of the request is accepted", () => {
  assert.equal(modelSatisfiesRequested("Mazda3", "3", "Mazda"), true);
  assert.equal(modelSatisfiesRequested("Mazda 3", "3", "Mazda"), true);
  assert.equal(modelSatisfiesRequested("mazda-3", "3", "MAZDA"), true);
  assert.equal(modelSatisfiesRequested("Mercedes-Benz GLC", "GLC", "Mercedes-Benz"), true);
  assert.equal(modelSatisfiesRequested("Chevrolet Silverado 1500", "Silverado 1500 Crew Cab", "Chevrolet"), true);
  assert.equal(modelSatisfiesRequested("Mazda3, Honda Civic", "Civic", "Honda"), true, "OR list: any option may satisfy");
});

test("model-match: no new false matches", () => {
  assert.equal(modelSatisfiesRequested("Mazda3", "CX-3", "Mazda"), false, "3 must not match CX-3");
  assert.equal(modelSatisfiesRequested("Mazda3", "3", "BMW"), false, "another make's 3 is not a Mazda3");
  assert.equal(modelSatisfiesRequested("Mazda3", "3"), false, "without the listing's make nothing is removed");
  assert.equal(modelSatisfiesRequested("Mazda3", "6", "Mazda"), false);
  assert.equal(modelSatisfiesRequested("Mazda", "3", "Mazda"), false, "make alone is not a model");
  assert.equal(modelSatisfiesRequested("Toyota RAV4 Hybrid", "RAV4", "Toyota"), false, "less specific actual still never satisfies a more specific request");
  assert.equal(modelSatisfiesRequested("Jeep Grand Cherokee", "Cherokee", "Jeep"), false);
  assert.equal(modelSatisfiesRequested("Mazda3", "3", null), false);
});

test("model-match: behaviour without a make is exactly as before", () => {
  assert.equal(modelSatisfiesRequested("RAV4", "RAV4 Hybrid"), true);
  assert.equal(modelSatisfiesRequested("RAV4 Hybrid", "RAV4"), false);
  assert.equal(modelSatisfiesRequested("CR-V", "CRV"), false);
  assert.equal(modelSatisfiesRequested("Silverado 1500", "Silverado 1500 Crew Cab"), true);
  assert.equal(modelSatisfiesRequested("RAV4", null), false);
  assert.equal(modelSatisfiesRequested("RAV4", ""), false);
});

test("post-verify: a Mazda3 request no longer reports a model violation for a Mazda listed as 3", () => {
  const listing = { vin: "X", vehicle: { make: "Mazda", model: "3", year: 2027 }, retailListing: { price: 25000 } } as unknown as VehicleListing;
  assert.deepEqual(verifyAgainstConstraints(listing, { make: "Mazda", model: "Mazda3" } as ListingsQuery), []);
  const cx = { vin: "Y", vehicle: { make: "Mazda", model: "CX-3", year: 2027 }, retailListing: { price: 25000 } } as unknown as VehicleListing;
  assert.deepEqual(verifyAgainstConstraints(cx, { make: "Mazda", model: "Mazda3" } as ListingsQuery), ["model"]);
});
