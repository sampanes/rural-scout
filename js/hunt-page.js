// The hunt page: paste listings, scout them all, rank them against the criteria, export. The work is in
// hunt.js; this file wires the form and draws the table.
import { Scout, makeCache } from "./scout.js";
import { geocodeFirst, mapsReady } from "./gmaps.js";
import { DEFAULT_CRITERIA, extractListings, factsOf, huntCsv, rankHunt, reasons, runHunt, shortlistMarkdown,
  withDefaults } from "./hunt.js";
import { html } from "./view.js";

const $ = id => document.getElementById(id);
let storage = null;
try { storage = window.localStorage; } catch (e) { /* blocked */ }
const cache = makeCache(storage);
const googleReady = mapsReady();
const remember = (key, value) => { try { storage && storage.setItem("hunt|" + key, value); } catch (e) { /* blocked */ } };
const recall = key => { try { return (storage && storage.getItem("hunt|" + key)) || ""; } catch (e) { return ""; } };

const FIELDS = { acres_min: "c-acres-min", acres_max: "c-acres-max", price_max: "c-price-max",
  price_per_acre_max: "c-ppa-max" };

function readCriteria() {
  const c = {};
  for (const [k, id] of Object.entries(FIELDS)) {
    const v = $(id).value.trim();
    c[k] = v === "" ? null : parseFloat(v);
  }
  c.states = $("c-states").value.split(/[\s,]+/).filter(s => s);
  c.deal_breakers = $("c-breakers").value.split(",").map(s => s.trim()).filter(s => s);
  return withDefaults(c);
}

function fillCriteria(c) {
  for (const [k, id] of Object.entries(FIELDS)) $(id).value = c[k] ?? "";
  $("c-states").value = (c.states || []).join(", ");
  $("c-breakers").value = (c.deal_breakers || []).join(", ");
}

const money = v => (v == null ? "" : "$" + Math.round(v).toLocaleString("en-US"));
const hunt = { items: [], running: false, stop: false };

function table(items, criteria) {
  const ranked = rankHunt(items.filter(it => it.result), criteria);
  const waiting = items.filter(it => !it.result);
  return html`<table class="table batch">
    <thead><tr><th>#</th><th>Listing</th><th>Acres</th><th>Price</th><th>Per acre</th><th>Good</th><th>Check</th></tr></thead>
    <tbody>${ranked.map((it, k) => {
      const r = it.result;
      const f = factsOf(it);
      const [good, watch] = reasons(it);
      const name = (r.rep && r.rep.address) || r.parsed.query || it.listing;
      const why = r.rep ? watch : [r.error || (r.loc && r.loc.status === "ambiguous" ?
        `${r.loc.candidates.length} parcels could be it: add the acres or APN` : "no parcel matched")];
      return html`<tr>
        <td>${k + 1}</td>
        <td class="wrap-cell">${r.parsed.url ? html`<a href="${r.parsed.url}" target="_blank" rel="noopener">${name}</a>` : name}</td>
        <td>${f.acres ?? ""}</td><td>${money(f.price)}</td><td>${money(f.ppa)}</td>
        <td class="wrap-cell">${good.join("; ")}</td>
        <td class="wrap-cell">${why.length ? html`<ul class="flags compact">${why.map(w => html`<li class="flag ${r.rep ? "warn" : "bad"}">${w}</li>`)}</ul>` : html`<span class="flag good">none</span>`}</td>
      </tr>`;
    })}${waiting.map(it => html`<tr class="pending"><td></td><td class="wrap-cell">${it.listing}</td><td colspan="5">waiting</td></tr>`)}</tbody>
  </table>`;
}

function render() {
  const c = readCriteria();
  $("hunt-table").innerHTML = hunt.items.length ? table(hunt.items, c).toString() : "";
  const done = hunt.items.filter(it => it.result);
  if (done.length && !hunt.running) {
    $("hunt-md-text").value = shortlistMarkdown(hunt.items, { date: new Date().toISOString().slice(0, 10), criteria: c });
    $("hunt-md-wrap").hidden = false;
  }
}

function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function run() {
  if (hunt.running) return;
  const items = extractListings($("hunt-input").value);
  const status = $("hunt-status");
  if (!items.length) { status.textContent = "No listings found in that text."; return; }
  remember("input", $("hunt-input").value);
  remember("criteria", JSON.stringify(readCriteria()));
  hunt.items = items;
  hunt.running = true;
  hunt.stop = false;
  ["hunt-run", "hunt-csv", "hunt-md"].forEach(id => { $(id).disabled = true; });
  $("hunt-stop").disabled = false;
  $("hunt-md-wrap").hidden = true;
  status.classList.add("busy");
  const useGoogle = await googleReady;
  $("maps-note").hidden = useGoogle;
  let done = 0;
  status.textContent = `0 of ${items.length} scouted`;
  render();
  await runHunt(items, { geocode: p => geocodeFirst(p, useGoogle), scout: new Scout({ cache }), concurrency: 3,
    shouldStop: () => hunt.stop, onDone: () => { done++; status.textContent = `${done} of ${items.length} scouted`; render(); } });
  hunt.running = false;
  status.classList.remove("busy");
  const found = items.filter(it => it.result && it.result.rep).length;
  status.textContent = `${done} of ${items.length} scouted${hunt.stop ? " (stopped)" : ""}, ${found} parcels found, best first.`;
  $("hunt-run").disabled = false;
  $("hunt-stop").disabled = true;
  $("hunt-csv").disabled = $("hunt-md").disabled = !done;
  render();
}

function init() {
  let saved = {};
  try { saved = JSON.parse(recall("criteria") || "{}"); } catch (e) { /* ignore */ }
  fillCriteria(withDefaults(Object.assign({}, DEFAULT_CRITERIA, saved)));
  $("hunt-input").value = recall("input");
  $("hunt-run").addEventListener("click", run);
  $("hunt-stop").addEventListener("click", () => { hunt.stop = true; $("hunt-stop").disabled = true; });
  const stamp = () => new Date().toISOString().slice(0, 10);
  $("hunt-csv").addEventListener("click", () => download(`hunt-${stamp()}.csv`, huntCsv(hunt.items.filter(it => it.result), readCriteria()), "text/csv"));
  $("hunt-md").addEventListener("click", () => download(`shortlist-${stamp()}.md`, $("hunt-md-text").value, "text/markdown"));
  for (const id of [...Object.values(FIELDS), "c-states", "c-breakers"]) $(id).addEventListener("change", render);
}

init();
