// End-to-end tests for js/scout.js against faked services, the same synthetic county as
// compound-designer's tests/test_scout_parcel.py: a street of addressed parcels and a vacant 3 ac lot, a
// creek across the lot, a road along its north edge, a flood zone over its southern half, and a zoning
// service whose first layer is empty. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Local } from "../js/geo.js";
import { parseListing } from "../js/listing.js";
import { Scout, ScoutError, makeCache } from "../js/scout.js";

const LAT0 = 39.5, LON0 = -105.5;
const LOC = new Local(LON0, LAT0);
const PARCELS = "https://gis.example.com/arcgis/rest/services/Example_Parcels/FeatureServer";
const PARTIAL = "https://gis.example.com/arcgis/rest/services/Example_Parcels_Partial/FeatureServer";
const ZONING = "https://gis.example.com/arcgis/rest/services/Example_Zoning/FeatureServer";
const VACANT = "https://www.zillow.com/homedetails/000-Quiet-Hawk-Trl-%23--Anytown-CO-80000/1_zpid/?utm_source=txt";

const side = ac => Math.sqrt(ac * 4046.8564);
function square(cx, cy, w, h) {
  const [x0, y0, x1, y1] = [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
  return [[x0, y0], [x0, y1], [x1, y1], [x1, y0], [x0, y0]].map(([x, y]) => LOC.lonlat(x, y));
}

// the street runs east-west at y = 0; the vacant target lot (3.0 ac) sits south of it
const LOTS = [
  { APN: "123-45-011", SITUS_ADDR: "11 QUIET HAWK TRL", ring: square(-300, 40, 60, 60) },
  { APN: "123-45-012", SITUS_ADDR: "12 QUIET HAWK TRL", ring: square(-200, 40, 70, 70) },
  { APN: "123-45-067", SITUS_ADDR: " ", ring: square(0, -side(3) / 2, side(3), side(3)) },
  { APN: "123-45-090", SITUS_ADDR: null, ring: square(900, -900, side(3.6), side(3.6)) },
  { APN: "123-99-001", SITUS_ADDR: "5 QUIET HAWK RD", ring: square(5000, 5000, 50, 50) },
];
const feature = l => ({ attributes: { APN: l.APN, SITUS_ADDR: l.SITUS_ADDR }, geometry: { rings: [l.ring] } });

function services() {
  const calls = [];
  const reply = (base, q) => {
    if (base.includes("geo.fcc.gov")) return { results: [{ county_name: "Example County", state_fips: "08", county_fips: "08999" }] };
    if (base.includes("sharing/rest/search")) {
      if (q.q.includes("zoning")) return { results: [{ title: "Zoning - Example County", owner: "examplegis", url: ZONING }] };
      return { results: [{ title: "Example County Parcels", owner: "examplegis", url: PARCELS }] };
    }
    for (const svc of [PARCELS, PARTIAL]) {
      if (base === svc) return { layers: [{ id: 0, geometryType: "esriGeometryPolygon" }] };
      if (base === svc + "/0") {
        return { geometryType: "esriGeometryPolygon", fields: [{ name: "OBJECTID", type: "esriFieldTypeOID" },
          { name: "APN", type: "esriFieldTypeString" }, { name: "SITUS_ADDR", type: "esriFieldTypeString" },
          { name: "OWNER_NAME", type: "esriFieldTypeString" }] };
      }
      if (base === svc + "/0/query") return parcels(q, svc === PARTIAL ? LOTS.filter(l => l.APN !== "123-45-012") : LOTS);
    }
    if (base === ZONING) return { layers: [{ id: 0, geometryType: "esriGeometryPolygon" }, { id: 1, geometryType: "esriGeometryPolygon" }] };
    if (base === ZONING + "/0" || base === ZONING + "/1") return { geometryType: "esriGeometryPolygon", fields: [{ name: "ZONING", type: "esriFieldTypeString" }] };
    if (base === ZONING + "/0/query") return { features: [] };
    if (base === ZONING + "/1/query") return { features: [{ attributes: { ZONING: "R-2A" } }] };
    if (base.endsWith("getSamples")) {
      const pts = JSON.parse(q.geometry).points;
      return { samples: pts.map((p, i) => ({ locationId: i, value: String(2000 + 0.1 * LOC.xy(...p)[1]) })) };
    }
    if (base.endsWith("ImageServer/identify")) {
      if (q.returnCatalogItems === "false") return { value: "2001.5" };
      return { catalogItems: { features: [{ attributes: { Name: "EX_Lidar_2020", LowPS: 1 } }, { attributes: { Name: "overview", LowPS: 75 } }] } };
    }
    if (base.includes("USA_Flood_Hazard")) {
      return { features: [{ attributes: { FLD_ZONE: "AE", ZONE_SUBTY: null, SFHA_TF: "T" },
        geometry: { rings: [square(0, -side(3) * 0.75, 400, side(3) / 2)] } }] };
    }
    if (base.includes("nhd/MapServer")) {
      const creek = [-400, 0, 400].map(x => LOC.lonlat(x, -side(3) / 2));
      return { features: [{ attributes: { gnis_name: "Example Creek", fcode: 46006 }, geometry: { paths: [creek] } }] };
    }
    if (base.includes("TIGERweb")) {
      if (!base.includes("/8/")) return { features: [] };
      return { features: [{ attributes: { NAME: "Quiet Hawk Trl", MTFCC: "S1400" }, geometry: { paths: [[-500, 500].map(x => LOC.lonlat(x, 3))] } }] };
    }
    throw new Error("unexpected request " + base);
  };
  const parcels = (q, lots) => {
    const where = q.where || "";
    if (q.resultRecordCount === "1" && where === "1=1") return { features: [{ attributes: { APN: "123-45-011", SITUS_ADDR: "11 QUIET HAWK TRL" } }] };
    if (where.includes("LIKE '%QUIET HAWK%'")) return { features: lots.filter(l => (l.SITUS_ADDR || "").includes("QUIET HAWK")).map(feature) };
    if (where.startsWith("APN = ")) return { features: lots.filter(l => l.APN === where.split("'")[1]).map(feature) };
    if (q.geometry) return { features: lots.map(feature) };
    return { features: [] };
  };
  const fetchFn = async (url, opts = {}) => {
    const [base, qs] = url.split("?");
    const q = Object.fromEntries(new URLSearchParams(opts.body || qs || ""));
    calls.push([base, q]);
    const body = reply(base, q);
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetchFn, calls };
}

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
