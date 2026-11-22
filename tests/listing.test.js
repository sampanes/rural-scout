// Tests for js/listing.js beyond the shared cases: geocoder fallbacks, pasted batch lines, and the
// compound-designer commands. All addresses and IDs are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as L from "../js/listing.js";

test("geocoder queries fall back from the full line to no ZIP, the city, and the ZIP", () => {
  const qs = L.geocodeQueries(L.parseListing("https://www.zillow.com/homedetails/000-Quiet-Hawk-Trl-%23--Anytown-CO-80000/1_zpid/"));
  assert.deepEqual(qs, [
    { q: "Quiet Hawk Trl, Anytown, CO 80000", precision: "street" },
    { q: "Quiet Hawk Trl, Anytown, CO", precision: "street" },
    { q: "Anytown, CO", precision: "city" },
    { q: "80000 CO", precision: "zip" },
  ]);
  assert.equal(L.geocodeQueries(L.parseListing("12 Quiet Hawk Trl, Anytown, CO 80000"))[0].precision, "address");
});

test("pasted batch lines: link and acres, spreadsheet columns, pipes, comments", () => {
  const url = "https://www.zillow.com/homedetails/000-Quiet-Hawk-Trl-%23--Anytown-CO-80000/1_zpid/";
  assert.deepEqual(L.parseBatchLine(`${url} 4.5`), { listing: url, acres: 4.5, apn: null });
  assert.deepEqual(L.parseBatchLine(`${url}  3 acres`), { listing: url, acres: 3, apn: null });
  assert.deepEqual(L.parseBatchLine(`${url}\t2.25 ac\t123-45-067`), { listing: url, acres: 2.25, apn: "123-45-067" });
  assert.deepEqual(L.parseBatchLine("12 Quiet Hawk Trl, Anytown, CO 80000 | 5 | "), { listing: "12 Quiet Hawk Trl, Anytown, CO 80000", acres: 5, apn: null });
  // a typed address ends with its ZIP, which is not an acreage
  assert.deepEqual(L.parseBatchLine("12 Quiet Hawk Trl, Anytown, CO 80000"), { listing: "12 Quiet Hawk Trl, Anytown, CO 80000", acres: null, apn: null });
  assert.equal(L.parseBatchLine("   "), null);
  assert.equal(L.parseBatchLine("# a note"), null);
});

test("scout command for compound-designer", () => {
  const url = "https://www.zillow.com/homedetails/000-Quiet-Hawk-Trl-%23--Anytown-CO-80000/1_zpid/?utm_source=txt";
  assert.equal(L.scoutCommand(url),
    'python templates\\scout_parcel.py listing "https://www.zillow.com/homedetails/000-Quiet-Hawk-Trl-%23--Anytown-CO-80000/1_zpid/" --acres <listing acres>');
  assert.ok(L.scoutCommand(url, 3).endsWith(" --acres 3"));
  assert.ok(!L.scoutCommand("12 Quiet Hawk Trl, Anytown, CO").includes("--acres"));
});

test("init command names the folder after the street", () => {
  const rep = { layer: "https://gis.example.com/arcgis/rest/services/Parcels/FeatureServer/0", id_field: "APN", parcel_id: "123-45-067" };
  assert.equal(L.initCommand(rep, L.parseListing("0 County Road 5, Anytown, CO")),
    'python templates\\scout_parcel.py init parcels\\county_road_5 --layer "https://gis.example.com/arcgis/rest/services/Parcels/FeatureServer/0" --id-field APN --id "123-45-067"');
  assert.ok(L.initCommand(rep, null).includes("parcels\\parcel "));
});
