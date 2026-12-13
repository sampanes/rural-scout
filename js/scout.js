// Find the parcel behind a listing and report the facts that decide whether it is worth a closer look:
// size, terrain and grade, which way it faces, lidar, flood zones, streams, road access, and zoning.
// A browser port of compound-designer's templates/scout_parcel.py (locate + report), talking to the same
// public services, all of which allow calls from a web page. The one swap: the county comes from the FCC
// area API, because the Census geocoder does not allow browser calls. Parcel queries request only the ID
// and situs-address fields, never owner names.
import * as G from "./geo.js";
import { apnLike, apnTailMatch, apnVariants, sameStreet, sqlQuote, streetCore } from "./listing.js";

const AGOL_SEARCH = "https://www.arcgis.com/sharing/rest/search";
const FCC_AREA = "https://geo.fcc.gov/api/census/area";
const DEM = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer";
const NHD_FLOWLINES = "https://hydro.nationalmap.gov/arcgis/rest/services/nhd/MapServer/6/query";
// Counties from Census TIGERweb: the fallback when the FCC area lookup does not answer
const TIGER_COUNTIES = "https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer/1/query";
const TIGER = id => `https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Transportation/MapServer/${id}/query`;
const TIGER_LAYERS = [2, 6, 8]; // primary, secondary, local roads
const FLOOD_LAYERS = [
  "https://services5.arcgis.com/7weheFjxuNkGGiZi/arcgis/rest/services/USA_Flood_Hazard_Areas_view/FeatureServer/0/query",
  "https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/28/query"];

export class ScoutError extends Error {}

// A cache in memory, or in localStorage when the page has it. Lookups (counties, discovered county
// layers) are reused across listings and visits; losing them only costs time.
export function makeCache(storage, prefix = "scout|") {
  const mem = new Map();
  return {
    get(key) {
      if (mem.has(key)) return mem.get(key);
      try {
        const v = storage && storage.getItem(prefix + key);
        if (v != null) { const out = JSON.parse(v); mem.set(key, out); return out; }
      } catch (e) { /* private window or blocked storage */ }
      return undefined;
    },
    put(key, value) {
      mem.set(key, value);
      try { if (storage) storage.setItem(prefix + key, JSON.stringify(value)); } catch (e) { /* full or blocked */ }
      return value;
    },
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export class Scout {
  // fetchFn: window.fetch or a stand-in for tests. onStep(text): progress messages.
  constructor({ fetchFn = globalThis.fetch.bind(globalThis), cache = makeCache(null), onStep = () => {} } = {}) {
    this.fetch = fetchFn;
    this.cache = cache;
    this.onStep = onStep;
    this.inflight = new Map();
  }

  // GET (or POST for long geometries) and parse JSON. Retries network errors and 5xx with backoff; an
  // ArcGIS {"error": ...} reply raises ScoutError.
  async httpJson(url, params, { post = false, tries = 3, timeoutMs = 90000 } = {}) {
    const body = new URLSearchParams(params).toString();
    let last;
    for (let k = 0; k < tries; k++) {
      const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
      try {
        const res = post
          ? await this.fetch(url, { method: "POST", body, signal: ctl && ctl.signal,
            headers: { "Content-Type": "application/x-www-form-urlencoded" } })
          : await this.fetch(url + "?" + body, { signal: ctl && ctl.signal });
        if (!res.ok) {
          last = new ScoutError(`${host(url)}: HTTP ${res.status}`);
          if (res.status < 500) break;
        } else {
          let out;
          try { out = await res.json(); } catch (e) { throw new ScoutError(`${host(url)}: reply is not JSON`); }
          if (out && typeof out === "object" && out.error) {
            throw new ScoutError(`${host(url)}: ${out.error.message || JSON.stringify(out.error)}`);
          }
          return out;
        }
      } catch (e) {
        if (e instanceof ScoutError) throw e;
        last = new ScoutError(`${host(url)}: ${e.name === "AbortError" ? "timed out" : e.message}`);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (k + 1 < tries) await sleep(1000 * 2 ** k);
    }
    throw last;
  }

  // Run fn once per key at a time, so parallel listings in one county share a layer search.
  once(key, fn) {
    if (!this.inflight.has(key)) {
      this.inflight.set(key, fn().finally(() => this.inflight.delete(key)));
    }
    return this.inflight.get(key);
  }

  // --- where is it -------------------------------------------------------------------------------

  // [county name, state FIPS, county GEOID] for a point.
  async countyAt(lat, lon) {
    const key = `county|${lat.toFixed(3)},${lon.toFixed(3)}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    return this.once(key, async () => {
      let c = null;
      try {
        const res = await this.httpJson(FCC_AREA, { lat, lon, censusYear: 2020, format: "json" });
        const r = (res.results || [])[0];
        if (r) c = [r.county_name, r.state_fips, r.county_fips];
      } catch (e) { /* the FCC lookup can be down; TIGERweb has the same counties */ }
      if (!c) {
        const res = await this.httpJson(TIGER_COUNTIES, { geometry: `${lon},${lat}`, geometryType: "esriGeometryPoint",
          inSR: 4326, spatialRel: "esriSpatialRelIntersects", outFields: "NAME,STATE,COUNTY", returnGeometry: "false",
          f: "json" });
        const a = ((res.features || [])[0] || {}).attributes;
        if (a) c = [a.NAME, a.STATE, a.STATE + a.COUNTY];
      }
      if (!c) throw new ScoutError(`no county at ${lat.toFixed(5)}, ${lon.toFixed(5)}`);
      return this.cache.put(key, c);
    });
  }

  // Counties at the point and at eight points km away, the point's own county first.
  async countiesNear(lat, lon, km = 12) {
    const [kx, ky] = G.mPerDeg(lat);
    const dirs = [[0, 1], [0.7, 0.7], [1, 0], [0.7, -0.7], [0, -1], [-0.7, -0.7], [-1, 0], [-0.7, 0.7]];
    const pts = [[lat, lon], ...dirs.map(([dx, dy]) => [lat + km * 1000 * dy / ky, lon + km * 1000 * dx / kx])];
    const got = await Promise.all(pts.map(p => this.countyAt(...p).catch(() => null)));
    const out = [];
    for (const c of got) if (c && !out.some(o => o[2] === c[2])) out.push(c);
    return out;
  }

  // [[layer url, layer info]] for a layer URL, or for every polygon layer under a service root.
  async polygonLayers(url) {
    url = url.replace(/\/+$/, "");
    const info = await this.httpJson(url, { f: "json" });
    if (info.fields) return [[url, info]];
    const subs = await Promise.all((info.layers || [])
      .filter(l => l.geometryType == null || l.geometryType === "esriGeometryPolygon")
      .map(l => this.httpJson(`${url}/${l.id}`, { f: "json" }).then(s => [`${url}/${l.id}`, s]).catch(() => null)));
    const out = subs.filter(s => s && s[1].geometryType === "esriGeometryPolygon");
    if (!out.length) throw new ScoutError(`${url} has no polygon layer`);
    return out;
  }

  async sampleAttrs(url, fields) {
    try {
      const res = await this.httpJson(url + "/query", { where: "1=1", outFields: fields.join(","),
        returnGeometry: "false", resultRecordCount: 1, f: "json" });
      return ((res.features || [])[0] || {}).attributes || {};
    } catch (e) {
      return {};
    }
  }

  // A parcel layer given by hand: {url, id_field, addr_field}, guessing the fields it was not given.
  async givenLayer(url, idField) {
    const [[u, info]] = await this.polygonLayers(url);
    const fields = info.fields || [];
    const names = fields.map(f => f.name);
    const cands = names.filter(n => G.ID_NAME.test(n) || G.ADDR_NAME.test(n));
    const [gid, addr] = G.guessFields(fields, cands.length ? await this.sampleAttrs(u, cands) : {});
    const idf = idField || gid;
    if (!names.includes(idf)) throw new ScoutError(`${idf} is not a field of ${u} (fields: ${names.join(", ")})`);
    return { url: u, id_field: idf, addr_field: addr };
  }

  // The parcel (or zoning) layer for a county [name, state FIPS, GEOID]: cached, else the best-ranked
  // ArcGIS Online hit, with runners-up kept as alternates. Null when nothing fits.
  async findLayer(county, kind = "parcels") {
    const key = `layer|${kind}|${county[2]}`;
    const hit = this.cache.get(key);
    if (hit !== undefined) return Object.keys(hit).length ? hit : null;
    return this.once(key, async () => {
      const name = county[0];
      this.onStep(`Looking for the ${name} ${kind} layer`);
      const res = await this.httpJson(AGOL_SEARCH, {
        q: `"${name.replace(" County", "")}" ${kind} type:"Feature Service"`, num: 20, f: "json" });
      const items = (res.results || []).slice(0, 12).filter(i => i.url);
      const found = (await Promise.all(items.map(async item => {
        let subs;
        try { subs = await this.polygonLayers(item.url); } catch (e) { return null; }
        let cand, score;
        if (kind === "parcels") {
          const [url, info] = subs[0];
          const fields = info.fields || [];
          const names = fields.filter(f => G.ID_NAME.test(f.name) || G.ADDR_NAME.test(f.name)).map(f => f.name);
          const [idf, addr] = G.guessFields(fields, names.length ? await this.sampleAttrs(url, names) : {});
          score = G.rankLayer(item.title, item.owner || "", name, idf != null, addr != null);
          cand = { url, id_field: idf, addr_field: addr };
        } else {
          const layers = subs.map(([u, i]) => ({ url: u, fields: (i.fields || []).map(f => f.name)
            .filter(n => n.toUpperCase().includes("ZON")) })).filter(l => l.fields.length);
          score = G.rankLayer(item.title, item.owner || "", name, layers.length > 0, true, kind);
          cand = { url: layers.length ? layers[0].url : subs[0][0], layers };
        }
        return Object.assign(cand, { title: item.title, owner: item.owner || "", score });
      }))).filter(c => c && c.score >= 3).sort((a, b) => b.score - a.score);
      if (!found.length) { this.cache.put(key, {}); return null; }
      // copies of a county's parcels are often partial or stale, so keep runners-up to fall back on
      return this.cache.put(key, Object.assign({}, found[0], { alternates: found.slice(1, 4) }));
    });
  }

  // --- parcels -----------------------------------------------------------------------------------

  // Features (attributes + lon/lat rings) for a where clause, paging through big results.
  async queryParcels(layer, where, extra = {}, page = 1000, maxPages = 5) {
    const out = [];
    const fields = [layer.id_field, layer.addr_field].filter(f => f).join(",");
    for (let k = 0; k < maxPages; k++) {
      const res = await this.httpJson(layer.url + "/query", Object.assign({ where, outFields: fields,
        returnGeometry: "true", outSR: 4326, geometryPrecision: 7, resultOffset: k * page, resultRecordCount: page,
        f: "json" }, extra), { post: true });
      out.push(...(res.features || []).filter(f => f.geometry && f.geometry.rings));
      if (!res.exceededTransferLimit) break;
    }
    return out;
  }

  async byApn(layer, apn) {
    for (const v of apnVariants(apn)) {
      const feats = await this.queryParcels(layer, `${layer.id_field} = ${sqlQuote(v)}`);
      if (feats.length) return feats;
    }
    const pat = apnLike(apn);
    return pat ? this.queryParcels(layer, `UPPER(${layer.id_field}) LIKE ${sqlQuote(pat)}`) : [];
  }

  candidate(feat, layer, ref) {
    const { info } = G.parcelShape(feat.geometry.rings);
    const a = feat.attributes || {};
    const c = { id: String(a[layer.id_field]), acres: info.acres,
      address: layer.addr_field ? String(a[layer.addr_field] || "").trim() : "",
      lat: info.center_lat, lon: info.center_lon, rings: feat.geometry.rings };
    if (ref) {
      const [kx, ky] = G.mPerDeg(ref[0]);
      c.dist_m = Math.round(Math.hypot((c.lon - ref[1]) * kx, (c.lat - ref[0]) * ky));
    }
    return c;
  }

  // Parcels whose situs address names the street; the suffix narrows it when that leaves any.
  async streetHits(layer, street) {
    const addr = layer.addr_field, core = streetCore(street);
    if (!core || !addr) return [];
    const feats = await this.queryParcels(layer, `UPPER(${addr}) LIKE ${sqlQuote("%" + core + "%")}`);
    const same = feats.filter(f => sameStreet(f.attributes[addr] || "", street));
    return same.length ? same : feats;
  }

  // Find the county, its parcel layer, and the parcel for a parsed listing near point [lat, lon].
  // Returns {county, layer, status ('found', 'ambiguous', 'not_found'), candidates (best first), ...}.
  async locate(parsed, { point, acres, apn, layer, radiusM = 1500 } = {}) {
    const out = { candidates: [] };
    const pt = point || null;
    if (!pt && !layer) throw new ScoutError(`could not place "${parsed.query}"`);
    const street = parsed.street || "";
    const tried = [];
    let streetFeats = [];
    const num = (parsed.streetNumber || "").toUpperCase();
    if (!layer) {
      // A street name can repeat across counties, so with a street number, a county whose parcels have
      // the street but not the number is only a fallback.
      let fallback = null;
      this.onStep("Finding the county");
      for (const county of await this.countiesNear(...pt)) {
        const lay = await this.findLayer(county);
        tried.push(county[0] + (lay && lay.id_field ? "" : " (no parcel layer)"));
        if (!lay || !lay.id_field) continue;
        if (!layer) { layer = lay; out.county = county; }
        if (apn) {
          this.onStep(`Looking up APN ${apn} in ${county[0]}`);
          if ((await this.byApn(lay, apn)).length) { layer = lay; out.county = county; break; }
          continue;
        }
        this.onStep(`Looking for ${street || "the street"} in ${county[0]} parcels`);
        for (const alt of [lay, ...(lay.alternates || []).filter(a => a.id_field)]) {
          let hits = [];
          try { hits = await this.streetHits(alt, street); } catch (e) { continue; }
          if (hits.length && num && !exactNumber(hits, alt, num).length) {
            fallback = fallback || [alt, county, hits];
          } else if (hits.length) {
            layer = alt; out.county = county; streetFeats = hits; break;
          }
        }
        if (streetFeats.length) break;
      }
      if (!streetFeats.length && fallback) [layer, out.county, streetFeats] = fallback;
      if (!layer) throw new ScoutError(`no parcel layer found for ${tried.join(", ") || "this place"}`);
    } else {
      if (pt) out.county = await this.countyAt(...pt).catch(() => null);
      streetFeats = apn ? [] : await this.streetHits(layer, street);
    }
    out.layer = layer;
    out.counties_tried = tried;
    if (apn) {
      const feats = await this.byApn(layer, apn);
      out.candidates = feats.map(f => this.candidate(f, layer, pt));
      out.status = feats.length === 1 ? "found" : feats.length ? "ambiguous" : "not_found";
      out.matched_by = "apn";
      return out;
    }
    if (num && streetFeats.length) {
      const exact = exactNumber(streetFeats, layer, num);
      if (exact.length) {
        out.candidates = exact.map(f => this.candidate(f, layer, pt));
        out.status = exact.length === 1 ? "found" : "ambiguous";
        out.matched_by = "address";
        return out;
      }
    }
    // vacant land or no exact number: parcels near the street by acreage. Without the street in the parcel
    // data the search center is only a geocoded point, so nothing found that way is "found".
    let ref, lats, lons;
    if (streetFeats.length) {
      const cs = streetFeats.map(f => this.candidate(f, layer));
      lats = cs.map(c => c.lat);
      lons = cs.map(c => c.lon);
      ref = [lats.reduce((s, v) => s + v, 0) / cs.length, lons.reduce((s, v) => s + v, 0) / cs.length];
    } else if (pt) {
      [ref, lats, lons] = [pt, [pt[0]], [pt[1]]];
      out.note = `street "${streetCore(street)}" is not in the parcel data of ` +
        `${tried.join(", ") || (out.county || ["the given layer"])[0]}; candidates are by acreage near a geocoded point`;
    } else {
      out.status = "not_found";
      return out;
    }
    out.search_center = [ref[0], ref[1]];
    if (!acres) {
      out.candidates = G.rankCandidates(streetFeats.map(f => this.candidate(f, layer, ref)), null, parsed.streetNumber);
      out.status = out.candidates.length ? "ambiguous" : "not_found";
      out.matched_by = "street (give the acres or the APN to pick one)";
      return out;
    }
    this.onStep(`Looking for ${acres} ac parcels nearby`);
    const [kx, ky] = G.mPerDeg(ref[0]);
    const box = [Math.min(...lons) - radiusM / kx, Math.min(...lats) - radiusM / ky,
      Math.max(...lons) + radiusM / kx, Math.max(...lats) + radiusM / ky];
    const feats = await this.queryParcels(layer, "1=1", { geometry: box.map(v => v.toFixed(6)).join(","),
      geometryType: "esriGeometryEnvelope", inSR: 4326, spatialRel: "esriSpatialRelIntersects" });
    const cands = G.rankCandidates(feats.map(f => this.candidate(f, layer, ref)), acres, num);
    out.candidates = cands;
    out.matched_by = `acreage within ${radiusM} m of ${streetFeats.length ? "the street" : "a geocoded point"}`;
    if (!cands.length) {
      out.status = "not_found";
    } else if (streetFeats.length && (cands.length === 1 ||
        (apnTailMatch(cands[0].id, num) && !apnTailMatch(cands[1].id, num)) ||
        Math.abs(cands[1].acres - acres) > 2 * Math.abs(cands[0].acres - acres) + 0.01 * acres)) {
      out.status = "found";
      if (apnTailMatch(cands[0].id, num)) out.matched_by += "; the listing number is the tail of the APN";
    } else {
      out.status = "ambiguous";
    }
    return out;
  }

  // --- report ------------------------------------------------------------------------------------

  // Everything worth knowing about one parcel. Each section has a status, so one flaky service never
  // sinks the rest. The sections run in parallel. rep.geometry holds rings for drawing a map.
  async report(layer, parcelId, { zoningLayer } = {}) {
    this.onStep(`Fetching parcel ${parcelId}`);
    const feats = await this.byApn(layer, parcelId);
    if (!feats.length) throw new ScoutError(`no parcel ${layer.id_field} = "${parcelId}" in ${layer.url}`);
    const rings = feats.flatMap(f => f.geometry.rings);
    const { loc, main, info } = G.parcelShape(rings);
    const a0 = feats[0].attributes || {};
    const rep = { parcel_id: String(a0[layer.id_field]), layer: layer.url, id_field: layer.id_field, shape: info,
      address: layer.addr_field ? String(a0[layer.addr_field] || "").trim() : "",
      geometry: { parcel: rings, flood: [] } };
    const poly = JSON.stringify({ rings, spatialReference: { wkid: 4326 } });
    const grid = G.sampleGrid(loc, main);
    const box = G.bboxLonLat(loc, main, 300);
    const env = { geometry: box.map(v => v.toFixed(6)).join(","), geometryType: "esriGeometryEnvelope", inSR: 4326,
      spatialRel: "esriSpatialRelIntersects", returnGeometry: "true", outSR: 4326, f: "json" };
    this.onStep("Terrain, flood zones, streams, roads, zoning");

    const county = this.countyAt(info.center_lat, info.center_lon).catch(() => null);

    const terrain = this.httpJson(DEM + "/getSamples", {
      geometry: JSON.stringify({ points: grid.pts, spatialReference: { wkid: 4326 } }),
      geometryType: "esriGeometryMultipoint", returnFirstValueOnly: "true",
      interpolation: "RSP_BilinearInterpolation", f: "json" }, { post: true }).then(res => {
      const z = new Array(grid.pts.length).fill(null);
      for (const s of res.samples || []) {
        const v = parseFloat(s.value);
        if (!Number.isNaN(v) && v > -1000) z[parseInt(s.locationId, 10)] = v;
      }
      return G.terrainStats(z, grid, main);
    }).catch(() => null);

    const lidar = this.httpJson(DEM + "/identify", {
      geometry: JSON.stringify({ x: info.center_lon, y: info.center_lat, spatialReference: { wkid: 4326 } }),
      geometryType: "esriGeometryPoint", returnCatalogItems: "true", returnGeometry: "false", f: "json" })
      .then(res => [...new Set(((res.catalogItems || {}).features || [])
        .filter(i => (i.attributes.LowPS ?? 99) <= 1 && i.attributes.Name).map(i => i.attributes.Name))].sort())
      .catch(() => null);

    const flood = (async () => {
      for (const url of FLOOD_LAYERS) {
        let res;
        try {
          res = await this.httpJson(url, { geometry: poly, geometryType: "esriGeometryPolygon", inSR: 4326,
            spatialRel: "esriSpatialRelIntersects", outFields: "FLD_ZONE,ZONE_SUBTY,SFHA_TF", returnGeometry: "true",
            outSR: 4326, maxAllowableOffset: 0.00002, geometryPrecision: 6, f: "json" }, { post: true, tries: 2 });
        } catch (e) {
          continue;
        }
        const ff = (res.features || []).filter(f => f.geometry && f.geometry.rings);
        const shares = G.shareInside(ff.map(f => f.geometry.rings), loc, grid, main);
        const zones = {};
        let sfha = 0, fway = 0;
        ff.forEach((f, k) => {
          const a = f.attributes, s = shares[k];
          const sub = a.ZONE_SUBTY || "";
          const name = (a.FLD_ZONE || "?") + (sub ? ` (${sub.toLowerCase()})` : "");
          zones[name] = (zones[name] || 0) + s;
          if (a.SFHA_TF === "T") sfha += s;
          if (sub.toUpperCase().includes("FLOODWAY")) fway += s;
          rep.geometry.flood.push({ rings: f.geometry.rings, zone: a.FLD_ZONE || "?", sfha: a.SFHA_TF === "T",
            floodway: sub.toUpperCase().includes("FLOODWAY") });
        });
        const pct = {};
        for (const k of Object.keys(zones).sort()) if (zones[k] > 0) pct[k] = Math.max(1, Math.round(100 * zones[k]));
        return { status: "ok", source: host(url), zones_pct: pct, pct_sfha: Math.round(100 * Math.min(sfha, 1)),
          pct_floodway: Math.round(100 * Math.min(fway, 1)),
          note: ff.length ? "" : "no mapped flood zone here (possibly unstudied; check the FIRM panel)" };
      }
      return { status: "unverified" };
    })();

    const streams = this.httpJson(NHD_FLOWLINES, Object.assign({ outFields: "gnis_name,fcode" }, env)).then(res => {
      let best = null, named = null;
      for (const f of res.features || []) {
        for (const path of f.geometry.paths || []) {
          const d = G.minDist(loc.ring(path), main);
          const item = [d, f.attributes.gnis_name || "", G.streamKind(f.attributes.fcode), path];
          if (!best || d < best[0]) best = item;
          if (item[1] && (!named || d < named[0])) named = item;
        }
      }
      if (best) rep.geometry.stream = best[3];
      return { status: "ok", nearest_m: best ? Math.round(best[0]) : null, nearest_name: best ? best[1] : "",
        nearest_kind: best ? best[2] : "", nearest_named: named ? named[1] : "",
        nearest_named_m: named ? Math.round(named[0]) : null };
    }).catch(() => ({ status: "unverified" }));

    const roads = Promise.all(TIGER_LAYERS.map(id => this.httpJson(TIGER(id), Object.assign({ outFields: "NAME,MTFCC" }, env))))
      .then(all => {
        let best = null;
        for (const res of all) {
          for (const f of res.features || []) {
            for (const path of f.geometry.paths || []) {
              const d = G.minDist(loc.ring(path), main);
              if (!best || d < best[0]) best = [d, f.attributes.NAME || "(unnamed)", f.attributes.MTFCC || ""];
            }
          }
        }
        return { status: "ok", nearest_m: best ? Math.round(best[0]) : null, nearest_name: best ? best[1] : "",
          mtfcc: best ? best[2] : "" };
      }).catch(() => ({ status: "unverified" }));

    const zoning = (async () => {
      const c = await county;
      const zl = zoningLayer || (c ? await this.findLayer(c, "zoning").catch(() => null) : null);
      if (!zl) return { status: "no layer" };
      try {
        let vals = [], used = zl.url;
        for (const lay of (zl.layers && zl.layers.length ? zl.layers : [{ url: zl.url, fields: ["*"] }])) {
          const res = await this.httpJson(lay.url + "/query", { geometry: poly, geometryType: "esriGeometryPolygon",
            inSR: 4326, spatialRel: "esriSpatialRelIntersects", outFields: (lay.fields.length ? lay.fields : ["*"]).join(","),
            returnGeometry: "false", f: "json" }, { post: true });
          vals = [...new Set((res.features || []).map(f => Object.values(f.attributes)
            .filter(v => v != null && v !== "" && v !== " ").join(" ")))].sort();
          if (vals.length) { used = lay.url; break; }
        }
        return { status: "ok", values: vals, layer: used };
      } catch (e) {
        return { status: "unverified" };
      }
    })();

    [rep.county, rep.terrain, rep.lidar, rep.flood, rep.streams, rep.roads, rep.zoning] =
      await Promise.all([county, terrain, lidar, flood, streams, roads, zoning]);
    rep.flags = G.flags(rep);
    return rep;
  }

  // Ground elevation in meters at a point (3DEP), or null.
  async elevationAt(lat, lon) {
    try {
      const res = await this.httpJson(DEM + "/identify", {
        geometry: JSON.stringify({ x: lon, y: lat, spatialReference: { wkid: 4326 } }),
        geometryType: "esriGeometryPoint", returnGeometry: "false", returnCatalogItems: "false", f: "json" });
      const v = parseFloat(res.value);
      return Number.isNaN(v) ? null : v;
    } catch (e) {
      return null;
    }
  }
}

// The features whose situs address starts with the street number.
function exactNumber(feats, layer, num) {
  return feats.filter(f => String(f.attributes[layer.addr_field] || "").trim().toUpperCase().split(" ")[0] === num);
}

function host(url) {
  try { return new URL(url).hostname; } catch (e) { return url; }
}
