// The hunt: take a pile of listings (links, typed addresses, spreadsheet rows, or the text of a listing
// alert email), scout each one, and rank them against your criteria with the reasons for each place.
// The ranking and the text are pure functions; runHunt() does the network work through a geocoder and a
// Scout that are passed in, so the page (hunt.html) and the command line (tools/hunt.mjs) share it.
//
// Nothing here fetches listing sites. Zillow, Redfin, Realtor.com and the land portals do not allow
// automated reading of their pages, so listings come in as links or text that you (or their own alert
// emails) bring, and every fact about the land comes from the same public GIS services as the scout.
import { parseBatchLine, parseListing } from "./listing.js";
import { flagWeight } from "./geo.js";
import { CSV_COLS, summaryRow, toCsv } from "./results.js";

// Defaults when a criteria file leaves a key out. The acreage range spans compound-designer's two
// motivating examples (a ~3 acre lot shared by several households, a ~150 acre rural parcel). There is no
// default budget or place: those are yours to set.
export const DEFAULT_CRITERIA = {
  acres_min: 2,
  acres_max: 160,
  price_max: null,
  price_per_acre_max: null,
  states: [], // two-letter codes; empty means any state
  deal_breakers: ["floodway"], // flag text that sends a lot to the bottom of the list
  max_drive_min: null, // drive to the nearest town anchor, when the page has Google Maps
};

export function withDefaults(criteria) {
  const out = Object.assign({}, DEFAULT_CRITERIA, criteria || {});
  out.states = (out.states || []).map(s => String(s).trim().toUpperCase()).filter(s => s);
  out.deal_breakers = (out.deal_breakers || []).map(s => String(s).toLowerCase()).filter(s => s);
  return out;
}

// --- reading listings in ---------------------------------------------------------------------------

const STATE_CODES = new Set(("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV " +
  "NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR").split(" "));
const PORTAL = /^https?:\/\/(www\.)?(zillow|redfin|realtor|landwatch|landsearch|landandfarm|landsofamerica)\.[a-z.]+\//i;

// "$129,900", "$129900", "$1.2M", "$85K" -> dollars, or null.
export function parseMoney(text) {
  const m = String(text || "").match(/\$\s?(\d[\d,]*(?:\.\d+)?)\s*([KkMm])?\b/);
  if (!m) return null;
  let v = parseFloat(m[1].replace(/,/g, ""));
  if (m[2]) v *= /m/i.test(m[2]) ? 1e6 : 1e3;
  return v > 0 ? Math.round(v) : null;
}

// "4.6 acres", "4.6 ac", "40 Acre lot", "200,376 sqft lot" -> acres, or null. A house's own square footage
// ("2,280 sq ft" without "lot") is not land.
export function parseAcresText(text) {
  const s = String(text || "");
  const a = s.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:acres?|ac)\b/i);
  if (a) return parseFloat(a[1].replace(/,/g, ""));
  const f = s.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:sq\.?\s?ft|sqft|square feet)\.?\s*lot/i);
  if (f) return Math.round(parseFloat(f[1].replace(/,/g, "")) / 43560 * 100) / 100;
  return null;
}

// One input line -> {listing, acres, apn, price, note} or null for blanks and # comments. Spreadsheet
// columns (tab or |) are listing, acres, APN, price, note. A free-form line can carry its acreage and price
// anywhere: "https://... 4.6 ac $89,000".
// "33.99, -112.74" as the listing: a point to scout as is, with no map search
const COORDS = /^(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)$/;
function withPoint(it) {
  const m = it && String(it.listing || "").trim().match(COORDS);
  if (m) it.point = [parseFloat(m[1]), parseFloat(m[2])];
  return it;
}

export function parseHuntLine(line) {
  return withPoint(parseHuntLineRaw(line));
}

function parseHuntLineRaw(line) {
  const s = (line || "").trim();
  if (!s || s.startsWith("#")) return null;
  if (s.includes("\t") || s.includes("|")) {
    const cols = s.split(s.includes("\t") ? "\t" : "|").map(c => c.trim());
    const base = parseBatchLine(cols.slice(0, 3).join("\t"));
    return Object.assign(base, { price: parseMoney(cols[3] || "") ?? (cols[3] && +cols[3].replace(/,/g, "") || null),
      note: cols.slice(4).join(" ").trim() });
  }
  const url = s.match(/https?:\/\/\S+/);
  if (url) {
    const rest = s.replace(url[0], " ");
    const acres = parseAcresText(rest) ?? (rest.match(/^\s*(\d+(?:\.\d+)?)\s*$/) ? parseFloat(rest) : null);
    const note = rest.replace(/\$\s?[\d,.]+\s*[KkMm]?/, "").replace(/\d[\d,.]*\s*(acres?|ac)\b/i, "").trim();
    return { listing: url[0], acres, apn: null, price: parseMoney(rest), note: /^\d+(\.\d+)?$/.test(note) ? "" : note };
  }
  const base = parseBatchLine(s);
  return Object.assign(base, { price: null, note: "" });
}

// Listings found in pasted text: a list of lines, or the text of a listing alert email or a search
// results page, copied as text. Each portal link is a listing; so is each "street, town, ST 12345"
// address. The price and acreage nearest to it (within a couple of lines) go with it. Duplicates (the
// same link, or the same address) are dropped.
export function extractListings(text) {
  const lines = String(text || "").split(/\r?\n/);
  const looksLikeList = lines.filter(l => l.trim() && !l.trim().startsWith("#"))
    .every(l => /^https?:\/\//i.test(l.trim()) || /\t|\|/.test(l) || /^\d+\s+\S.*,\s*[A-Za-z .'-]+,\s*[A-Z]{2}\b/.test(l.trim()));
  if (looksLikeList) return dedupe(lines.map(parseHuntLine).filter(x => x));
  const out = [];
  // "street, town, ST 12345" or "street town, ST 12345"; a lead-in like "2,280 sq ft" or "3 Bed" is trimmed off
  const ADDR = /(\d{1,6}\s+[A-Za-z0-9 .,'#-]{3,90}?)\s*,?\s*\b([A-Z]{2})\s+(\d{5})\b/g;
  const LEAD = /^\d[\d,.]*\s*(sq\.?\s?ft|sqft|acres?|ac|beds?|baths?|bd|ba)\b\.?\s*(lot\b)?[\s,]*/i;
  const pick = (f, line, near) => f(line) ?? f(near);
  // a listing's price and acreage are on its own line or on nearby lines that hold no other listing
  const hasListing = lines.map(l => /https?:\/\//.test(l) && PORTAL.test((l.match(/https?:\/\/\S+/) || [""])[0]) ||
    new RegExp(ADDR.source).test(l));
  lines.forEach((line, k) => {
    const near = [line, ...[k - 2, k - 1, k + 1, k + 2].filter(j => j >= 0 && j < lines.length && !hasListing[j])
      .map(j => lines[j])].join(" ");
    for (const m of line.matchAll(/https?:\/\/[^\s)\]>"']+/g)) {
      if (!PORTAL.test(m[0])) continue;
      out.push({ listing: m[0], acres: pick(parseAcresText, line, near), apn: null, price: pick(parseMoney, line, near),
        note: "" });
    }
    if (/https?:\/\//.test(line)) return;
    for (const m of line.matchAll(ADDR)) {
      let street = m[1].trim();
      for (let guard = 0; guard < 4 && LEAD.test(street); guard++) street = street.replace(LEAD, "");
      if (!/^\d+\s+\S/.test(street) || !STATE_CODES.has(m[2])) continue;
      out.push({ listing: `${street.replace(/,\s*$/, "")}, ${m[2]} ${m[3]}`, acres: pick(parseAcresText, line, near), apn: null,
        price: pick(parseMoney, line, near), note: "" });
    }
  });
  return dedupe(out);
}

function dedupe(items) {
  const seen = new Map();
  for (const it of items) {
    const p = parseListing(it.listing);
    const key = p.url ? p.url.toLowerCase() : p.query.toUpperCase();
    const prev = seen.get(key);
    if (!prev) seen.set(key, it);
    else for (const k of ["acres", "apn", "price"]) if (prev[k] == null && it[k] != null) prev[k] = it[k];
  }
  return [...seen.values()];
}

// --- running ---------------------------------------------------------------------------------------

// Scout every listing, a few at a time. geocode(parsed) -> {lat, lon, ...} or null; scout is a Scout.
// onDone(item, k) after each one. Each item gets .result = {parsed, geo, loc, rep, error}. Never throws for
// one listing; a failure lands in result.error.
export async function runHunt(items, { geocode, scout, concurrency = 3, onDone = () => {}, shouldStop = () => false }) {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !shouldStop()) {
      const k = next++;
      const it = items[k];
      const r = { parsed: parseListing(it.listing) };
      if (it.point) Object.assign(r.parsed, { street: "", streetNumber: null, query: it.listing });
      try {
        if (it.point) r.geo = { lat: it.point[0], lon: it.point[1], address: it.listing, precision: "point" };
        else {
          try { r.geo = await geocode(r.parsed); }
          catch (e) { throw new Error(`the map search could not be reached (${e.message || e})`); }
        }
        if (!r.geo && !it.apn) throw new Error(`could not place "${r.parsed.query || it.listing}" on the map`);
        r.loc = await scout.locate(r.parsed, { point: r.geo && [r.geo.lat, r.geo.lon], acres: it.acres || null,
          apn: it.apn || null });
        if (it.point && r.loc.status !== "found" && r.loc.layer) {
          // a point is the lot itself: the parcel under it, when there is exactly one
          const under = await scout.queryParcels(r.loc.layer, "1=1", { geometry: `${it.point[1]},${it.point[0]}`,
            geometryType: "esriGeometryPoint", inSR: 4326, spatialRel: "esriSpatialRelIntersects" });
          if (under.length === 1) Object.assign(r.loc, { status: "found", note: undefined,
            candidates: [scout.candidate(under[0], r.loc.layer, it.point)], matched_by: "the parcel under the point" });
        }
        if (r.loc.status === "found") r.rep = await scout.report(r.loc.layer, r.loc.candidates[0].id);
      } catch (e) {
        r.error = e.message || String(e);
      }
      it.result = r;
      onDone(it, k);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return items;
}

// --- ranking ---------------------------------------------------------------------------------------

const money = v => "$" + Math.round(v).toLocaleString("en-US");

function stateOf(it) {
  const r = it.result || {};
  if (r.parsed && r.parsed.state) return r.parsed.state;
  return "";
}

// Facts the ranking uses: acreage (the parcel's when found, else the listing's), price, price per acre.
export function factsOf(it) {
  const rep = it.result && it.result.rep;
  const acres = rep ? rep.shape.acres : it.acres || null;
  const price = it.price || null;
  return { acres, price, ppa: acres && price ? price / acres : null };
}

// Where a lot misses the criteria, in words ([] when it fits or the facts are unknown).
export function criteriaMisses(it, criteria) {
  const c = withDefaults(criteria);
  const { acres, price, ppa } = factsOf(it);
  const out = [];
  if (acres != null && c.acres_min != null && acres < c.acres_min) out.push(`smaller than ${c.acres_min} ac`);
  if (acres != null && c.acres_max != null && acres > c.acres_max) out.push(`bigger than ${c.acres_max} ac`);
  if (price != null && c.price_max != null && price > c.price_max) out.push(`over ${money(c.price_max)}`);
  if (ppa != null && c.price_per_acre_max != null && ppa > c.price_per_acre_max) out.push(`over ${money(c.price_per_acre_max)}/ac`);
  const st = stateOf(it);
  if (c.states.length && st && !c.states.includes(st)) out.push(`not in ${c.states.join("/")}`);
  const town = it.result && it.result.town;
  if (c.max_drive_min != null && town && town.minutes != null && town.minutes > c.max_drive_min) {
    out.push(`over ${c.max_drive_min} min to town`);
  }
  return out;
}

// Lower is better. Lots with a parcel come first, ordered by how bad their flags are, with each missed
// criterion and each deal breaker pushing them down; then lots whose parcel needs picking; then failures.
export function huntScore(it, criteria) {
  const c = withDefaults(criteria);
  const r = it.result || {};
  if (r.error || !r.loc) return 1000;
  if (!r.rep) return r.loc.status === "ambiguous" ? 500 : 900;
  const flags = r.rep.flags || [];
  let s = flags.reduce((sum, f) => sum + flagWeight(f), 0);
  if (flags.some(f => c.deal_breakers.some(d => f.toLowerCase().includes(d)))) s += 100;
  s += 20 * criteriaMisses(it, c).length;
  return s;
}

// Sorted copy: by score, then price per acre (unknown last), then acreage (bigger first).
export function rankHunt(items, criteria) {
  const keyed = items.map(it => ({ it, s: huntScore(it, criteria), f: factsOf(it) }));
  keyed.sort((a, b) => a.s - b.s || (a.f.ppa ?? Infinity) - (b.f.ppa ?? Infinity) || (b.f.acres || 0) - (a.f.acres || 0));
  return keyed.map(k => Object.assign(k.it, { score: k.s }));
}

// [good things, things to check] about a scouted lot, short and in plain words.
export function reasons(it) {
  const rep = it.result && it.result.rep;
  if (!rep) return [[], []];
  const good = [], watch = [...(rep.flags || [])];
  // the parcel found is much bigger or smaller than the listing says: maybe the wrong parcel, or one of several
  if (it.acres && rep.shape && rep.shape.acres && Math.abs(rep.shape.acres - it.acres) > 0.25 * it.acres)
    watch.push(`listing says ${+it.acres.toFixed(2)} ac, the parcel found is ${+rep.shape.acres.toFixed(2)} ac`);
  const t = rep.terrain, fl = rep.flood || {}, rd = rep.roads || {}, st = rep.streams || {};
  if (fl.status === "ok" && !(fl.pct_sfha > 0) && !(fl.pct_floodway > 0)) {
    good.push(Object.keys(fl.zones_pct || {}).length ? "outside the 1% floodplain" : "no mapped flood zone");
  }
  if (t) {
    if (t.grade_median_pct != null && t.grade_median_pct < 8) good.push(`gentle: median grade ${t.grade_median_pct}%`);
    else if (t.grade_median_pct != null && t.grade_median_pct < 15) good.push(`moderate: median grade ${t.grade_median_pct}%`);
    if (t.faces && t.faces !== "flat" && /S/.test(t.faces) && !/N/.test(t.faces)) good.push(`faces ${t.faces}`);
    if (t.relief_m != null && t.relief_m >= 15 && t.grade_median_pct != null && t.grade_median_pct < 15) {
      good.push(`${Math.round(t.relief_m * 3.28084)} ft of relief`);
    }
  }
  if (rd.status === "ok" && rd.nearest_m != null && rd.nearest_m <= 30) {
    good.push(rd.nearest_m === 0 ? `on ${rd.nearest_name}` : `${rd.nearest_name} ${Math.round(rd.nearest_m * 3.28084)} ft away`);
  }
  if (st.status === "ok" && st.nearest_m != null && st.nearest_m > 30 && st.nearest_m <= 300 && st.nearest_name) {
    good.push(`${st.nearest_name} ${Math.round(st.nearest_m * 3.28084)} ft away`);
  }
  if (rep.lidar && rep.lidar.length) good.push("1 m lidar");
  if (rep.zoning && rep.zoning.status === "ok" && rep.zoning.values && rep.zoning.values.length) {
    good.push(`zoned ${rep.zoning.values.slice(0, 2).join("/")}`);
  }
  return [good, watch];
}

function placeName(it) {
  const r = it.result || {};
  if (r.rep && r.rep.address) return r.rep.address;
  const p = r.parsed || parseListing(it.listing);
  return p.query || it.listing;
}

function factLine(it) {
  const { acres, price, ppa } = factsOf(it);
  const r = it.result || {};
  const bits = [];
  if (acres != null) bits.push(`${acres} ac`);
  if (price != null) bits.push(money(price));
  if (ppa != null) bits.push(`${money(ppa)}/ac`);
  if (r.rep && r.rep.county) bits.push(r.rep.county[0]);
  if (r.rep) bits.push(`APN ${r.rep.parcel_id}`);
  return bits.join(", ");
}

function why(it) {
  const r = it.result || {};
  if (r.error) return r.error;
  if (!r.loc) return "not scouted";
  if (r.loc.status === "ambiguous") {
    return `${r.loc.candidates.length} parcels could be it` + (it.acres ? "" : "; the listing acreage would narrow it");
  }
  return r.loc.note || "no parcel matched";
}

// The shortlist as Markdown: ranked lots with their reasons, then the ones whose parcel was not pinned down.
export function shortlistMarkdown(items, { title = "Land shortlist", date = "", criteria, top = 15 } = {}) {
  const c = withDefaults(criteria);
  const ranked = rankHunt(items.slice(), c);
  const found = ranked.filter(it => it.result && it.result.rep);
  const rest = ranked.filter(it => !(it.result && it.result.rep));
  const crit = [`${c.acres_min ?? 0} to ${c.acres_max ?? "any"} ac`,
    c.price_max != null ? `up to ${money(c.price_max)}` : "",
    c.price_per_acre_max != null ? `up to ${money(c.price_per_acre_max)}/ac` : "",
    c.states.length ? c.states.join("/") : "", c.deal_breakers.length ? `deal breakers: ${c.deal_breakers.join(", ")}` : ""]
    .filter(x => x).join("; ");
  const out = [`# ${title}`, "", [date && `Scouted ${date}.`, `${items.length} listings in, ${found.length} parcels found.`,
    `Criteria: ${crit}.`].filter(x => x).join(" "), ""];
  if (found.length) out.push("## Ranked", "");
  found.slice(0, top).forEach((it, k) => {
    const [good, watch] = reasons(it);
    const misses = criteriaMisses(it, c);
    const link = it.result.parsed.url || it.listing;
    out.push(`${k + 1}. **${/^https?:/.test(link) ? `[${placeName(it)}](${link})` : placeName(it)}**: ${factLine(it)}`);
    if (good.length) out.push(`   - Good: ${good.join("; ")}`);
    if (watch.length) out.push(`   - Check: ${watch.join("; ")}`);
    if (misses.length) out.push(`   - Misses: ${misses.join("; ")}`);
    if (it.note) out.push(`   - Note: ${it.note}`);
  });
  if (found.length > top) out.push("", `${found.length - top} more found parcels are in the CSV.`);
  if (rest.length) {
    out.push("", "## Parcel not pinned down", "");
    for (const it of rest) {
      const link = (it.result && it.result.parsed && it.result.parsed.url) || "";
      out.push(`- ${link ? `[${placeName(it)}](${link})` : placeName(it)}${factLine(it) ? ` (${factLine(it)})` : ""}: ${why(it)}`);
    }
  }
  out.push("", "A first look, not a survey: parcel lines, flood maps and zoning layers have errors and lag, and a " +
    "listing can sell or change after it was copied.");
  return out.join("\n") + "\n";
}

export const HUNT_COLS = ["rank", "score", "price", "price_per_acre", "listing_acres", "misses", "good", "check",
  "note", ...CSV_COLS];

// The ranked list as CSV: the batch CSV's columns plus price, score and reasons.
export function huntCsv(items, criteria) {
  const ranked = rankHunt(items.slice(), criteria);
  const rows = ranked.map((it, k) => {
    const r = it.result || {};
    const { price, ppa } = factsOf(it);
    const [good, watch] = reasons(it);
    return Object.assign(summaryRow(`row${k + 1}`, it.listing, { loc: r.loc, rep: r.rep, error: r.error, town: r.town }), {
      rank: k + 1, score: it.score, price: price ?? "", price_per_acre: ppa != null ? Math.round(ppa) : "",
      listing_acres: it.acres ?? "", misses: criteriaMisses(it, criteria).join("; "), good: good.join("; "),
      check: watch.join("; "), note: it.note || "" });
  });
  return toCsv(rows, HUNT_COLS);
}
