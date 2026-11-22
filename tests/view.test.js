// Tests for js/view.js and js/results.js: escaping, the result card, the batch table order, CSV rows, and
// the favorites row. No DOM needed: the views return strings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseListing } from "../js/listing.js";
import { batchTable, html, resultCard } from "../js/view.js";
import { CSV_COLS, favoriteRow, summaryRow, toCsv, triageScore } from "../js/results.js";

const rep = (flags, extra = {}) => Object.assign({
  parcel_id: "123-45-067", layer: "https://gis.example.com/arcgis/rest/services/Parcels/FeatureServer/0", id_field: "APN",
  address: "", county: ["Example County", "08", "08999"],
  shape: { acres: 3, area_m2: 12141, parts: 1, center_lat: 39.5, center_lon: -105.5, extent_ew_m: 110, extent_ns_m: 110 },
  terrain: { elev_min_m: 2000, elev_max_m: 2011, elev_mean_m: 2005.5, relief_m: 11, grade_median_pct: 10, grade_p90_pct: 12,
    pct_area_grade_under_15: 100, pct_area_grade_under_25: 100, fit_grade_pct: 10, faces: "S" },
  lidar: ["EX_Lidar_2020"], flood: { status: "ok", zones_pct: {}, pct_sfha: 0, pct_floodway: 0, note: "" },
  streams: { status: "ok", nearest_m: null }, roads: { status: "ok", nearest_m: 3, nearest_name: "Quiet Hawk Trl" },
  zoning: { status: "ok", values: ["R-2A"] }, flags, geometry: { parcel: [], flood: [] } }, extra);

const listing = "https://www.zillow.com/homedetails/000-Quiet-Hawk-Trl-%23--Anytown-CO-80000/1_zpid/";
const result = (r = {}) => Object.assign({ listing, acres: 3, parsed: parseListing(listing),
  geo: { lat: 39.5, lon: -105.5, address: "Quiet Hawk Trl, Anytown, CO 80000, USA", city: "Anytown", state: "Colorado",
    precision: "street", comment: "Vacant land (no street number): the pin is on the street, not the lot." },
  loc: { status: "found", county: ["Example County"], layer: { url: "u", id_field: "APN" }, candidates: [{ id: "123-45-067", acres: 3 }] } }, r);

test("html escapes values and keeps raw fragments", () => {
  const s = html`<p title="${'"><script>'}">${"<b>&"}</p>${html`<i>${"x"}</i>`}`.toString();
  assert.equal(s, '<p title="&quot;&gt;&lt;script&gt;">&lt;b&gt;&amp;</p><i>x</i>');
});

test("result card: flags, facts, notes, and nothing unescaped from a listing", () => {
  const card = resultCard(result({ rep: rep(["12% in a regulatory floodway", "no 1 m lidar"], { address: "<img src=x onerror=alert(1)>" }) }), null).toString();
  assert.ok(card.includes("Parcel found"));
  assert.ok(card.includes('class="flag bad">12% in a regulatory floodway'));
  assert.ok(card.includes('class="flag warn">no 1 m lidar'));
  assert.ok(card.includes("R-2A") && card.includes("APN 123-45-067"));
  assert.ok(card.includes("the pin is on the street"));
  assert.ok(card.includes("scout_parcel.py init parcels\\quiet_hawk"));
  assert.ok(!card.includes("<img"));
  const clean = resultCard(result({ rep: rep([]) }), null).toString();
  assert.ok(clean.includes("No red flags"));
});

test("state badges come from the Sheet notes", () => {
  const notes = { axolotl: { Colorado: { ok: false, note: "permit needed" } }, gun: { Colorado: { rank: 30, comment: "" } } };
  const card = resultCard(result({ rep: rep([]) }), notes).toString();
  assert.ok(card.includes("Axolotls: permit needed"));
  assert.ok(card.includes("2A rank #30 of 50"));
});

test("ambiguous results list candidates to pick from", () => {
  const r = result({ loc: { status: "ambiguous", county: ["Example County"], layer: { url: "u", id_field: "APN" }, matched_by: "street",
    candidates: [{ id: "A-1", acres: 2.9, address: "", dist_m: 40, rings: [] }, { id: "A-2", acres: 3.1, address: "", dist_m: 90, rings: [] }] } });
  const card = resultCard(r, null).toString();
  assert.ok(card.includes("Pick the parcel"));
  assert.ok(card.includes('data-pick="1"'));
  assert.ok(card.includes("scout_parcel.py listing"));
});

test("batch triage order: clean parcels first, failures last", () => {
  const rows = [
    { label: "a", result: result({ rep: rep(["12% in a regulatory floodway"]) }) },
    { label: "b", result: { listing: "b", error: "Could not place" } },
    { label: "c", result: result({ rep: rep([]) }) },
    { label: "d", result: result({ rep: null, loc: { status: "ambiguous", layer: { url: "u", id_field: "APN" }, candidates: [] } }) },
    { label: "e", result: null, step: "working" },
  ];
  assert.deepEqual(rows.filter(r => r.result).map(r => triageScore(r.result)), [5, 1000, 0, 500]);
  const table = batchTable(rows, "triage").toString();
  const order = [...table.matchAll(/data-row="(\d)"/g)].map(m => m[1]);
  assert.deepEqual(order, ["2", "0", "3", "1"]);
  assert.ok(table.includes("working"));
});

test("CSV rows use scout_parcel.py's columns plus the drive time", () => {
  const row = summaryRow("row1", listing, result({ rep: rep(["no 1 m lidar"]), town: { minutes: 25, status: "Close to civilization" } }));
  assert.equal(row.status, "found");
  assert.equal(row.parcel_id, "123-45-067");
  assert.equal(row.flags, "no 1 m lidar");
  assert.equal(row.drive_min, 25);
  const csv = toCsv([row, summaryRow("row2", 'say "hi", ok', { error: "boom" })]);
  assert.ok(csv.startsWith(CSV_COLS.join(",") + "\r\n"));
  assert.ok(csv.includes('"say ""hi"", ok"'));
});

test("favorites row for the Sheet", () => {
  const f = favoriteRow(result({ rep: rep(["no 1 m lidar"]) }));
  assert.equal(f.link, listing);
  assert.equal(f.zacreage, 3);
  assert.equal(f.state, "Colorado");
  assert.equal(f.elevation, Math.round(2005.5 * 3.28084));
  assert.ok(f.comment.startsWith("APN 123-45-067 | 3 ac | grade 10%, faces S | zoning R-2A | no 1 m lidar"));
});

test("a parcel far from the geocoded pin gets a warning", () => {
  const far = rep([], { shape: { acres: 3, area_m2: 12141, parts: 1, center_lat: 39.6, center_lon: -105.5, extent_ew_m: 110, extent_ns_m: 110 } });
  assert.ok(resultCard(result({ rep: far }), null).toString().includes("11.1 km or more from where the listing"));
  assert.ok(!resultCard(result({ rep: rep([]) }), null).toString().includes("km or more"));
});
