// Shaping scout results for people: summary rows (the same CSV columns as compound-designer's
// scout_parcel.py batch, plus the drive time), a sort key for triage, the favorites row for the Sheet,
// and unit formatting. Pure functions.
import { flagWeight } from "./geo.js";

export const CSV_COLS = ["name", "listing", "status", "county", "parcel_id", "acres", "elev_min_m", "elev_max_m",
  "relief_m", "grade_median_pct", "pct_area_grade_under_15", "faces", "pct_sfha", "pct_floodway", "nearest_stream",
  "stream_m", "nearest_road", "road_m", "lidar_1m", "zoning", "flags", "candidates", "layer", "id_field", "error",
  "drive_min", "town"];

// r: {loc, rep, town, error} from one scouted listing.
export function summaryRow(name, listing, r) {
  const row = Object.fromEntries(CSV_COLS.map(c => [c, ""]));
  Object.assign(row, { name, listing, error: r.error || "", status: r.error ? "error" : "" });
  const loc = r.loc;
  if (r.town && r.town.minutes != null) Object.assign(row, { drive_min: r.town.minutes, town: r.town.status });
  if (!loc) return row;
  Object.assign(row, { status: loc.status, county: (loc.county || [""])[0], layer: loc.layer.url,
    id_field: loc.layer.id_field,
    candidates: loc.candidates.slice(0, 5).map(c => `${c.id} ${c.acres.toFixed(2)}ac`).join("; ") });
  const rep = r.rep;
  if (rep) {
    const t = rep.terrain || {}, fl = rep.flood || {}, st = rep.streams || {}, rd = rep.roads || {};
    Object.assign(row, { status: "found", parcel_id: rep.parcel_id, acres: rep.shape.acres,
      elev_min_m: t.elev_min_m ?? "", elev_max_m: t.elev_max_m ?? "", relief_m: t.relief_m ?? "",
      grade_median_pct: t.grade_median_pct ?? "", pct_area_grade_under_15: t.pct_area_grade_under_15 ?? "",
      faces: t.faces || "", pct_sfha: fl.pct_sfha ?? "?", pct_floodway: fl.pct_floodway ?? "?",
      nearest_stream: st.nearest_named || st.nearest_name || "", stream_m: st.nearest_named_m ?? "",
      nearest_road: rd.nearest_name || "", road_m: rd.nearest_m ?? "", lidar_1m: (rep.lidar || []).join("; "),
      zoning: ((rep.zoning || {}).values || []).join("; "), flags: (rep.flags || []).join("; ") });
  }
  return row;
}

export function toCsv(rows, cols = CSV_COLS) {
  const cell = v => {
    const s = String(v ?? "");
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [cols.join(","), ...rows.map(r => cols.map(c => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}

// Sort key for a batch: found parcels by how bad their flags are, then undecided, then failures.
export function triageScore(r) {
  if (r.error || !r.loc) return 1000;
  if (!r.rep) return r.loc.status === "ambiguous" ? 500 : 900;
  return (r.rep.flags || []).reduce((s, f) => s + flagWeight(f), 0);
}

export const M_TO_FT = 3.28084;
export const ft = m => Math.round(m * M_TO_FT).toLocaleString("en-US");
export const ftm = m => (m == null ? "-" : `${ft(m)} ft (${Math.round(m)} m)`);

// One line of facts for the Sheet's comment column.
export function factsLine(r) {
  const rep = r.rep;
  if (!rep) return r.loc ? `parcel ${r.loc.status}` : r.error || "";
  const t = rep.terrain || {};
  const bits = [`APN ${rep.parcel_id}`, `${rep.shape.acres} ac`];
  if (t.grade_median_pct != null) bits.push(`grade ${t.grade_median_pct}%, faces ${t.faces}`);
  if (rep.zoning && rep.zoning.values && rep.zoning.values.length) bits.push(`zoning ${rep.zoning.values.join("/")}`);
  bits.push((rep.flags || []).length ? rep.flags.join("; ") : "no red flags");
  return bits.join(" | ");
}

// The favorites row the Apps Script expects.
export function favoriteRow(r) {
  const g = r.geo || {};
  const rep = r.rep;
  const lat = rep ? rep.shape.center_lat : g.lat, lon = rep ? rep.shape.center_lon : g.lon;
  const elevM = rep && rep.terrain ? rep.terrain.elev_mean_m : r.elevM;
  return { link: (r.parsed && r.parsed.url) || "", address: (rep && rep.address) || g.address || "",
    city: g.city || "", state: g.state || "", elevation: elevM != null ? Math.round(elevM * M_TO_FT) : "",
    lat: lat ?? "", lon: lon ?? "", zestimate: "", zacreage: rep ? rep.shape.acres : (r.acres || ""),
    comment: [factsLine(r), g.comment || ""].filter(x => x).join(" | ") };
}
