import test from "node:test";
import assert from "node:assert/strict";
import { CLICK_HOLD_PX, READING_LINE, clickStillHolds, isSectionId, sectionAtScroll } from "./section-nav.ts";

const at = (canvas: number, notes: number, experiments: number, trust: number) => [
  { id: "market-canvas" as const, top: canvas },
  { id: "research-notes" as const, top: notes },
  { id: "experiments" as const, top: experiments },
  { id: "attestations" as const, top: trust }
];

test("overview is current until a section reaches the reading line", () => {
  assert.equal(sectionAtScroll(at(400, 1000, 1400, 1400)), "overview");
});

test("the last section past the reading line is current", () => {
  assert.equal(sectionAtScroll(at(80, 500, 900, 900)), "market-canvas");
  assert.equal(sectionAtScroll(at(-400, 60, 600, 600)), "research-notes");
  assert.equal(sectionAtScroll(at(-900, -300, READING_LINE, 300)), "experiments", "exactly on the line counts");
});

test("document order is used even if sections are passed out of order", () => {
  const shuffled = [{ id: "experiments" as const, top: -50 }, { id: "market-canvas" as const, top: -800 }];
  assert.equal(sectionAtScroll(shuffled), "experiments");
});

test("at the bottom of the page the last visible section wins, since it can never reach the line", () => {
  // Measured layout at 1440 px: the page cannot scroll far enough for the lower row to reach the top bar.
  assert.equal(sectionAtScroll(at(84 - 497, 244, 610, 610), { atBottom: true, viewportHeight: 900 }), "attestations");
  assert.equal(sectionAtScroll(at(84 - 497, 244, 610, 610), { atBottom: false, viewportHeight: 900 }), "market-canvas");
  // Measured at 760 px after opening /#research-notes: it sits just under the top bar at the
  // bottom of the page; it must stay current rather than jump to the last visible section.
  assert.equal(sectionAtScroll(at(-1305, 137, 406, 649), { atBottom: true, viewportHeight: 900 }), "research-notes");
  // Off-screen sections are not chosen even at the bottom.
  assert.equal(sectionAtScroll(at(-900, 40, 950, 950), { atBottom: true, viewportHeight: 900 }), "research-notes");
});

test("a sidebar click holds until the user scrolls away from where it landed", () => {
  assert.equal(clickStillHolds(null, 500), false);
  assert.equal(clickStillHolds(817, 817), true);
  assert.equal(clickStillHolds(817, 817 + CLICK_HOLD_PX - 1), true);
  assert.equal(clickStillHolds(817, 817 - CLICK_HOLD_PX), false);
});

test("only known section ids are accepted from the address bar", () => {
  assert.equal(isSectionId("experiments"), true);
  assert.equal(isSectionId("attestations"), true);
  for (const bad of ["", "overviewx", "auth-error", "constructor", "../x"]) assert.equal(isSectionId(bad), false, bad);
});
