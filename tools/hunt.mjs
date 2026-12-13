#!/usr/bin/env node
// Hunt from the command line: read listings from files (link lists, spreadsheet rows, or saved listing
// alert emails), scout every one with the same code as the page, and write a ranked shortlist.
//
//   node tools/hunt.mjs listings.txt [more files or folders] [--criteria hunt.json] [--out hunt-out]
//
// Writes <out>/shortlist-<date>.md, .csv and .json, and keeps a lookup cache in <out>/cache.json so a
// rerun skips the county layer searches. Node 20+, no installs. Geocoding is OpenStreetMap Nominatim
// (one request a second, as its policy asks); everything else is the scout's public GIS services.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Scout, makeCache } from "../js/scout.js";
import { nominatimGeocoder } from "../js/gmaps.js";
import { extractListings, runHunt, shortlistMarkdown, huntCsv, rankHunt, withDefaults } from "../js/hunt.js";

const USAGE = `usage: node tools/hunt.mjs <listings file or folder>... [--criteria FILE] [--out DIR]
  [--title TEXT] [--concurrency N] [--top N]

Inputs: .txt/.csv/.tsv lines (a link or address per line, optionally with acres and price, or columns
listing, acres, APN, price, note), and .eml/.html/.txt copies of listing alert emails.
--criteria  JSON with acres_min, acres_max, price_max, price_per_acre_max, states, deal_breakers
            (default: hunt.json if it exists, else the built-in defaults)
--out       output folder (default hunt-out; git ignores it)`;

function args(argv) {
  const out = { inputs: [], criteria: null, out: "hunt-out", title: "Land shortlist", concurrency: 3, top: 15 };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === "-h" || a === "--help") { console.log(USAGE); process.exit(0); }
    else if (a === "--criteria") out.criteria = argv[++k];
    else if (a === "--out") out.out = argv[++k];
    else if (a === "--title") out.title = argv[++k];
    else if (a === "--concurrency") out.concurrency = parseInt(argv[++k], 10) || 3;
    else if (a === "--top") out.top = parseInt(argv[++k], 10) || 15;
    else if (a.startsWith("--")) { console.error(`unknown option ${a}\n\n${USAGE}`); process.exit(2); }
    else out.inputs.push(a);
  }
  if (!out.inputs.length) { console.error(USAGE); process.exit(2); }
  return out;
}

// Saved emails and pages -> text, keeping each link's address next to its words so the listing parser
// sees it. Quoted-printable soft breaks and escapes are undone first.
export function toText(raw, ext) {
  let s = raw;
  if (ext === ".eml" || /Content-Transfer-Encoding:\s*quoted-printable/i.test(s)) {
    s = s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
  if (ext === ".html" || ext === ".htm" || ext === ".eml" || /<html|<table|<a\s/i.test(s)) {
    s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, " $2 $1 ")
      .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d|table)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
      .replace(/[ \t]+/g, " ");
  }
  return s;
}

function filesUnder(path) {
  const st = statSync(path);
  if (!st.isDirectory()) return [path];
  return readdirSync(path).filter(n => !n.startsWith(".")).flatMap(n => filesUnder(join(path, n)));
}

// A localStorage stand-in kept in one JSON file.
function fileStorage(path) {
  let data = {};
  try { data = JSON.parse(readFileSync(path, "utf8")); } catch (e) { /* first run */ }
  return {
    getItem: k => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = v; writeFileSync(path, JSON.stringify(data)); },
  };
}

// The result without map geometry, for the JSON record.
function slim(it) {
  const r = it.result || {};
  const rep = r.rep ? Object.assign({}, r.rep, { geometry: undefined }) : undefined;
  const loc = r.loc ? Object.assign({}, r.loc, { candidates: r.loc.candidates.slice(0, 5).map(c =>
    Object.assign({}, c, { rings: undefined })) }) : undefined;
  return Object.assign({}, it, { result: { parsed: r.parsed, geo: r.geo, loc, rep, error: r.error } });
}

async function main() {
  const opt = args(process.argv.slice(2));
  const critPath = opt.criteria || (existsSync("hunt.json") ? "hunt.json" : null);
  const criteria = withDefaults(critPath ? JSON.parse(readFileSync(critPath, "utf8")) : {});
  const items = [];
  for (const input of opt.inputs) {
    for (const f of filesUnder(resolve(input))) {
      const got = extractListings(toText(readFileSync(f, "utf8"), extname(f).toLowerCase()));
      console.log(`[IN] ${got.length} listing(s) from ${f}`);
      items.push(...got);
    }
  }
  if (!items.length) { console.error("no listings found in the inputs"); process.exit(1); }
  mkdirSync(opt.out, { recursive: true });
  const scout = new Scout({ cache: makeCache(fileStorage(join(opt.out, "cache.json"))) });
  const geocode = nominatimGeocoder({ headers: { "User-Agent": "rural-scout-hunt (https://github.com/sampanes/rural-scout)" } });
  console.log(`[RUN] scouting ${items.length} listing(s), ${opt.concurrency} at a time`);
  await runHunt(items, { geocode, scout, concurrency: opt.concurrency, onDone: (it, k) => {
    const r = it.result;
    const what = r.error ? `error: ${r.error}` : r.rep ? `found ${r.rep.parcel_id} (${r.rep.flags.length} flag(s))` :
      `parcel ${r.loc.status}`;
    console.log(`[${r.error ? "FAIL" : r.rep ? "OK" : "SKIP"}] ${k + 1}/${items.length} ${r.parsed.query || it.listing}: ${what}`);
  } });
  const date = new Date().toISOString().slice(0, 10);
  const base = join(opt.out, `shortlist-${date}`);
  writeFileSync(base + ".md", shortlistMarkdown(items, { title: opt.title, date, criteria, top: opt.top }));
  writeFileSync(base + ".csv", huntCsv(items, criteria));
  writeFileSync(base + ".json", JSON.stringify({ date, criteria, items: rankHunt(items, criteria).map(slim) }, null, 1));
  const found = items.filter(it => it.result && it.result.rep).length;
  console.log(`[DONE] ${found} of ${items.length} parcels found. Wrote ${base}.md, .csv and .json`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(e => { console.error(e); process.exit(1); });
}
