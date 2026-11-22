// Tests for js/geo.js geometry and terrain statistics on synthetic shapes. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as G from "../js/geo.js";

const loc = new G.Local(-105.5, 39.5);

// A clockwise (Esri outer) lon/lat ring for a w x h m rectangle centered at (cx, cy) m.
function rect(cx, cy, w, h) {
  const [x0, y0, x1, y1] = [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
  return [[x0, y0], [x0, y1], [x1, y1], [x1, y0], [x0, y0]].map(([x, y]) => loc.lonlat(x, y));
}

test("parcel shape: acres, holes, extents", () => {
  const side = Math.sqrt(4046.8564 * 2);
  const { info } = G.parcelShape([rect(0, 0, side, side)]);
  assert.ok(Math.abs(info.acres - 2) < 0.01);
  assert.equal(info.parts, 1);
  assert.ok(Math.abs(info.extent_ew_m - side) <= 1);
  const hole = rect(0, 0, 20, 20).reverse(); // counterclockwise
  const withHole = G.parcelShape([rect(0, 0, side, side), hole]).info;
  assert.ok(Math.abs(withHole.area_m2 - (side * side - 400)) < 5);
});

test("terrain on a tilted plane: 10% grade facing south", () => {
  const ring = loc.ring(rect(0, 0, 120, 80));
  const grid = G.sampleGrid(loc, ring);
  const z = grid.pts.map(([lon, lat]) => 1000 + 0.1 * loc.xy(lon, lat)[1]); // rises to the north
  const t = G.terrainStats(z, grid, ring);
  assert.ok(Math.abs(t.grade_median_pct - 10) < 0.3);
  assert.ok(Math.abs(t.fit_grade_pct - 10) < 0.3);
  assert.equal(t.faces, "S");
  assert.equal(t.pct_area_grade_under_15, 100);
  assert.ok(Math.abs(t.relief_m - 8) < 2);
  assert.equal(G.terrainStats(z.map(() => null), grid, ring), null);
});

test("flat ground reads as flat", () => {
  const ring = loc.ring(rect(0, 0, 50, 50));
  const grid = G.sampleGrid(loc, ring);
  assert.equal(G.terrainStats(grid.pts.map(() => 500), grid, ring).faces, "flat");
});

test("share of the parcel inside a flood polygon", () => {
  const ring = loc.ring(rect(0, 0, 100, 100));
  const grid = G.sampleGrid(loc, ring);
  const [south, none] = G.shareInside([[rect(0, -50, 200, 100)], [rect(1000, 1000, 10, 10)]], loc, grid, ring);
  assert.ok(Math.abs(south - 0.5) < 0.1, String(south));
  assert.equal(none, 0);
});

test("distance from a line to a parcel", () => {
  const ring = loc.ring(rect(0, 0, 100, 100));
  assert.equal(G.minDist([[-200, 0], [200, 0]], ring), 0); // crosses
  assert.equal(G.minDist([[0, 0], [0, 10]], ring), 0); // starts inside
  assert.ok(Math.abs(G.minDist([[-200, 80], [200, 80]], ring) - 30) < 1e-6);
});

test("compass directions and stream kinds", () => {
  assert.deepEqual([0, 44, 90, 181, 270, 359, -45].map(G.compass8), ["N", "NE", "E", "S", "W", "N", "NW"]);
  assert.equal(G.streamKind("46006"), "perennial stream");
  assert.equal(G.streamKind(null), "flowline");
});

test("flag weights put floodways first", () => {
  const w = ["12% in a regulatory floodway", "40% in the 1% annual chance floodplain (SFHA)", "no 1 m lidar"].map(G.flagWeight);
  assert.ok(w[0] > w[1] && w[1] > w[2]);
});
