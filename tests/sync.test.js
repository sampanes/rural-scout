// tests/fixtures/scout_cases.json must match compound-designer's copy, so both tools keep reading
// listings the same way. Compares against compound-designer's main branch on GitHub when SYNC_CHECK=1
// (CI sets it), or against a local checkout named by COMPOUND_DESIGNER_DIR. Skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const RAW = "https://raw.githubusercontent.com/sampanes/compound-designer/main/tests/fixtures/scout_cases.json";
const mine = readFileSync(new URL("./fixtures/scout_cases.json", import.meta.url), "utf-8");
const fix = "Copy compound-designer's tests/fixtures/scout_cases.json here unchanged (regenerate it there first).";

test("shared cases match compound-designer", { skip: !process.env.SYNC_CHECK && !process.env.COMPOUND_DESIGNER_DIR }, async () => {
  let theirs;
  if (process.env.COMPOUND_DESIGNER_DIR) {
    theirs = readFileSync(join(process.env.COMPOUND_DESIGNER_DIR, "tests", "fixtures", "scout_cases.json"), "utf-8");
  } else {
    const res = await fetch(RAW);
    assert.ok(res.ok, `could not fetch ${RAW}: HTTP ${res.status}`);
    theirs = await res.text();
  }
  assert.deepEqual(JSON.parse(mine), JSON.parse(theirs), fix);
});
