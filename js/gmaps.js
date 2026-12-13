// Everything that needs the Google Maps script: geocoding, the drive time to the nearest town anchor,
// and the satellite map with the parcel, flood zones, and candidates drawn on it. When the script did not
// load (no key in a local copy), geocoding falls back to OpenStreetMap Nominatim and the rest is skipped.
import { geocodeQueries } from "./listing.js";

// How close the nearest anchors are -> how far from town. First rule that fits wins.
const TOWN_RULES = [
  { maxMinutes: 9, minResults: 5, status: "In a city" },
  { maxMinutes: 23, minResults: 5, status: "Near a city" },
  { maxMinutes: 39, minResults: 4, status: "Close to civilization" },
  { maxMinutes: 39, minResults: 2, status: "Outskirts of civilization" },
  { maxMinutes: Infinity, minResults: 0, status: "In the boonies" },
];

export const ANCHORS = { any: "anything", grocery_or_supermarket: "grocery store", school: "school",
  hospital: "hospital", airport: "airport" };

const hasMaps = () => typeof google !== "undefined" && google.maps && google.maps.Geocoder;

// Resolves true once the Maps script is ready, false if it never shows up.
export function mapsReady(timeoutMs = 8000) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const tick = () => {
      if (hasMaps()) resolve(true);
      else if (Date.now() - t0 > timeoutMs) resolve(false);
      else setTimeout(tick, 100);
    };
    tick();
  });
}

function precisionOf(place) {
  const has = t => (place.address_components || []).some(c => c.types.includes(t));
  if (has("street_number")) return "address";
  if (has("route")) return "street";
  if (has("locality")) return "city";
  if (has("postal_code")) return "ZIP";
  return "area";
}

function component(place, type, short) {
  const c = (place.address_components || []).find(c => c.types.includes(type));
  return c ? (short ? c.short_name : c.long_name) : "";
}

async function googleGeocode(q) {
  try {
    const res = await new google.maps.Geocoder().geocode({ address: q, componentRestrictions: { country: "US" } });
    return (res.results || [])[0] || null;
  } catch (e) {
    return null; // ZERO_RESULTS rejects
  }
}

let lastNominatim = 0;
async function nominatimGeocode(q) {
  const wait = 1100 - (Date.now() - lastNominatim); // at most one request per second, as its policy asks
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastNominatim = Date.now();
  const params = new URLSearchParams({ q, format: "json", limit: 1, countrycodes: "us", addressdetails: 1 });
  const res = await fetch("https://nominatim.openstreetmap.org/search?" + params);
  return ((await res.json()) || [])[0] || null;
}

function fromNominatim(hit) {
  const a = hit.address || {};
  return { lat: parseFloat(hit.lat), lon: parseFloat(hit.lon), address: hit.display_name,
    city: a.city || a.town || a.village || a.county || "", state: a.state || "",
    precision: a.house_number ? "address" : a.road ? "street" : a.city || a.town || a.village ? "city" : "area" };
}

// Say when the pin is not the property itself.
function withComment(out, parsed) {
  if (out.precision === "street" && parsed.vacant) {
    out.comment = "Vacant land (no street number): the pin is on the street, not the lot.";
  } else if (out.precision !== "address" && out.precision !== "street") {
    out.comment = `Street not found: the pin is the ${out.precision} center, so distances are approximate.`;
  }
  return out;
}

// Try each geocoder query in turn (full line, without the ZIP, city, ZIP). Returns {lat, lon, address,
// city, state (full name), precision, comment} where comment says when the pin is not the property itself.
export async function geocodeFirst(parsed, useGoogle) {
  for (const { q } of geocodeQueries(parsed)) {
    let out = null;
    if (useGoogle) {
      const place = await googleGeocode(q);
      if (place) {
        out = { lat: place.geometry.location.lat(), lon: place.geometry.location.lng(), address: place.formatted_address,
          city: component(place, "locality") || component(place, "administrative_area_level_2"),
          state: component(place, "administrative_area_level_1"), precision: precisionOf(place) };
      }
    } else {
      const hit = await nominatimGeocode(q);
      if (hit) out = fromNominatim(hit);
    }
    if (out) return withComment(out, parsed);
  }
  return null;
}

// The same Nominatim fallback for scripts (tools/hunt.mjs): its own fetch and headers (Nominatim asks
// scripts for an identifying User-Agent), one request at a time at most once a second, and the same
// result shape as geocodeFirst. Returns geocode(parsed).
export function nominatimGeocoder({ fetchFn = globalThis.fetch, headers = {}, gapMs = 1100,
  base = "https://nominatim.openstreetmap.org/search" } = {}) {
  let last = 0, chain = Promise.resolve();
  const lookup = q => {
    const run = chain.then(async () => {
      const wait = gapMs - (Date.now() - last);
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      last = Date.now();
      const params = new URLSearchParams({ q, format: "json", limit: 1, countrycodes: "us", addressdetails: 1 });
      const res = await fetchFn(base + "?" + params, { headers });
      if (!res.ok) throw new Error(`nominatim: HTTP ${res.status}`);
      return ((await res.json()) || [])[0] || null;
    });
    chain = run.catch(() => null);
    return run;
  };
  return async parsed => {
    for (const { q } of geocodeQueries(parsed)) {
      const hit = await lookup(q);
      if (hit) return withComment(fromNominatim(hit), parsed);
    }
    return null;
  };
}

// Drive time from a point to the nearest of up to five anchors of a type, and what that says about how far
// from town it is. Null when Google is not loaded; {error} when the search fails.
export async function townCheck(lat, lon, type) {
  if (!hasMaps()) return null;
  const origin = new google.maps.LatLng(lat, lon);
  const service = new google.maps.places.PlacesService(document.createElement("div"));
  const request = { location: origin, radius: 50000 };
  if (type !== "any") request.type = type;
  const places = await new Promise(resolve => service.nearbySearch(request, (res, status) =>
    resolve(status === "OK" ? res : [])));
  if (!places.length) return { error: "Nothing of that kind within 50 km." };
  const top = places.slice(0, 5);
  let matrix;
  try {
    matrix = await new google.maps.DistanceMatrixService().getDistanceMatrix({ origins: [origin],
      destinations: top.map(p => p.geometry.location), travelMode: google.maps.TravelMode.DRIVING });
  } catch (e) {
    return { error: "Drive times failed." };
  }
  const times = matrix.rows[0].elements.map((e, i) => ({ minutes: e.status === "OK" ? e.duration.value / 60 : Infinity,
    text: e.status === "OK" ? e.duration.text : "n/a", place: top[i] })).sort((a, b) => a.minutes - b.minutes);
  const valid = times.filter(t => t.minutes < Infinity).length;
  const best = times[0];
  const rule = TOWN_RULES.find(r => best.minutes <= r.maxMinutes && valid >= r.minResults);
  const loc = best.place.geometry.location;
  return { minutes: Math.round(best.minutes), text: best.text, name: best.place.name || "unknown",
    vicinity: best.place.vicinity || "", status: rule ? rule.status : "unknown", type,
    to: [loc.lat(), loc.lng()] };
}

const ringPaths = rings => rings.map(r => r.map(([lng, lat]) => ({ lat, lng })));

// Draw a satellite map: the pin, the parcel outline, flood zones, the nearest stream, and candidate
// parcels (clicking one calls onPick(candidate)). Returns false when Google is not loaded.
export function drawMap(el, { pin, rep, candidates, onPick }) {
  if (!hasMaps()) return false;
  const map = new google.maps.Map(el, { mapTypeId: "hybrid", tilt: 0, streetViewControl: false,
    fullscreenControl: true, mapTypeControl: true, center: pin ? { lat: pin[0], lng: pin[1] } : undefined, zoom: 16 });
  const bounds = new google.maps.LatLngBounds();
  const extend = rings => rings.forEach(r => r.forEach(([lng, lat]) => bounds.extend({ lat, lng })));
  if (rep) {
    for (const f of rep.geometry.flood) {
      new google.maps.Polygon({ map, paths: ringPaths(f.rings), strokeWeight: 1, clickable: false,
        strokeColor: f.floodway ? "#dc2626" : f.sfha ? "#2563eb" : "#a3a3a3",
        fillColor: f.floodway ? "#dc2626" : f.sfha ? "#2563eb" : "#a3a3a3",
        fillOpacity: f.floodway ? 0.4 : f.sfha ? 0.3 : 0.12 });
    }
    if (rep.geometry.stream) {
      new google.maps.Polyline({ map, path: rep.geometry.stream.map(([lng, lat]) => ({ lat, lng })),
        strokeColor: "#38bdf8", strokeWeight: 3, clickable: false });
    }
    new google.maps.Polygon({ map, paths: ringPaths(rep.geometry.parcel), strokeColor: "#facc15", strokeWeight: 3,
      fillOpacity: 0, clickable: false });
    extend(rep.geometry.parcel);
  }
  (candidates || []).forEach((c, k) => {
    const poly = new google.maps.Polygon({ map, paths: ringPaths(c.rings), strokeColor: "#fb923c", strokeWeight: 2,
      fillColor: "#fb923c", fillOpacity: 0.15 });
    if (onPick) poly.addListener("click", () => onPick(c));
    new google.maps.Marker({ map, position: { lat: c.lat, lng: c.lon }, label: String(k + 1), clickable: false });
    extend(c.rings);
  });
  if (pin) {
    new google.maps.Marker({ map, position: { lat: pin[0], lng: pin[1] }, title: "Geocoded pin" });
    if (!rep && !(candidates || []).length) bounds.extend({ lat: pin[0], lng: pin[1] });
  }
  if (!bounds.isEmpty()) {
    map.fitBounds(bounds, 40);
    google.maps.event.addListenerOnce(map, "idle", () => { if (map.getZoom() > 19) map.setZoom(19); });
  }
  return true;
}
