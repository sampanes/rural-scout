// Lon/lat geometry, grade statistics from a sampled elevation grid, flood and stream summaries, and
// triage flags. Pure functions, a port of compound-designer's templates/scout_geo.py (same names in
// camelCase, same report keys in snake_case so reports read the same in both tools). Rings are closed
// arrays of [lon, lat]; local meters come from a flat projection about a reference point, accurate to
// well under 1% over a few km.
import { apnTailMatch } from "./listing.js";

export function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L = dx * dx + dy * dy;
  const t = L === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L));
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
}

export function segsCross(a, b, c, d) {
  const orient = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  return (orient(a, b, c) > 0) !== (orient(a, b, d) > 0) && (orient(c, d, a) > 0) !== (orient(c, d, b) > 0);
}

// Point in polygon (even-odd rule) for a closed ring.
export function inside(px, py, ring) {
  let res = false;
  for (let k = 0; k + 1 < ring.length; k++) {
    const [x1, y1] = ring[k], [x2, y2] = ring[k + 1];
    if ((y1 > py) !== (y2 > py) && px < (x2 - x1) * (py - y1) / (y2 - y1) + x1) res = !res;
  }
  return res;
}

// [meters per degree of longitude, of latitude] on WGS84 at this latitude.
export function mPerDeg(lat) {
  const p = lat * Math.PI / 180;
  return [111412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p),
    111132.92 - 559.82 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p)];
}

// Meters between two [lat, lon] points (flat approximation, fine for tens of km).
export function distM(a, b) {
  const [kx, ky] = mPerDeg((a[0] + b[0]) / 2);
  return Math.hypot((a[1] - b[1]) * kx, (a[0] - b[0]) * ky);
}

// Flat lon/lat <-> meters about a reference point.
export class Local {
  constructor(lon0, lat0) {
    this.lon0 = lon0;
    this.lat0 = lat0;
    [this.kx, this.ky] = mPerDeg(lat0);
  }
  xy(lon, lat) { return [(lon - this.lon0) * this.kx, (lat - this.lat0) * this.ky]; }
  lonlat(x, y) { return [this.lon0 + x / this.kx, this.lat0 + y / this.ky]; }
  ring(ring) { return ring.map(p => this.xy(p[0], p[1])); }
}

const shoelace = r => {
  let s = 0;
  for (let k = 0; k + 1 < r.length; k++) s += r[k][0] * r[k + 1][1] - r[k + 1][0] * r[k][1];
  return s;
};
export const ringArea = r => Math.abs(shoelace(r)) / 2;

// Esri outer rings run clockwise (negative shoelace sum), holes counterclockwise.
export function outerRings(ringsXy) {
  const outs = ringsXy.filter(r => shoelace(r) < 0);
  return outs.length ? outs : ringsXy;
}

const round = (v, d = 0) => { const f = 10 ** d; return Math.round(v * f) / f; };

// Facts about an Esri polygon in lon/lat: {loc, main (largest outer ring in meters), info}.
export function parcelShape(rings) {
  const pts = rings.flat();
  const lons = pts.map(p => p[0]), lats = pts.map(p => p[1]);
  const lon0 = (Math.min(...lons) + Math.max(...lons)) / 2;
  const lat0 = (Math.min(...lats) + Math.max(...lats)) / 2;
  const loc = new Local(lon0, lat0);
  const xy = rings.map(r => loc.ring(r));
  const outers = outerRings(xy);
  const holes = xy.filter(r => !outers.includes(r));
  const area = outers.reduce((s, r) => s + ringArea(r), 0) - holes.reduce((s, r) => s + ringArea(r), 0);
  const main = outers.reduce((a, b) => (ringArea(b) > ringArea(a) ? b : a));
  const xs = main.map(p => p[0]), ys = main.map(p => p[1]);
  const info = { acres: round(area / 4046.8564, 2), area_m2: round(area), parts: outers.length,
    center_lat: round(lat0, 6), center_lon: round(lon0, 6),
    extent_ew_m: round(Math.max(...xs) - Math.min(...xs)), extent_ns_m: round(Math.max(...ys) - Math.min(...ys)) };
  return { loc, main, info };
}

// Shortest distance between a polyline and a closed ring, 0 if they cross or the line starts inside.
export function minDist(line, ring) {
  if (line.some(([x, y]) => inside(x, y, ring))) return 0;
  for (let i = 0; i + 1 < line.length; i++) {
    for (let k = 0; k + 1 < ring.length; k++) {
      if (segsCross(line[i], line[i + 1], ring[k], ring[k + 1])) return 0;
    }
  }
  let best = Infinity;
  for (const p of line) {
    for (let k = 0; k + 1 < ring.length; k++) best = Math.min(best, segDist(p, ring[k], ring[k + 1]));
  }
  for (const p of ring) {
    for (let i = 0; i + 1 < line.length; i++) best = Math.min(best, segDist(p, line[i], line[i + 1]));
  }
  return best;
}

export function bboxLonLat(loc, ring, padM) {
  const xs = ring.map(p => p[0]), ys = ring.map(p => p[1]);
  const lo = loc.lonlat(Math.min(...xs) - padM, Math.min(...ys) - padM);
  const hi = loc.lonlat(Math.max(...xs) + padM, Math.max(...ys) + padM);
  return [lo[0], lo[1], hi[0], hi[1]];
}

// --- terrain from a sampled grid -----------------------------------------------------------------

// A regular grid over the ring's bbox plus one cell, spaced so it stays under maxPoints.
// Returns {step, nx, ny, x0, y0, pts: [[lon, lat]] row-major from the south-west corner}.
export function sampleGrid(loc, ring, maxPoints = 900, minStep = 5.0) {
  const xs = ring.map(p => p[0]), ys = ring.map(p => p[1]);
  const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
  let step = Math.max(minStep, Math.sqrt(Math.max(w * h, 1.0) / maxPoints));
  while ((Math.trunc(w / step) + 3) * (Math.trunc(h / step) + 3) > maxPoints) step *= 1.1;
  const nx = Math.trunc(w / step) + 3, ny = Math.trunc(h / step) + 3;
  const x0 = Math.min(...xs) - step, y0 = Math.min(...ys) - step;
  const pts = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) pts.push(loc.lonlat(x0 + i * step, y0 + j * step));
  return { step, nx, ny, x0, y0, pts };
}

export function compass8(bearing) {
  return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.floor((((bearing % 360) + 360) % 360 + 22.5) / 45) % 8];
}

// Elevation and grade statistics for the grid nodes inside the ring. z is row-major (null where the
// service had no data). The best-fit plane gives the overall grade and which way the lot faces.
export function terrainStats(z, grid, ring) {
  const { step, nx, ny, x0, y0 } = grid;
  const Z = (i, j) => (i >= 0 && i < nx && j >= 0 && j < ny ? z[j * nx + i] : null);
  const ins = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      if (inside(x0 + i * step, y0 + j * step, ring) && Z(i, j) != null) ins.push([i, j]);
    }
  }
  if (ins.length < 3) return null;
  const vals = ins.map(([i, j]) => Z(i, j));
  const grades = [];
  for (const [i, j] of ins) {
    const l = Z(i - 1, j), r = Z(i + 1, j), d = Z(i, j - 1), u = Z(i, j + 1);
    if (l == null || r == null || d == null || u == null) continue;
    grades.push(100 * Math.hypot((r - l) / (2 * step), (u - d) / (2 * step)));
  }
  const n = ins.length;
  const X = ins.map(([i]) => x0 + i * step), Y = ins.map(([, j]) => y0 + j * step);
  const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
  const mx = mean(X), my = mean(Y), mz = mean(vals);
  let sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0;
  for (let k = 0; k < n; k++) {
    const dx = X[k] - mx, dy = Y[k] - my, dz = vals[k] - mz;
    sxx += dx * dx; syy += dy * dy; sxy += dx * dy; sxz += dx * dz; syz += dy * dz;
  }
  const det = sxx * syy - sxy * sxy;
  const a = det ? (sxz * syy - syz * sxy) / det : 0;
  const b = det ? (syz * sxx - sxz * sxy) / det : 0;
  const downhill = ((Math.atan2(-a, -b) * 180 / Math.PI) % 360 + 360) % 360;
  const g = grades.slice().sort((p, q) => p - q);
  const pct = p => (g.length ? round(g[Math.min(g.length - 1, Math.trunc(p / 100 * g.length))], 1) : null);
  const share = lim => (g.length ? round(100 * g.filter(v => v < lim).length / g.length) : null);
  return { elev_min_m: round(Math.min(...vals), 1), elev_max_m: round(Math.max(...vals), 1),
    elev_mean_m: round(mz, 1), relief_m: round(Math.max(...vals) - Math.min(...vals), 1),
    grade_median_pct: pct(50), grade_p90_pct: pct(90),
    pct_area_grade_under_15: share(15), pct_area_grade_under_25: share(25),
    fit_grade_pct: round(100 * Math.hypot(a, b), 1),
    faces: Math.hypot(a, b) > 0.02 ? compass8(downhill) : "flat",
    faces_deg: round(downhill), sample_step_m: round(step, 1), samples_inside: n };
}

// For each feature (a list of lon/lat rings, holes included, even-odd), the share of the parcel's grid
// nodes that fall inside it.
export function shareInside(ringsByFeature, loc, grid, ring) {
  const { step, nx, ny, x0, y0 } = grid;
  const nodes = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const x = x0 + i * step, y = y0 + j * step;
      if (inside(x, y, ring)) nodes.push([x, y]);
    }
  }
  if (!nodes.length) return ringsByFeature.map(() => 0);
  return ringsByFeature.map(rings => {
    const xy = rings.map(r => loc.ring(r));
    const hit = nodes.filter(([x, y]) => xy.filter(r => inside(x, y, r)).length % 2 === 1).length;
    return hit / nodes.length;
  });
}

const FCODE = { 46000: "stream", 46003: "intermittent stream", 46006: "perennial stream", 46007: "ephemeral stream",
  55800: "river centerline", 33600: "canal", 33400: "connector", 42800: "pipeline" };

export function streamKind(fcode) {
  const n = parseInt(fcode, 10);
  return Number.isNaN(n) ? "flowline" : FCODE[n] || "flowline";
}

// --- layer fields --------------------------------------------------------------------------------

export const ID_NAME = /^(APN|PARCEL.?NO|PARCEL.?NUM(BER)?|PARCEL.?ID|PARCELID|PARLABEL|PIN|PARCEL)$/i;
export const ADDR_NAME = /(SITUS|SITE.?ADD|PROP.?ADD|PHYS.?ADD|^ADDRESS$|FULL.?ADD)/i;
const NOT_ADDR = /(MAIL|OWN|TAXPAYER|BILL)/i;

// [idField, addressField] from a layer's field list and an optional sample attribute object. Prefers
// the human-readable APN: a value with separators (123-45-678) beats an internal digits-only key.
export function guessFields(fields, sample) {
  const names = fields.map(f => f.name);
  const ids = names.filter(n => ID_NAME.test(n));
  const rank = n => [/\d[-.]\d/.test(String((sample || {})[n] ?? "")) ? 0 : 1, n.toUpperCase().includes("APN") ? 0 : 1,
    names.indexOf(n)];
  ids.sort((p, q) => { const a = rank(p), b = rank(q); return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]; });
  const addr = fields.filter(f => ADDR_NAME.test(f.name) && !NOT_ADDR.test(f.name) &&
    (f.type || "esriFieldTypeString") === "esriFieldTypeString").map(f => f.name);
  return [ids[0] || null, addr[0] || null];
}

// Score an ArcGIS Online search hit as the current parcel (or zoning) layer for a county.
export function rankLayer(title, owner, county, hasId, hasAddr, kind = "parcels") {
  const t = title.toLowerCase();
  const c = county.toLowerCase().replace(" county", "").trim();
  let s = 0;
  s += t.includes(kind === "parcels" ? "parcel" : "zon") ? 3 : 0;
  s += c && t.includes(c) ? 2 : 0;
  s += c && owner.toLowerCase().includes(c.slice(0, 4)) ? 1 : 0;
  s += hasId ? 2 : -4;
  s += hasAddr ? 2 : 0;
  s -= /histor|archive|\b(19|20)\d\d\b.*\bto\b|clipped|riparian|sold|sales/.test(t) ? 6 : 0;
  return s;
}

// --- triage --------------------------------------------------------------------------------------

// Short warnings for a report, most important first. Same text as scout_geo.flags.
export function flags(rep) {
  const out = [];
  const fl = rep.flood || {};
  if (fl.status !== "ok") {
    out.push("flood zone unverified");
  } else {
    if ((fl.pct_floodway || 0) > 0) out.push(`${fl.pct_floodway}% in a regulatory floodway`);
    if ((fl.pct_sfha || 0) > 0) out.push(`${fl.pct_sfha}% in the 1% annual chance floodplain (SFHA)`);
  }
  const t = rep.terrain || {};
  if (rep.terrain) {
    if (t.pct_area_grade_under_15 != null && t.pct_area_grade_under_15 < 10) {
      out.push("under 10% of the lot is below a 15% grade");
    } else if (t.grade_median_pct != null && t.grade_median_pct >= 30) {
      out.push(`steep: median grade ${t.grade_median_pct}%`);
    }
  } else {
    out.push("no elevation samples");
  }
  const r = rep.roads || {};
  if (r.status === "ok" && (r.nearest_m == null || r.nearest_m > 30)) {
    out.push("no mapped road within 30 m (access may be by easement or unmapped road)");
  }
  const s = rep.streams || {};
  if (s.status === "ok" && s.nearest_m != null && s.nearest_m <= 30) {
    const what = [s.nearest_name, s.nearest_kind].filter(x => x).join(" ") || "a stream";
    out.push(s.nearest_m === 0 ? `${what} crosses the parcel` : `${what} within ${s.nearest_m} m`);
  }
  if (rep.lidar != null && !rep.lidar.length) out.push("no 1 m lidar");
  return out;
}

// How bad the flags are, for sorting a batch (0 is clean). Floodways and floodplains weigh most.
export function flagWeight(flag) {
  if (/floodway/.test(flag)) return 5;
  if (/SFHA/.test(flag)) return 3;
  if (/steep|below a 15% grade/.test(flag)) return 3;
  if (/crosses the parcel/.test(flag)) return 2;
  if (/no mapped road|unverified|no elevation/.test(flag)) return 1;
  return 0.5;
}

// Sort parcel candidates ({id, acres, dist_m}): an ID whose tail is the listing's street number first,
// then acreage match, then distance. With acres given, drop those more than tol (fraction) off.
export function rankCandidates(cands, acres, number, tol = 0.05) {
  let cs = cands;
  if (acres) cs = cs.filter(c => Math.abs(c.acres - acres) <= tol * acres);
  const key = c => [apnTailMatch(c.id, number) ? 0 : 1, acres ? Math.abs(c.acres - acres) / acres : 0, c.dist_m || 0];
  return cs.slice().sort((p, q) => {
    const a = key(p), b = key(q);
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  });
}
