// Tests for js/hunt.js and tools/hunt.mjs: reading listings in (lines, columns, alert email text, saved
// HTML), running the scout over them against the faked services, and the ranking and its text. All
// addresses, prices and IDs are made up. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as H from "../js/hunt.js";
import { Scout } from "../js/scout.js";
import { toText } from "../tools/hunt.mjs";
import { LAT0, LON0, VACANT, services } from "./fake_services.js";

const URL1 = "https://www.zillow.com/homedetails/000-Quiet-Hawk-Trl-%23--Anytown-CO-80000/1_zpid/";
const URL2 = "https://www.redfin.com/CO/Anytown/0-Quiet-Hawk-Trl-80000/home/555";

test("money and acreage in listing text", () => {
  assert.equal(H.parseMoney("Listed at $129,900 today"), 129900);
  assert.equal(H.parseMoney("$85K"), 85000);
  assert.equal(H.parseMoney("$1.2M"), 1200000);
  assert.equal(H.parseMoney("no price"), null);
  assert.equal(H.parseAcresText("4.6 acres"), 4.6);
  assert.equal(H.parseAcresText("40 Acre lot"), 40);
  assert.equal(H.parseAcresText("2.5 ac"), 2.5);
  assert.equal(H.parseAcresText("217,800 sqft lot"), 5);
  assert.equal(H.parseAcresText("3 Bed / 2 Bath / 2,280 sq ft"), null); // a house's floor area is not land
});

test("hunt lines: free-form, columns, and the batch format", () => {
  assert.deepEqual(H.parseHuntLine(`${URL1} 4.6 ac $89,000`),
    { listing: URL1, acres: 4.6, apn: null, price: 89000, note: "" });
  assert.deepEqual(H.parseHuntLine(`${URL1} 4.5`), { listing: URL1, acres: 4.5, apn: null, price: null, note: "" });
  assert.deepEqual(H.parseHuntLine(`${URL2}\t3\t123-45-067\t$45,000\tseller carries`),
    { listing: URL2, acres: 3, apn: "123-45-067", price: 45000, note: "seller carries" });
  assert.deepEqual(H.parseHuntLine("12 Quiet Hawk Trl, Anytown, CO 80000 | 5 | | 120000"),
    { listing: "12 Quiet Hawk Trl, Anytown, CO 80000", acres: 5, apn: null, price: 120000, note: "" });
  assert.equal(H.parseHuntLine("# comment"), null);
});

test("a pasted list keeps one entry per listing", () => {
  const got = H.extractListings(`${URL1} 3 ac\n\n${URL1}?utm_source=share $50,000\n${URL2}\n`);
  assert.equal(got.length, 2);
  assert.deepEqual([got[0].acres, got[0].price], [3, 50000]); // the duplicate filled in the price
});

test("listings in the text of an alert email", () => {
  const email = [
    "Your saved search: land near Anytown",
    "3 new listings match your search",
    "$85,000 | 4.6 acres lot",
    "0 Quiet Hawk Trl Anytown, CO 80000",
    "VIEW LISTING",
    "$285000 3 Bed / 4 Bath / 2280 sq ft 12 Quiet Hawk Trl Unit 3 Anytown, CO 80000 VIEW LISTING",
    `Land for sale, 3 ac, $45,000 ${URL2}`,
    "Unsubscribe | Seattle, WA 98101",
  ].join("\n");
  const got = H.extractListings(email);
  const byListing = Object.fromEntries(got.map(g => [g.listing, g]));
  assert.ok(byListing["0 Quiet Hawk Trl Anytown, CO 80000"]);
  assert.equal(byListing["0 Quiet Hawk Trl Anytown, CO 80000"].acres, 4.6);
  assert.equal(byListing["0 Quiet Hawk Trl Anytown, CO 80000"].price, 85000);
  assert.equal(byListing["12 Quiet Hawk Trl Unit 3 Anytown, CO 80000"].price, 285000);
  assert.equal(byListing["12 Quiet Hawk Trl Unit 3 Anytown, CO 80000"].acres, null);
  assert.deepEqual([byListing[URL2].acres, byListing[URL2].price], [3, 45000]);
  assert.equal(got.length, 3); // the footer's street-less "Seattle, WA 98101" is not a listing
});

test("saved alert emails and pages become text with their links", () => {
  const html = `<html><style>a{}</style><table><tr><td><a href="${URL2}">0 Quiet Hawk Trl</a></td></tr>` +
    "<tr><td>3 ac &amp; $45,000</td></tr></table></html>";
  const text = toText(html, ".html");
  assert.ok(text.includes(URL2));
  assert.ok(text.includes("3 ac & $45,000"));
  assert.ok(!text.includes("a{}"));
  const eml = "Content-Transfer-Encoding: quoted-printable\n\n<a href=3D\"" + URL2 + "\">lot</a> $45,=\n000";
  assert.ok(toText(eml, ".eml").includes("$45,000"));
});

test("the hunt scouts each listing against the services and ranks them", async () => {
  const svc = services();
  const scout = new Scout({ fetchFn: svc.fetchFn });
  const geocode = async p => (p.query.includes("Nowhere") ? null : { lat: LAT0, lon: LON0, precision: "street" });
  const items = [
    { listing: VACANT, acres: 3, apn: null, price: 60000, note: "" },
    { listing: "12 Quiet Hawk Trl, Anytown, CO 80000", acres: null, apn: null, price: 30000, note: "" },
    { listing: URL2, acres: null, apn: null, price: null, note: "" }, // vacant, no acres: parcel ambiguous
    { listing: "1 Nowhere Ln, Nowhere, CO 80000", acres: 2, apn: null, price: 1, note: "" },
  ];
  const done = [];
  await H.runHunt(items, { geocode, scout, concurrency: 2, onDone: (it, k) => done.push(k) });
  assert.equal(done.length, 4);
  assert.equal(items[0].result.rep.parcel_id, "123-45-067");
  assert.equal(items[1].result.rep.parcel_id, "123-45-012");
  assert.equal(items[2].result.loc.status, "ambiguous");
  assert.match(items[3].result.error, /could not place/);

  const crit = { acres_min: 0.05, acres_max: 160 };
  const ranked = H.rankHunt(items.slice(), crit).map(it => it.listing);
  // the 0.11 ac house lot has no flags; the vacant lot has a creek and a floodplain; then ambiguous, then failed
  assert.deepEqual(ranked, ["12 Quiet Hawk Trl, Anytown, CO 80000", VACANT, URL2, "1 Nowhere Ln, Nowhere, CO 80000"]);
  // with the default 2 acre minimum the small lot misses a criterion and drops below the vacant lot
  assert.deepEqual(H.criteriaMisses(items[1], {}), ["smaller than 2 ac"]);
  assert.equal(H.rankHunt(items.slice(), {})[0].listing, VACANT);
  // a floodplain as a deal breaker sends the vacant lot down past the small lot again
  assert.equal(H.rankHunt(items.slice(), { deal_breakers: ["sfha"] })[0].listing, "12 Quiet Hawk Trl, Anytown, CO 80000");

  const [good, watch] = H.reasons(items[0]);
  assert.ok(good.includes("faces S"));
  assert.ok(good.some(g => g.startsWith("Quiet Hawk Trl")));
  assert.ok(watch.some(w => w.includes("crosses the parcel")));

  const md = H.shortlistMarkdown(items, { title: "Test hunt", date: "2026-12-13", criteria: crit });
  assert.match(md, /^# Test hunt/);
  assert.match(md, /4 listings in, 2 parcels found/);
  assert.match(md, /1\. \*\*12 QUIET HAWK TRL\*\*: 1\.21 ac, \$30,000/);
  assert.match(md, /2\. \*\*\[.*\]\(https:\/\/www\.zillow\.com\/homedetails\/.*\)\*\*: 3(\.\d+)? ac, \$60,000, \$\d{2},\d{3}\/ac, Example County, APN 123-45-067/);
  assert.match(md, /## Parcel not pinned down/);
  assert.match(md, /could not place/);

  const csv = H.huntCsv(items, crit).split("\r\n");
  assert.ok(csv[0].startsWith("rank,score,price,price_per_acre"));
  assert.equal(csv.filter(l => l).length, 5);
});

test("criteria: price, price per acre, state", () => {
  const it = { listing: URL1, acres: 4, price: 100000,
    result: { parsed: { state: "CO" }, loc: { status: "found" }, rep: { shape: { acres: 4 }, flags: [] } } };
  assert.deepEqual(H.criteriaMisses(it, { price_max: 90000, price_per_acre_max: 20000, states: ["az", "nm"] }),
    ["over $90,000", "over $20,000/ac", "not in AZ/NM"]);
  assert.deepEqual(H.criteriaMisses(it, { states: ["CO"] }), []);
  assert.equal(H.huntScore(it, { price_max: 90000 }), 20);
});

test("a point as the listing is scouted where it is, and a failed map search says so", async () => {
  const pt = H.parseHuntLine(`${LAT0}, ${LON0} | 3 | | 60000 | from a sale list`);
  assert.deepEqual(pt.point, [LAT0, LON0]);
  const svc = services();
  const scout = new Scout({ fetchFn: svc.fetchFn });
  const calls = [];
  const geocode = async p => { calls.push(p); throw new TypeError("Failed to fetch"); };
  const items = [pt, { listing: "1 Nowhere Ln, Nowhere, CO 80000", acres: 2, apn: null, price: 1, note: "" }];
  await H.runHunt(items, { geocode, scout, concurrency: 1 });
  assert.equal(calls.length, 1); // only the address went to the map search
  assert.equal(items[0].result.rep.parcel_id, "123-45-067");
  assert.match(items[1].result.error, /map search could not be reached/);
  assert.ok(!H.reasons(items[0])[1].some(w => w.startsWith("listing says")));
  assert.ok(H.reasons({ ...items[0], acres: 10 })[1].some(w => /^listing says 10 ac, the parcel found is 3/.test(w)));
});
