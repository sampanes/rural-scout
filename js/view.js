// HTML for results: one scouted listing as a card, and a batch as a table. Strings only (no DOM), every
// value escaped by the html tag unless wrapped in raw(), so listing text and service replies can never
// inject markup.
import { initCommand, scoutCommand } from "./listing.js";
import { ANCHORS } from "./gmaps.js";
import { ft, ftm, triageScore } from "./results.js";
import { distM } from "./geo.js";

class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = s => new Raw(s);

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const part = v => (v instanceof Raw ? v.s : Array.isArray(v) ? v.map(part).join("") : v === false || v == null ? "" : esc(v));
export function html(strings, ...vals) {
  return raw(strings.reduce((out, s, k) => out + s + (k < vals.length ? part(vals[k]) : ""), ""));
}

const STATUS_TEXT = { found: "Parcel found", ambiguous: "Pick the parcel", not_found: "Parcel not found", error: "Not found" };
const severity = f => (/floodway|SFHA|steep|below a 15% grade|crosses the parcel/.test(f) ? "bad" : "warn");

function title(r) {
  if (r.rep && r.rep.address) return r.rep.address;
  if (r.geo && r.geo.address) return r.geo.address;
  return (r.parsed && r.parsed.query) || r.listing || "Listing";
}

function statusOf(r) {
  if (r.rep) return "found";
  if (r.loc) return r.loc.status;
  return "error";
}

function flagList(rep) {
  if (!rep.flags.length) return html`<ul class="flags"><li class="flag good">No red flags</li></ul>`;
  return html`<ul class="flags">${rep.flags.map(f => html`<li class="flag ${severity(f)}">${f}</li>`)}</ul>`;
}

function facts(rep) {
  const s = rep.shape, t = rep.terrain, fl = rep.flood, st = rep.streams, rd = rep.roads, z = rep.zoning;
  const rows = [["Size", `${s.acres} ac, about ${ft(s.extent_ew_m)} x ${ft(s.extent_ns_m)} ft` +
    (s.parts > 1 ? ` in ${s.parts} parts` : "")]];
  if (t) {
    rows.push(["Elevation", `${ft(t.elev_min_m)} to ${ft(t.elev_max_m)} ft (${ft(t.relief_m)} ft of relief)`]);
    rows.push(["Grade", `median ${t.grade_median_pct}%, steepest tenth ${t.grade_p90_pct}%; ` +
      `${t.pct_area_grade_under_15}% of the lot is under 15%`]);
    rows.push(["Faces", t.faces === "flat" ? "flat" : `${t.faces} (overall ${t.fit_grade_pct}% slope)`]);
  } else {
    rows.push(["Terrain", "no elevation samples"]);
  }
  if (fl.status === "ok") {
    const zones = Object.entries(fl.zones_pct).map(([k, v]) => `${k} ${v}%`).join(", ");
    rows.push(["Flood", zones || fl.note || "none mapped"]);
  } else {
    rows.push(["Flood", "unverified (the flood services did not answer)"]);
  }
  if (st.status === "ok") {
    rows.push(["Stream", st.nearest_m == null ? "none within 300 m (1,000 ft)" :
      `${[st.nearest_name, st.nearest_kind].filter(x => x).join(" ")} ${st.nearest_m === 0 ? "crosses the parcel" : ftm(st.nearest_m) + " away"}` +
      (st.nearest_named && st.nearest_named !== st.nearest_name ? `; ${st.nearest_named} ${ftm(st.nearest_named_m)}` : "")]);
  }
  if (rd.status === "ok") {
    rows.push(["Road", rd.nearest_m == null ? "none mapped within 300 m (1,000 ft)" : `${rd.nearest_name}, ${ftm(rd.nearest_m)}`]);
  }
  rows.push(["Zoning", z.status === "ok" ? ((z.values || []).join("; ") || "no zoning polygon here (a city may zone it)") :
    z.status === "no layer" ? "no county zoning layer found" : "unverified"]);
  rows.push(["Lidar", rep.lidar == null ? "unverified" : rep.lidar.length ? `1 m: ${rep.lidar.join(", ")}` : "none at 1 m"]);
  return html`<dl class="facts">${rows.map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>`;
}

// Meters from the geocoded pin to a parcel center, when the pin is a street or an address.
function fromPin(r, lat, lon) {
  const g = r.geo;
  return g && (g.precision === "address" || g.precision === "street") ? distM([g.lat, g.lon], [lat, lon]) : null;
}

// A parcel far from where the listing geocodes is probably on a same-name street elsewhere.
function farNote(r) {
  const ds = r.rep ? [fromPin(r, r.rep.shape.center_lat, r.rep.shape.center_lon)]
    : r.loc ? r.loc.candidates.slice(0, 12).map(c => fromPin(r, c.lat, c.lon)) : [];
  const near = Math.min(...ds.filter(d => d != null));
  if (!(near > 2000) || near === Infinity) return "";
  return `${r.rep ? "This parcel is" : "These parcels are"} ${(near / 1000).toFixed(1)} km or more from where the listing ` +
    "address lands on the map, maybe a street with the same name elsewhere. Check it before trusting the report.";
}

function candidates(r) {
  const cs = r.loc.candidates.slice(0, 12);
  if (!cs.length) return "";
  return html`
    <div class="cands">
      <p class="hint">${r.loc.matched_by ? `Matched by ${r.loc.matched_by}. ` : ""}Pick one here or click an orange outline on the map.</p>
      <table class="table">
        <thead><tr><th>#</th><th>APN</th><th>Acres</th><th>Situs address</th><th>From the pin</th><th></th></tr></thead>
        <tbody>${cs.map((c, k) => html`<tr>
          <td>${k + 1}</td><td>${c.id}</td><td>${c.acres.toFixed(2)}</td><td>${c.address || "-"}</td>
          <td>${(d => (d != null ? ftm(d) : "-"))(fromPin(r, c.lat, c.lon))}</td>
          <td><button type="button" class="small" data-pick="${k}">Use</button></td></tr>`)}</tbody>
      </table>
    </div>`;
}

function town(r) {
  const t = r.town;
  if (!t) return "";
  if (t.error) return html`<section class="town"><h3>Distance to town</h3><p>${t.error}</p></section>`;
  const from = r.rep ? [r.rep.shape.center_lat, r.rep.shape.center_lon] : [r.geo.lat, r.geo.lon];
  const dir = `https://www.google.com/maps/dir/?api=1&origin=${from.join(",")}&destination=${t.to.join(",")}`;
  return html`<section class="town">
    <h3>Distance to town</h3>
    <p class="town-status">${t.status}</p>
    <p><strong>${t.text}</strong> drive to the nearest ${ANCHORS[t.type] || t.type}: ${t.name}${t.vicinity ? ` (${t.vicinity})` : ""}.
      <a href="${dir}" target="_blank" rel="noopener">Directions</a></p>
  </section>`;
}

function badges(r, notes) {
  const state = r.geo && r.geo.state;
  if (!state || !notes) return "";
  const out = [];
  const ax = notes.axolotl[state];
  if (ax) {
    out.push(ax.ok ? html`<span class="badge good">Axolotls OK in ${state}</span>`
      : html`<span class="badge warn" title="${ax.note}">Axolotls: ${ax.note || "not OK"}</span>`);
  }
  const g = notes.gun[state];
  if (g && !Number.isNaN(g.rank)) {
    out.push(html`<span class="badge" title="${g.comment}">2A rank #${g.rank} of 50
      <span class="meter" aria-hidden="true"><span style="left:${((g.rank - 1) / 49 * 100).toFixed(0)}%"></span></span></span>`);
  }
  return out.length ? html`<div class="badges">${out}</div>` : "";
}

function command(r) {
  const cmd = r.rep ? initCommand(r.rep, r.parsed) : scoutCommand(r.listing, r.acres);
  const what = r.rep ? "Start a Blender parcel folder for this lot" : "Try the Python scout";
  return html`<details class="cmd">
    <summary>${what} in compound-designer</summary>
    <p class="hint">Run in a <a href="https://github.com/sampanes/compound-designer" target="_blank" rel="noopener">compound-designer</a> checkout:</p>
    <div class="cmd-row"><code>${cmd}</code><button type="button" class="small" data-copy="${cmd}">Copy</button></div>
  </details>`;
}

// One scouted listing. r: {listing, acres, parsed, geo, loc, rep, town, error}. notes: state notes.
export function resultCard(r, notes) {
  const status = statusOf(r);
  const pin = r.geo ? [r.geo.lat, r.geo.lon] : null;
  const where = r.rep ? [r.rep.shape.center_lat, r.rep.shape.center_lon] : pin;
  const sub = r.rep
    ? [r.rep.county && r.rep.county[0], `APN ${r.rep.parcel_id}`, `${r.rep.shape.acres} ac`].filter(x => x).join("  |  ")
    : [r.loc && r.loc.county && r.loc.county[0], r.geo && r.geo.address !== title(r) ? r.geo.address : ""].filter(x => x).join("  |  ");
  const notesList = [r.geo && r.geo.comment, r.loc && r.loc.note, farNote(r), r.error].filter(x => x);
  return html`<article class="card result">
    <header class="result-head">
      <div>
        <h2>${title(r)}</h2>
        ${sub ? html`<p class="sub">${sub}</p>` : ""}
      </div>
      <span class="pill ${status}">${STATUS_TEXT[status] || status}</span>
    </header>
    ${notesList.map(n => html`<p class="note">${n}</p>`)}
    ${r.rep ? flagList(r.rep) : ""}
    ${where ? html`<div class="map" data-map></div>` : ""}
    ${r.loc && !r.rep && r.loc.candidates.length ? candidates(r) : ""}
    ${r.rep ? facts(r.rep) : ""}
    ${!r.rep && r.elevM != null ? html`<p>Ground at the pin: ${ft(r.elevM)} ft.</p>` : ""}
    ${town(r)}
    ${badges(r, notes)}
    <div class="actions">
      <button type="button" data-save>Save to favorites</button>
      ${where ? html`<a class="button" href="https://www.google.com/maps/search/?api=1&query=${where.join(",")}" target="_blank" rel="noopener">Google Maps</a>` : ""}
      ${r.parsed && r.parsed.url ? html`<a class="button" href="${r.parsed.url}" target="_blank" rel="noopener">Listing</a>` : ""}
    </div>
    ${command(r)}
  </article>`;
}

const label = r => (r.parsed && r.parsed.query) || r.listing;

// The batch table, best first when sorted for triage. Rows carry data-row (the input index).
export function batchTable(results, order) {
  const idx = results.map((r, k) => k).filter(k => results[k]);
  if (order === "triage") idx.sort((a, b) => triageScore(results[a].result || {}) - triageScore(results[b].result || {}) || a - b);
  const cell = (r, f) => (r.rep ? f(r.rep) : "");
  return html`<table class="table batch">
    <thead><tr><th>#</th><th>Listing</th><th>Status</th><th>Acres</th><th>Grade</th><th>Under 15%</th><th>Faces</th>
      <th>Flood (SFHA / floodway)</th><th>Road</th><th>Town</th><th>Flags</th></tr></thead>
    <tbody>${idx.map(k => {
      const row = results[k];
      const r = row.result;
      if (!r) return html`<tr class="pending"><td>${k + 1}</td><td>${row.label}</td><td colspan="9">${row.step || "waiting"}</td></tr>`;
      const st = statusOf(r);
      const fl = r.rep && r.rep.flood;
      return html`<tr data-row="${k}" tabindex="0">
        <td>${k + 1}</td>
        <td class="wrap-cell">${label(r)}</td>
        <td><span class="pill ${st}">${STATUS_TEXT[st] || st}</span></td>
        <td>${cell(r, rep => rep.shape.acres)}</td>
        <td>${cell(r, rep => (rep.terrain ? rep.terrain.grade_median_pct + "%" : "-"))}</td>
        <td>${cell(r, rep => (rep.terrain ? rep.terrain.pct_area_grade_under_15 + "%" : "-"))}</td>
        <td>${cell(r, rep => (rep.terrain ? rep.terrain.faces : "-"))}</td>
        <td>${fl ? (fl.status === "ok" ? `${fl.pct_sfha}% / ${fl.pct_floodway}%` : "unverified") : ""}</td>
        <td>${cell(r, rep => (rep.roads.nearest_m != null ? `${ft(rep.roads.nearest_m)} ft` : "-"))}</td>
        <td>${r.town && r.town.minutes != null ? `${r.town.minutes} min` : ""}</td>
        <td class="wrap-cell">${r.rep ? (r.rep.flags.length ? html`<ul class="flags compact">${r.rep.flags.map(f => html`<li class="flag ${severity(f)}">${f}</li>`)}</ul>` : html`<span class="flag good">none</span>`) : (r.error || (r.loc && r.loc.status === "ambiguous" ? `${r.loc.candidates.length} candidates: add the acres or APN` : "no parcel matched"))}</td>
      </tr>`;
    })}</tbody>
  </table>`;
}
