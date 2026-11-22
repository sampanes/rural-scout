// The page: one listing at a time, or a pasted batch. Wires the form, the scout, Google Maps, and the
// Sheet together; everything it shows comes from view.js.
import { parseBatchLine, parseListing } from "./listing.js";
import { Scout, ScoutError, makeCache } from "./scout.js";
import { ANCHORS, drawMap, geocodeFirst, mapsReady, townCheck } from "./gmaps.js";
import { SHEET_VIEW, loadStateNotes, saveFavorite } from "./sheet.js";
import { favoriteRow, summaryRow, toCsv } from "./results.js";
import { batchTable, resultCard } from "./view.js";

const $ = id => document.getElementById(id);
let storage = null;
try { storage = window.localStorage; } catch (e) { /* blocked */ }
const cache = makeCache(storage);
const notesReady = loadStateNotes();
const googleReady = mapsReady();
let notes = null;
notesReady.then(n => { notes = n; });

const remember = (key, value) => { try { storage && storage.setItem("ui|" + key, value); } catch (e) { /* blocked */ } };
const recall = key => { try { return (storage && storage.getItem("ui|" + key)) || ""; } catch (e) { return ""; } };

// Scout one listing: place it, find the parcel, report on it, and time the drive to town. Never throws;
// a failure lands in r.error with whatever was found before it.
async function scoutListing({ listing, acres, apn, anchor, withTown, onStep, picked }) {
  const r = { listing, acres, parsed: parseListing(listing) };
  const scout = new Scout({ cache, onStep });
  const useGoogle = await googleReady;
  try {
    onStep("Placing it on the map");
    r.geo = await geocodeFirst(r.parsed, useGoogle);
    if (!r.geo && !apn) throw new ScoutError(`Could not place "${r.parsed.query || listing}" on the map.`);
    const townP = withTown && r.geo && useGoogle ? townCheck(r.geo.lat, r.geo.lon, anchor).catch(() => null) : null;
    if (picked) {
      r.loc = picked.loc;
      r.rep = await scout.report(r.loc.layer, picked.id);
    } else {
      r.loc = await scout.locate(r.parsed, { point: r.geo && [r.geo.lat, r.geo.lon], acres, apn });
      if (r.loc.status === "found") r.rep = await scout.report(r.loc.layer, r.loc.candidates[0].id);
    }
    if (!r.rep && r.geo) r.elevM = await scout.elevationAt(r.geo.lat, r.geo.lon);
    if (townP) r.town = await townP;
  } catch (e) {
    r.error = e instanceof ScoutError ? e.message : `Something failed: ${e.message || e}`;
    console.error(e);
  }
  return r;
}

// Put a result card in a container and hook up its map and buttons. onPick(candidate) re-scouts with a
// chosen candidate parcel.
function showResult(container, r, onPick) {
  container.innerHTML = resultCard(r, notes).toString();
  const mapEl = container.querySelector("[data-map]");
  if (mapEl) {
    const drawn = drawMap(mapEl, { pin: r.geo && [r.geo.lat, r.geo.lon], rep: r.rep,
      candidates: !r.rep && r.loc ? r.loc.candidates.slice(0, 12) : [], onPick });
    if (!drawn) mapEl.remove();
  }
  container.querySelectorAll("[data-pick]").forEach(b => {
    b.addEventListener("click", () => onPick(r.loc.candidates[parseInt(b.dataset.pick, 10)]));
  });
  container.querySelectorAll("[data-copy]").forEach(b => {
    b.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "Copied"; } catch (e) { b.textContent = "Select and copy"; }
    });
  });
  const save = container.querySelector("[data-save]");
  if (save) {
    save.addEventListener("click", async () => {
      save.disabled = true;
      save.textContent = "Saving...";
      try {
        await saveFavorite(favoriteRow(r));
        save.textContent = "Saved to the Sheet";
      } catch (e) {
        save.textContent = "Save failed, try again";
        save.disabled = false;
      }
    });
  }
  if (!notes) notesReady.then(() => showResultBadges(container, r));
}

// State notes arrive after the first result on a cold load; redraw just the card then.
function showResultBadges(container, r) {
  const card = container.querySelector(".result");
  if (card && notes && r.geo && (notes.axolotl[r.geo.state] || notes.gun[r.geo.state])) {
    const tmp = document.createElement("div");
    tmp.innerHTML = resultCard(r, notes).toString();
    const b = tmp.querySelector(".badges");
    const actions = card.querySelector(".actions");
    if (b && actions) card.insertBefore(b, actions);
  }
}

function fillAnchors(select) {
  select.innerHTML = Object.entries(ANCHORS).map(([v, t]) => `<option value="${v}">${t === "anything" ? "Anything" : t[0].toUpperCase() + t.slice(1)}</option>`).join("");
}

// --- one listing ---------------------------------------------------------------------------------

async function runOne(picked) {
  const listing = $("listing").value.trim();
  if (!listing) return;
  const acres = parseFloat($("acres").value) || null;
  const apn = $("apn").value.trim() || null;
  const status = $("one-status");
  const out = $("one-result");
  $("one-go").disabled = true;
  status.textContent = "Starting";
  status.classList.add("busy");
  if (!picked) out.innerHTML = "";
  const r = await scoutListing({ listing, acres, apn, anchor: $("anchor").value, withTown: true, picked,
    onStep: t => { status.textContent = t + "..."; } });
  status.textContent = "";
  status.classList.remove("busy");
  $("one-go").disabled = false;
  showResult(out, r, c => { $("apn").value = ""; runOne({ loc: r.loc, id: c.id }); });
  out.scrollIntoView({ behavior: "smooth", block: "start" });
  const u = new URL(location.href);
  u.searchParams.set("q", listing);
  if (acres) u.searchParams.set("acres", acres); else u.searchParams.delete("acres");
  history.replaceState(null, "", u);
}

// --- batch ---------------------------------------------------------------------------------------

const batch = { rows: [], order: "input", stop: false, running: false, pending: false };

function renderBatch() {
  if (batch.pending) return;
  batch.pending = true;
  requestAnimationFrame(() => {
    batch.pending = false;
    $("batch-table").innerHTML = batch.rows.length ? batchTable(batch.rows, batch.order).toString() : "";
    $("batch-order").textContent = batch.order === "triage" ? "Show in input order" : "Sort best first";
  });
}

async function runBatch() {
  const lines = $("batch-input").value.split(/\r?\n/).map(parseBatchLine).filter(x => x);
  if (!lines.length || batch.running) return;
  remember("batch", $("batch-input").value);
  batch.rows = lines.map(l => ({ ...l, label: parseListing(l.listing).query || l.listing, result: null, step: "" }));
  batch.order = "input";
  batch.stop = false;
  batch.running = true;
  $("batch-run").disabled = true;
  $("batch-stop").disabled = false;
  $("batch-csv").disabled = true;
  $("batch-detail").innerHTML = "";
  const withTown = $("batch-town").checked, anchor = $("batch-anchor").value;
  let next = 0, done = 0;
  const status = $("batch-status");
  status.classList.add("busy");
  const worker = async () => {
    while (!batch.stop && next < batch.rows.length) {
      const row = batch.rows[next++];
      row.step = "working";
      renderBatch();
      row.result = await scoutListing({ listing: row.listing, acres: row.acres, apn: row.apn, anchor, withTown,
        onStep: t => { row.step = t; renderBatch(); } });
      done++;
      status.textContent = `${done} of ${batch.rows.length} done`;
      renderBatch();
    }
  };
  status.textContent = `0 of ${batch.rows.length} done`;
  await Promise.all([worker(), worker(), worker()]);
  batch.running = false;
  batch.order = "triage";
  status.classList.remove("busy");
  const found = batch.rows.filter(r => r.result && r.result.rep).length;
  status.textContent = `${done} of ${batch.rows.length} scouted${batch.stop ? " (stopped)" : ""}, ${found} parcels found. ` +
    "Best first; click a row for the full report.";
  $("batch-run").disabled = false;
  $("batch-stop").disabled = true;
  $("batch-csv").disabled = !done;
  renderBatch();
}

function showBatchRow(k) {
  const row = batch.rows[k];
  if (!row || !row.result) return;
  const out = $("batch-detail");
  const pick = async c => {
    out.innerHTML = '<p class="status busy">Fetching the report...</p>';
    row.result = await scoutListing({ listing: row.listing, acres: row.acres, apn: row.apn,
      anchor: $("batch-anchor").value, withTown: $("batch-town").checked, picked: { loc: row.result.loc, id: c.id },
      onStep: t => { out.innerHTML = `<p class="status busy">${t}...</p>`; } });
    renderBatch();
    showBatchRow(k);
  };
  showResult(out, row.result, pick);
  out.scrollIntoView({ behavior: "smooth", block: "start" });
}

function downloadCsv() {
  const rows = batch.rows.filter(r => r.result).map((r, k) => summaryRow(`row${k + 1}`, r.listing, r.result));
  const blob = new Blob([toCsv(rows)], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `rural-scout-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// --- wiring --------------------------------------------------------------------------------------

function setMode(mode) {
  for (const m of ["one", "batch"]) {
    $(`mode-${m}`).hidden = m !== mode;
    $(`tab-${m}`).setAttribute("aria-selected", String(m === mode));
  }
  remember("mode", mode);
}

function init() {
  $("sheet-link").href = SHEET_VIEW;
  fillAnchors($("anchor"));
  fillAnchors($("batch-anchor"));
  $("tab-one").addEventListener("click", () => setMode("one"));
  $("tab-batch").addEventListener("click", () => setMode("batch"));
  $("one-form").addEventListener("submit", e => { e.preventDefault(); runOne(); });
  $("batch-run").addEventListener("click", runBatch);
  $("batch-stop").addEventListener("click", () => { batch.stop = true; $("batch-stop").disabled = true; });
  $("batch-csv").addEventListener("click", downloadCsv);
  $("batch-order").addEventListener("click", () => { batch.order = batch.order === "triage" ? "input" : "triage"; renderBatch(); });
  const open = e => { const tr = e.target.closest("tr[data-row]"); if (tr) showBatchRow(parseInt(tr.dataset.row, 10)); };
  $("batch-table").addEventListener("click", open);
  $("batch-table").addEventListener("keydown", e => { if (e.key === "Enter") open(e); });
  $("batch-input").value = recall("batch");
  googleReady.then(ok => {
    if (!ok) $("maps-note").hidden = false;
  });
  const q = new URLSearchParams(location.search);
  if (q.get("q")) {
    setMode("one");
    $("listing").value = q.get("q");
    if (q.get("acres")) $("acres").value = q.get("acres");
    runOne();
  } else {
    setMode(recall("mode") === "batch" ? "batch" : "one");
  }
}

init();
