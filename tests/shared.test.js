// The listing, matching, and triage cases in tests/fixtures/scout_cases.json are shared with
// compound-designer (tests/test_scout_shared.py runs the same file against scout_geo.py), so this app and
// scout_parcel.py read listings and flag parcels the same way. Do not edit the fixture here: regenerate it
// in compound-designer (tests/fixtures/make_scout_cases.py) and copy it over; sync.test.js checks that.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as L from "../js/listing.js";
import * as G from "../js/geo.js";

const CASES = JSON.parse(readFileSync(new URL("./fixtures/scout_cases.json", import.meta.url), "utf-8"));
const CAMEL = { street_number: "streetNumber", listing_id: "listingId" };

test("parse_listing", () => {
  for (const c of CASES.parse_listing) {
    const p = L.parseListing(c.input);
    const got = Object.fromEntries(Object.keys(c.expect).map(k => [k, p[CAMEL[k] || k]]));
    assert.deepEqual(got, c.expect, c.input);
  }
});

test("same_street, street_core, street_suffix", () => {
  for (const c of CASES.same_street) assert.equal(L.sameStreet(c.addr, c.street), c.expect, c.addr);
  for (const c of CASES.street_core) {
    assert.deepEqual([L.streetCore(c.street), L.streetSuffix(c.street)], [c.expect, c.suffix], c.street);
  }
});

test("apn_tail_match, apn_variants, apn_like", () => {
  for (const c of CASES.apn_tail_match) assert.equal(L.apnTailMatch(c.id, c.number), c.expect, JSON.stringify(c));
  for (const c of CASES.apn_variants) assert.deepEqual([L.apnVariants(c.apn), L.apnLike(c.apn)], [c.variants, c.like]);
});

test("flags and rank_candidates", () => {
  for (const c of CASES.flags) assert.deepEqual(G.flags(c.report), c.expect);
  for (const c of CASES.rank_candidates) {
    assert.deepEqual(G.rankCandidates(c.cands, c.acres, c.number).map(x => x.id), c.expect);
  }
});

test("guess_fields and rank_layer", () => {
  for (const c of CASES.guess_fields) assert.deepEqual(G.guessFields(c.fields, c.sample), c.expect);
  for (const c of CASES.rank_layer) assert.equal(G.rankLayer(...c.args), c.expect, c.args[0]);
});
