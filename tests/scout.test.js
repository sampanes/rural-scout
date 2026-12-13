// End-to-end tests for js/scout.js against faked services, the same synthetic county as
// compound-designer's tests/test_scout_parcel.py: a street of addressed parcels and a vacant 3 ac lot, a
// creek across the lot, a road along its north edge, a flood zone over its southern half, and a zoning
// service whose first layer is empty. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseListing } from "../js/listing.js";
import { Scout, ScoutError, makeCache } from "../js/scout.js";
import { LAT0, LON0, PARCELS, PARTIAL, VACANT, services } from "./fake_services.js";

const near = [LAT0, LON0];

test("vacant listing found by street and acreage, with a full report", async () => {
  const svc = services();
  const scout = new Scout({ fetchFn: svc.fetchFn });
  const loc = await scout.locate(parseListing(VACANT), { point: near, acres: 3 });
  assert.equal(loc.status, "found");
  assert.equal(loc.candidates[0].id, "123-45-067");
  assert.ok(!loc.candidates.some(c => c.id === "123-45-090")); // 3.6 ac is outside 5%
  const rep = await scout.report(loc.layer, loc.candidates[0].id);
  assert.deepEqual(rep.county, ["Example County", "08", "08999"]);
  assert.ok(Math.abs(rep.shape.acres - 3) < 0.03);
  assert.ok(Math.abs(rep.terrain.grade_median_pct - 10) < 0.3);
  assert.equal(rep.terrain.faces, "S");
  assert.deepEqual(rep.lidar, ["EX_Lidar_2020"]);
  assert.ok(Math.abs(rep.flood.pct_sfha - 50) <= 8);
  assert.equal(rep.streams.nearest_name, "Example Creek");
  assert.equal(rep.streams.nearest_m, 0);
  assert.equal(rep.roads.nearest_name, "Quiet Hawk Trl");
  assert.ok(rep.roads.nearest_m <= 5);
  assert.deepEqual(rep.zoning.values, ["R-2A"]); // the empty first zoning layer is skipped
  assert.ok(rep.flags.includes("Example Creek perennial stream crosses the parcel"));
  assert.equal(rep.geometry.flood.length, 1);
  // parcel queries never ask for owner fields
  for (const [base, q] of svc.calls) {
    if (base.endsWith("/0/query") && q.outFields) assert.ok(!q.outFields.toUpperCase().includes("OWNER"));
  }
});

test("without acres a vacant listing lists the street's parcels", async () => {
  const loc = await new Scout({ fetchFn: services().fetchFn }).locate(parseListing(VACANT), { point: near });
  assert.equal(loc.status, "ambiguous");
  assert.ok(loc.candidates.some(c => c.id === "123-45-011"));
});

test("exact address and APN", async () => {
  const scout = new Scout({ fetchFn: services().fetchFn });
  const a = await scout.locate(parseListing("12 Quiet Hawk Trl, Anytown, CO 80000"), { point: near });
  assert.deepEqual([a.status, a.matched_by, a.candidates[0].id], ["found", "address", "123-45-012"]);
  const b = await scout.locate(parseListing(VACANT), { point: near, apn: "123-45-067" });
  assert.deepEqual([b.status, b.matched_by, b.candidates[0].id], ["found", "apn", "123-45-067"]);
});

test("a street number missing from the top layer falls back to one that has it", async () => {
  const cache = makeCache(null);
  cache.put("layer|parcels|08999", { url: PARTIAL + "/0", id_field: "APN", addr_field: "SITUS_ADDR", score: 9,
    alternates: [{ url: PARCELS + "/0", id_field: "APN", addr_field: "SITUS_ADDR", score: 8 }] });
  const loc = await new Scout({ fetchFn: services().fetchFn, cache }).locate(
    parseListing("12 Quiet Hawk Trl, Anytown, CO 80000"), { point: near });
  assert.equal(loc.layer.url, PARCELS + "/0");
  assert.deepEqual([loc.status, loc.matched_by], ["found", "address"]);
});

test("discovered layers are cached and searched once for parallel listings", async () => {
  const svc = services();
  const cache = makeCache(null);
  const scout = new Scout({ fetchFn: svc.fetchFn, cache });
  await Promise.all([1, 2, 3].map(() => scout.locate(parseListing(VACANT), { point: near, acres: 3 })));
  assert.equal(svc.calls.filter(([b]) => b.includes("sharing/rest/search")).length, 1);
  assert.equal(cache.get("layer|parcels|08999").url, PARCELS + "/0");
});

test("service errors: ArcGIS error replies throw, failed sections are unverified", async () => {
  const scout = new Scout({ fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ error: { message: "Invalid query" } }) }) });
  await assert.rejects(scout.httpJson("https://gis.example.com/x", {}), ScoutError);
  let n = 0;
  const flaky = services();
  const s2 = new Scout({ fetchFn: async (url, opts) => {
    if (url.includes("nhd/MapServer") || url.includes("TIGERweb")) { n++; return { ok: false, status: 400, json: async () => ({}) }; }
    return flaky.fetchFn(url, opts);
  } });
  const rep = await s2.report({ url: PARCELS + "/0", id_field: "APN", addr_field: "SITUS_ADDR" }, "123-45-067");
  assert.equal(rep.streams.status, "unverified");
  assert.equal(rep.roads.status, "unverified");
  assert.equal(rep.flood.status, "ok");
  assert.ok(n >= 2);
});

test("elevation at a point", async () => {
  assert.equal(await new Scout({ fetchFn: services().fetchFn }).elevationAt(LAT0, LON0), 2001.5);
});

test("the county comes from TIGERweb when the FCC lookup does not answer", async () => {
  const svc = services();
  const fetchFn = async (url, init) => {
    if (String(url).includes("geo.fcc.gov")) throw new TypeError("Failed to fetch");
    return svc.fetchFn(url, init);
  };
  const scout = new Scout({ fetchFn });
  assert.deepEqual(await scout.countyAt(LAT0, LON0), ["Example County", "08", "08999"]);
});
