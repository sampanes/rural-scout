// Faked public services for the scout tests: the same synthetic county as compound-designer's
// tests/test_scout_parcel.py. A street of addressed parcels and a vacant 3 ac lot, a creek across the lot,
// a road along its north edge, a flood zone over its southern half, and a zoning service whose first
// layer is empty. No network. Shared by scout.test.js and hunt.test.js.
import { Local } from "../js/geo.js";

export const LAT0 = 39.5, LON0 = -105.5;
export const LOC = new Local(LON0, LAT0);
export const PARCELS = "https://gis.example.com/arcgis/rest/services/Example_Parcels/FeatureServer";
export const PARTIAL = "https://gis.example.com/arcgis/rest/services/Example_Parcels_Partial/FeatureServer";
export const ZONING = "https://gis.example.com/arcgis/rest/services/Example_Zoning/FeatureServer";
export const VACANT = "https://www.zillow.com/homedetails/000-Quiet-Hawk-Trl-%23--Anytown-CO-80000/1_zpid/?utm_source=txt";

export const side = ac => Math.sqrt(ac * 4046.8564);
export function square(cx, cy, w, h) {
  const [x0, y0, x1, y1] = [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
  return [[x0, y0], [x0, y1], [x1, y1], [x1, y0], [x0, y0]].map(([x, y]) => LOC.lonlat(x, y));
}

// the street runs east-west at y = 0; the vacant target lot (3.0 ac) sits south of it
export const LOTS = [
  { APN: "123-45-011", SITUS_ADDR: "11 QUIET HAWK TRL", ring: square(-300, 40, 60, 60) },
  { APN: "123-45-012", SITUS_ADDR: "12 QUIET HAWK TRL", ring: square(-200, 40, 70, 70) },
  { APN: "123-45-067", SITUS_ADDR: " ", ring: square(0, -side(3) / 2, side(3), side(3)) },
  { APN: "123-45-090", SITUS_ADDR: null, ring: square(900, -900, side(3.6), side(3.6)) },
  { APN: "123-99-001", SITUS_ADDR: "5 QUIET HAWK RD", ring: square(5000, 5000, 50, 50) },
];
const feature = l => ({ attributes: { APN: l.APN, SITUS_ADDR: l.SITUS_ADDR }, geometry: { rings: [l.ring] } });

export function services() {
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
    if (base.includes("State_County")) return { features: [{ attributes: { NAME: "Example County", STATE: "08", COUNTY: "999" } }] };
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
    if (q.geometryType === "esriGeometryPoint") { // the lots whose box holds the point
      const [x, y] = q.geometry.split(",").map(Number);
      const inside = r => Math.min(...r.map(p => p[0])) <= x && x <= Math.max(...r.map(p => p[0])) &&
        Math.min(...r.map(p => p[1])) <= y && y <= Math.max(...r.map(p => p[1]));
      return { features: lots.filter(l => inside(l.ring)).map(feature) };
    }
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

