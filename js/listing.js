// Listing links and typed addresses -> address parts, geocoder queries, and street/APN matching.
// Pure functions (no DOM, no network). The rules mirror compound-designer's templates/scout_geo.py, and
// tests/fixtures/scout_cases.json is shared with it so both tools read listings the same way:
// - tracking parameters and fragments are dropped from links
// - unit markers (#, %23, "#-", APT 3, LOT 7) are removed
// - a street number that is missing or all zeros (0, 000, 0000) means vacant land with no assigned
//   address: the number is dropped instead of sent to the geocoder
// - the ZIP is a hint, not a key: listing sites disagree on it, so queries without it are tried next

export const SUFFIXES = new Set(["AVE", "AVENUE", "BLVD", "BOULEVARD", "CIR", "CIRCLE", "CT", "COURT", "CV", "COVE",
  "DR", "DRIVE", "HWY", "HIGHWAY", "LN", "LANE", "LOOP", "PASS", "PATH", "PKWY", "PARKWAY", "PL", "PLACE", "PT",
  "POINT", "RD", "ROAD", "RUN", "SQ", "ST", "STREET", "TER", "TERRACE", "TRL", "TRAIL", "WAY", "XING", "ROW"]);
export const DIRECTIONALS = new Set(["N", "S", "E", "W", "NE", "NW", "SE", "SW", "NORTH", "SOUTH", "EAST", "WEST"]);
const ROUTE_WORDS = new Set(["HWY", "HIGHWAY", "ROUTE", "RTE", "RD", "ROAD", "SR", "CR", "FM", "US"]);
const UNIT_WORDS = new Set(["APT", "UNIT", "LOT", "SPC", "SPACE", "STE", "SUITE", "BLDG", "TRLR"]);
const STATES = new Set(("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV " +
  "NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR").split(" "));
const SUFFIX_NORM = { AVENUE: "AVE", BOULEVARD: "BLVD", CIRCLE: "CIR", COURT: "CT", COVE: "CV", DRIVE: "DR",
  HIGHWAY: "HWY", LANE: "LN", PARKWAY: "PKWY", PLACE: "PL", POINT: "PT", ROAD: "RD", STREET: "ST", TERRACE: "TER",
  TRAIL: "TRL" };

export function cleanListingUrl(url) {
  const u = new URL(url.trim());
  return u.origin + u.pathname;
}

function splitTokens(tokens) {
  const out = { streetNumber: null, street: "", city: "", state: "", zip: "", unit: "" };
  const toks = tokens.filter(t => t);
  if (toks.length && /^\d{5}(-\d{4})?$/.test(toks[toks.length - 1])) out.zip = toks.pop().slice(0, 5);
  if (toks.length && STATES.has(toks[toks.length - 1].toUpperCase())) out.state = toks.pop().toUpperCase();
  const clean = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.startsWith("#")) {
      out.unit = t.slice(1).replace(/^-+|-+$/g, "");
    } else if (UNIT_WORDS.has(t.toUpperCase()) && i + 1 < toks.length) {
      out.unit = toks[++i];
    } else {
      clean.push(t);
    }
  }
  if (clean.length && /^\d+[A-Za-z]?(-\d+)?$/.test(clean[0])) out.streetNumber = clean.shift();
  // the first suffix after at least one name word ends the street ("St Andrews Dr", "Port St Lucie"); a
  // route word followed by a number ends it after the number ("County Road 5", "Highway 89A")
  let last = -1;
  for (let k = 0; k < clean.length; k++) {
    const u = clean[k].toUpperCase().replace(/\.$/, "");
    if (ROUTE_WORDS.has(u) && k + 1 < clean.length && /^\d+[A-Za-z]?$/.test(clean[k + 1])) { last = k + 1; break; }
    if (k >= 1 && SUFFIXES.has(u)) { last = k; break; }
  }
  if (last >= 0 && last + 1 < clean.length && DIRECTIONALS.has(clean[last + 1].toUpperCase())) last += 1;
  if (last < 0) {
    out.street = clean.join(" ");
  } else {
    out.street = clean.slice(0, last + 1).join(" ");
    out.city = clean.slice(last + 1).join(" ");
  }
  return out;
}

// A listing URL (Zillow, Redfin, Realtor.com) or a typed address -> {streetNumber, street, city, state,
// zip, unit, vacant, url (cleaned), source, listingId, query (geocoder-ready, without the fake number)}.
export function parseListing(text) {
  text = (text || "").trim();
  let out;
  if (/^https?:\/\//i.test(text)) {
    const url = cleanListingUrl(text);
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(s => s).map(s => decodeURIComponent(s));
    const host = u.hostname.toLowerCase();
    const k = parts.indexOf("homedetails");
    if (host.includes("zillow.") && k >= 0) {
      const slug = (parts[k + 1] || "").replace(/#[^-]*/g, m => "-" + m + "-");
      out = splitTokens(slug.split(/-+/));
      const id = parts.find(s => s.endsWith("_zpid"));
      out.source = "zillow";
      out.listingId = id ? id.slice(0, -5) : "";
    } else if (host.includes("redfin.") && parts.length >= 3) {
      out = splitTokens(parts[2].split(/-+/));
      out.state = out.state || parts[0].toUpperCase();
      out.city = out.city || parts[1].replace(/-/g, " ");
      out.source = "redfin";
      out.listingId = parts.length > 4 && parts[3] === "home" ? parts[4] : "";
    } else if (host.includes("realtor.") && parts.includes("realestateandhomes-detail")) {
      const seg = parts[parts.indexOf("realestateandhomes-detail") + 1].split("_");
      out = splitTokens(seg[0].split(/-+/));
      if (seg.length >= 4) {
        out.city = seg[1].replace(/-/g, " ");
        out.state = seg[2].toUpperCase();
        out.zip = seg[3].slice(0, 5);
      }
      out.source = "realtor";
      out.listingId = seg.length > 4 ? seg[4] : "";
    } else {
      out = splitTokens((parts[parts.length - 1] || "").split(/-+/));
      out.source = host;
      out.listingId = "";
    }
    out.url = url;
  } else {
    const bits = text.split(",").map(b => b.trim());
    out = splitTokens(bits.join(" ").split(/\s+/));
    if (bits.length >= 3) { // commas pin the city
      const first = splitTokens(bits[0].split(/\s+/));
      out.city = bits[1];
      out.street = first.street;
      out.streetNumber = first.streetNumber;
      out.unit = out.unit || first.unit;
    }
    out.source = "text";
    out.listingId = "";
    out.url = "";
  }
  out.vacant = out.streetNumber === null || /^0+$/.test(out.streetNumber);
  if (out.vacant) out.streetNumber = null;
  out.query = joinQuery(out, true);
  return out;
}

function joinQuery(p, withZip) {
  const line1 = [p.streetNumber || "", p.street].filter(x => x).join(" ");
  const tail = [p.state, withZip ? p.zip : ""].filter(x => x).join(" ");
  return [line1, p.city, tail].filter(x => x).join(", ");
}

// Geocoder queries to try in order, each with how precise a hit would be.
export function geocodeQueries(p) {
  const out = [];
  const add = (q, precision) => { if (q && !out.some(o => o.q === q)) out.push({ q, precision }); };
  const level = p.vacant ? "street" : "address";
  add(joinQuery(p, true), level);
  add(joinQuery(p, false), level);
  if (p.city) add([p.city, p.state].filter(x => x).join(", "), "city");
  if (p.zip) add([p.zip, p.state].filter(x => x).join(" "), "zip");
  return out;
}

// --- street and APN matching ---------------------------------------------------------------------

// The distinctive words of a street name, upper case ("N Quiet Hawk Drive" -> "QUIET HAWK").
export function streetCore(street) {
  const toks = (street || "").split(/\s+/).filter(t => t).map(t => t.toUpperCase().replace(/\.$/, ""));
  while (toks.length && (SUFFIXES.has(toks[toks.length - 1]) || DIRECTIONALS.has(toks[toks.length - 1]))) toks.pop();
  while (toks.length > 1 && DIRECTIONALS.has(toks[0])) toks.shift();
  return toks.join(" ");
}

// The street's normalized suffix (TRAIL -> TRL), or "" when it has none.
export function streetSuffix(street) {
  const toks = (street || "").split(/\s+/).filter(t => t).map(t => t.toUpperCase().replace(/\.$/, ""));
  while (toks.length && DIRECTIONALS.has(toks[toks.length - 1])) toks.pop();
  const last = toks[toks.length - 1];
  return last && SUFFIXES.has(last) ? (SUFFIX_NORM[last] || last) : "";
}

// True when a situs address names the same street, suffix included when both have one.
export function sameStreet(addr, street) {
  const core = streetCore(street), suf = streetSuffix(street);
  const a = (addr || "").toUpperCase().split(/\s+/).filter(t => t).join(" ");
  const at = a.indexOf(core);
  if (!core || at < 0) return false;
  const rest = a.slice(at + core.length).split(" ").filter(t => t);
  const word = rest.length ? rest[0].replace(/\.$/, "") : "";
  const have = word ? (SUFFIX_NORM[word] || word) : "";
  return !suf || !have || have === suf;
}

// A vacant lot's listing number is sometimes the tail of its APN ("79 Some Rd" from ...079).
export function apnTailMatch(parcelId, number) {
  const n = (number || "").replace(/^0+/, "");
  if (n.length < 2 || !/^\d+$/.test(n)) return false;
  return String(parcelId).replace(/\D/g, "").endsWith(n);
}

// Spellings to try for a parcel number: as given, upper case, and without separators.
export function apnVariants(apn) {
  const a = apn.trim();
  const out = [];
  for (const v of [a, a.toUpperCase(), a.toUpperCase().replace(/[\s\-.]/g, "")]) {
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

// A LIKE pattern that matches the APN's alphanumeric groups with any separators between them.
export function apnLike(apn) {
  const groups = apn.toUpperCase().match(/[A-Z0-9]+/g);
  return groups ? "%" + groups.join("%") + "%" : "";
}

export function sqlQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

// --- pasted batches ------------------------------------------------------------------------------

// One pasted line -> {listing, acres, apn}. Columns pasted from a spreadsheet are tab-separated
// (listing, acres, apn); "listing | acres | apn" works too, and a link may be followed by its acreage.
export function parseBatchLine(line) {
  const s = (line || "").trim();
  if (!s || s.startsWith("#")) return null;
  let cols = s.includes("\t") ? s.split("\t") : s.includes("|") ? s.split("|") : null;
  if (!cols) {
    const m = s.match(/^(https?:\/\/\S+)\s+(\d+(?:\.\d+)?)\s*(?:ac|acres?)?$/i);
    cols = m ? [m[1], m[2]] : [s];
  }
  cols = cols.map(c => c.trim());
  const acres = parseFloat((cols[1] || "").replace(/\s*(ac|acres?)$/i, ""));
  return { listing: cols[0], acres: acres > 0 ? acres : null, apn: cols[2] || null };
}

// --- compound-designer commands ------------------------------------------------------------------

// The scout_parcel.py command that finds the parcel (vacant lots need the listing acreage).
export function scoutCommand(text, acres) {
  const p = parseListing(text);
  const arg = p.url || text.trim();
  return 'python templates\\scout_parcel.py listing "' + arg + '"' +
    (acres ? " --acres " + acres : (p.vacant ? " --acres <listing acres>" : ""));
}

// The scout_parcel.py init command that starts a Blender parcel folder for a found parcel.
export function initCommand(rep, parsed) {
  const name = (streetCore(parsed && parsed.street || "") || "parcel").toLowerCase().replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  return "python templates\\scout_parcel.py init parcels\\" + (name || "parcel") + ' --layer "' + rep.layer +
    '" --id-field ' + rep.id_field + ' --id "' + rep.parcel_id + '"';
}
