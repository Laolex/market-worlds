import test from "node:test";
import assert from "node:assert/strict";
import { compareRuns, differenceSummary } from "./run-comparison.ts";

function run(over: { id: string; seq?: number; hash?: string; reserve?: unknown; volume?: unknown; haircut?: unknown; model?: string; inputsHash?: string; adjusted?: unknown }) {
  return {
    id: over.id,
    createdAt: "2026-12-11T10:00:00.000Z",
    modelVersion: over.model ?? "liquidity-stress-2",
    inputsHash: over.inputsHash ?? `hash-${over.id}`,
    inputs: {
      reserveHaircutPercent: ("haircut" in over ? over.haircut : 25),
      snapshotSequence: over.seq ?? 1,
      snapshotHash: over.hash ?? "snap-1",
      market: { reserveUsd: ("reserve" in over ? over.reserve : 1000), volume24hUsd: ("volume" in over ? over.volume : 500) }
    },
    outputs: { adjustedReserveUsd: ("adjusted" in over ? over.adjusted : 750) }
  };
}

test("the newest run is the reference and differs in nothing", () => {
  const { runs } = compareRuns([run({ id: "a" }), run({ id: "b" })]);
  assert.equal(runs[0]!.isNewest, true);
  assert.deepEqual(runs[0]!.differs, []);
  assert.equal(differenceSummary(runs[0]!), "Newest run (reference)");
});

test("differences in snapshot, inputs, haircut and model are each reported", () => {
  const { runs } = compareRuns([
    run({ id: "new", seq: 2, hash: "snap-2", reserve: 1200, volume: 600 }),
    run({ id: "old", seq: 1, hash: "snap-1", reserve: 1000, volume: 500 }),
    run({ id: "otherModel", seq: 2, hash: "snap-2", reserve: 1200, volume: 600, model: "liquidity-stress-1" }),
    run({ id: "otherCut", seq: 2, hash: "snap-2", reserve: 1200, volume: 600, haircut: 40 })
  ]);
  assert.deepEqual(runs[1]!.differs, ["snapshot", "reserveUsd", "volume24hUsd"]);
  assert.deepEqual(runs[2]!.differs, ["modelVersion"]);
  assert.deepEqual(runs[3]!.differs, ["haircutPercent"]);
  assert.equal(differenceSummary(runs[1]!), "Differs in snapshot, reserve, 24h volume");
});

test("identical input hashes read as same inputs", () => {
  const { runs } = compareRuns([run({ id: "a", inputsHash: "same" }), run({ id: "b", inputsHash: "same" })]);
  assert.equal(runs[1]!.sameInputsAsNewest, true);
  assert.equal(differenceSummary(runs[1]!), "Same inputs as the newest run");
});

test("missing values stay missing: never zero, and missing matches only missing", () => {
  const { runs } = compareRuns([
    run({ id: "new", reserve: 0 }),
    run({ id: "noReserve", reserve: null }),
    run({ id: "badVolume", volume: "abc" }),
    run({ id: "emptyString", reserve: "" })
  ]);
  assert.equal(runs[1]!.reserveUsd, null, "null is missing, not 0");
  assert.ok(runs[1]!.differs.includes("reserveUsd"), "a missing reserve differs from a real 0");
  assert.equal(runs[2]!.volume24hUsd, null);
  assert.equal(runs[3]!.reserveUsd, null, "an empty string is missing, not 0");
  const bothMissing = compareRuns([run({ id: "x", reserve: null }), run({ id: "y", reserve: null })]).runs;
  assert.ok(!bothMissing[1]!.differs.includes("reserveUsd"), "two missing values are not reported as a difference");
});

test("unreadable rows are counted and left out, not shown as zeros", () => {
  const { runs, unreadable } = compareRuns([run({ id: "a" }), null, 7, { inputs: {} }, run({ id: "b" })]);
  assert.deepEqual(runs.map((r) => r.id), ["a", "b"]);
  assert.equal(unreadable, 3);
  assert.deepEqual(compareRuns([]), { runs: [], unreadable: 0 });
});
