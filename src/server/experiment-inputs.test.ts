import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseHaircutPercent, resolveRunHaircut, validateBranchAssumptions } from "./experiment-inputs.ts";

test("haircut parsing: numbers and numeric strings in 0-90 only", () => {
  for (const [input, expected] of [[0, 0], [25, 25], [90, 90], [12.5, 12.5], ["25", 25], [" 40 ", 40]] as const) {
    assert.equal(parseHaircutPercent(input), expected, JSON.stringify(input));
  }
  // The old route used Number(), which turned null, "", false and [] into 0 and true into 1.
  for (const bad of [null, undefined, "", "  ", true, false, [], {}, -1, 90.0001, 91, Number.NaN, Infinity, "abc", "25%"]) {
    assert.equal(parseHaircutPercent(bad), null, JSON.stringify(bad));
  }
});

test("branch assumptions: must be an object with a valid haircut; the stored value is normalized", () => {
  const good = validateBranchAssumptions({ reserveHaircutPercent: "25", note: "kept" });
  assert.deepEqual(good, { ok: true, assumptions: { reserveHaircutPercent: 25, note: "kept" } });
  for (const bad of [undefined, null, {}, [], "25", { reserveHaircutPercent: 95 }, { reserveHaircutPercent: null }, { reserveHaircutPercent: "" }]) {
    const result = validateBranchAssumptions(bad);
    assert.equal(result.ok, false, JSON.stringify(bad));
    if (!result.ok) assert.equal(result.body.error, "invalid_assumptions");
  }
});

test("run haircut: taken from the branch when omitted, accepted when repeated", () => {
  assert.deepEqual(resolveRunHaircut({ reserveHaircutPercent: 25 }, undefined), { ok: true, haircutPercent: 25 });
  assert.deepEqual(resolveRunHaircut({ reserveHaircutPercent: 25 }, 25), { ok: true, haircutPercent: 25 });
  assert.deepEqual(resolveRunHaircut({ reserveHaircutPercent: 25 }, "25"), { ok: true, haircutPercent: 25 });
});

test("run haircut: a value different from the branch's assumption is refused (the defect this fixes)", () => {
  const result = resolveRunHaircut({ reserveHaircutPercent: 25 }, 50);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 409);
    assert.equal(result.body.error, "assumption_mismatch");
    assert.equal(result.body.branchReserveHaircutPercent, 25);
    assert.equal(result.body.requestedReserveHaircutPercent, 50);
  }
});

test("run haircut: an invalid request is 400; a branch without a valid stated haircut is 409", () => {
  for (const bad of [null, "", true, 95, "abc"]) {
    const result = resolveRunHaircut({ reserveHaircutPercent: 25 }, bad);
    assert.equal(result.ok === false && result.status, 400, JSON.stringify(bad));
  }
  for (const branch of [{}, null, [], { reserveHaircutPercent: 120 }, { reserveHaircutPercent: "x" }]) {
    const result = resolveRunHaircut(branch, 25);
    assert.equal(result.ok === false && result.body.error, "branch_assumption_missing", JSON.stringify(branch));
  }
});

test("index.ts: branch creation validates assumptions and runs resolve the haircut from the branch", () => {
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const branchRoute = source.slice(source.indexOf('app.post("/api/snapshots/:snapshotId/branches"'), source.indexOf('app.post("/api/branches/:branchId/runs"'));
  assert.match(branchRoute, /validateBranchAssumptions\(req\.body\.assumptions\)/);
  assert.match(branchRoute, /JSON\.stringify\(assumptionCheck\.assumptions\)/, "the validated assumptions are what is stored");
  const runRoute = source.slice(source.indexOf('app.post("/api/branches/:branchId/runs"'));
  const runBody = runRoute.slice(0, runRoute.indexOf("\napp."));
  assert.match(runBody, /resolveRunHaircut\(branch\.rows\[0\]\.assumptions, req\.body\.reserveHaircutPercent\)/);
  assert.doesNotMatch(runBody, /Number\(req\.body\.reserveHaircutPercent\)/, "the request value must not be used directly");
});
