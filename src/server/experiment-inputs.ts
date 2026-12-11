/**
 * A branch states its assumptions; a run executes them.
 *
 * The reserve haircut used by a run comes from the branch, so a branch's
 * stated assumption and the runs recorded under it cannot silently disagree
 * (product.md 6.6: runs within a branch are reviewable and comparable). A run
 * request may repeat the value, but a different value is refused; testing a
 * different haircut means creating a different branch.
 */
export const HAIRCUT_MIN_PERCENT = 0;
export const HAIRCUT_MAX_PERCENT = 90;

/** A haircut percentage from untrusted input, or null. Only a JSON number or a non-blank numeric string counts. */
export function parseHaircutPercent(value: unknown): number | null {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() !== ""
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < HAIRCUT_MIN_PERCENT || parsed > HAIRCUT_MAX_PERCENT) return null;
  return parsed;
}

export type AssumptionCheck =
  | { ok: true; assumptions: Record<string, unknown> & { reserveHaircutPercent: number } }
  | { ok: false; body: { error: "invalid_assumptions"; detail: string; min: number; max: number } };

/** Branch creation: assumptions must be an object stating a valid reserve haircut. */
export function validateBranchAssumptions(assumptions: unknown): AssumptionCheck {
  const fail = (detail: string): AssumptionCheck => ({
    ok: false,
    body: { error: "invalid_assumptions", detail, min: HAIRCUT_MIN_PERCENT, max: HAIRCUT_MAX_PERCENT }
  });
  if (!assumptions || typeof assumptions !== "object" || Array.isArray(assumptions)) {
    return fail("assumptions must be an object");
  }
  const haircut = parseHaircutPercent((assumptions as Record<string, unknown>).reserveHaircutPercent);
  if (haircut === null) return fail("assumptions.reserveHaircutPercent must be a number from 0 to 90");
  return { ok: true, assumptions: { ...(assumptions as Record<string, unknown>), reserveHaircutPercent: haircut } };
}

export type RunHaircut =
  | { ok: true; haircutPercent: number }
  | { ok: false; status: 400 | 409; body: Record<string, unknown> & { error: string } };

/** Run creation: the haircut is the branch's; a request may only repeat it. */
export function resolveRunHaircut(branchAssumptions: unknown, requested: unknown): RunHaircut {
  const stated = branchAssumptions && typeof branchAssumptions === "object" && !Array.isArray(branchAssumptions)
    ? parseHaircutPercent((branchAssumptions as Record<string, unknown>).reserveHaircutPercent)
    : null;
  if (stated === null) {
    return { ok: false, status: 409, body: { error: "branch_assumption_missing",
      detail: "This branch does not state a valid reserve haircut; create a new branch that does." } };
  }
  if (requested === undefined) return { ok: true, haircutPercent: stated };
  const asked = parseHaircutPercent(requested);
  if (asked === null) {
    return { ok: false, status: 400, body: { error: "invalid_reserve_haircut",
      min: HAIRCUT_MIN_PERCENT, max: HAIRCUT_MAX_PERCENT } };
  }
  if (asked !== stated) {
    return { ok: false, status: 409, body: { error: "assumption_mismatch",
      branchReserveHaircutPercent: stated, requestedReserveHaircutPercent: asked,
      detail: "A run must use its branch's stated haircut. Create a new branch to test a different value." } };
  }
  return { ok: true, haircutPercent: stated };
}
