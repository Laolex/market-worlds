/**
 * Comparing experiment runs for one pool (product.md 6.6: make differences in
 * assumptions, inputs and model versions explicit).
 *
 * Runs are compared with the newest one. A value that is absent or not a
 * finite number is reported as missing, never as zero, and a missing value
 * only matches another missing value.
 */
export type ComparedField = "snapshot" | "reserveUsd" | "volume24hUsd" | "haircutPercent" | "modelVersion";

export type ComparedRun = {
  id: string;
  createdAt: string | null;
  snapshotSequence: number | null;
  snapshotHash: string | null;
  reserveUsd: number | null;
  volume24hUsd: number | null;
  haircutPercent: number | null;
  modelVersion: string | null;
  inputsHash: string | null;
  adjustedReserveUsd: number | null;
  /** Fields whose value differs from the newest run. Empty for the newest run itself. */
  differs: ComparedField[];
  /** True when the input hash equals the newest run's: identical inputs, so identical results are expected. */
  sameInputsAsNewest: boolean;
  isNewest: boolean;
};

const num = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};
const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function read(row: unknown): Omit<ComparedRun, "differs" | "sameInputsAsNewest" | "isNewest"> | null {
  const r = obj(row);
  const id = str(r.id);
  if (!id) return null;
  const inputs = obj(r.inputs);
  const market = obj(inputs.market);
  const outputs = obj(r.outputs);
  return {
    id,
    createdAt: str(r.createdAt),
    snapshotSequence: num(inputs.snapshotSequence),
    snapshotHash: str(inputs.snapshotHash),
    reserveUsd: num(market.reserveUsd),
    volume24hUsd: num(market.volume24hUsd),
    haircutPercent: num(inputs.reserveHaircutPercent),
    modelVersion: str(r.modelVersion) ?? str(inputs.modelVersion),
    inputsHash: str(r.inputsHash),
    adjustedReserveUsd: num(outputs.adjustedReserveUsd)
  };
}

/** Rows as returned by GET /api/worlds/:worldId/runs (newest first). */
export function compareRuns(rows: unknown[]): { runs: ComparedRun[]; unreadable: number } {
  const parsed = rows.map(read);
  const readable = parsed.filter((row): row is NonNullable<typeof row> => row !== null);
  const newest = readable[0];
  const runs = readable.map((run, index): ComparedRun => {
    if (!newest || index === 0) return { ...run, differs: [], sameInputsAsNewest: true, isNewest: index === 0 };
    const differs: ComparedField[] = [];
    if (run.snapshotHash !== newest.snapshotHash) differs.push("snapshot");
    if (run.reserveUsd !== newest.reserveUsd) differs.push("reserveUsd");
    if (run.volume24hUsd !== newest.volume24hUsd) differs.push("volume24hUsd");
    if (run.haircutPercent !== newest.haircutPercent) differs.push("haircutPercent");
    if (run.modelVersion !== newest.modelVersion) differs.push("modelVersion");
    return {
      ...run,
      differs,
      sameInputsAsNewest: run.inputsHash !== null && run.inputsHash === newest.inputsHash,
      isNewest: false
    };
  });
  return { runs, unreadable: parsed.length - readable.length };
}

/** One-line summary of how a run differs from the newest one. */
export function differenceSummary(run: ComparedRun): string {
  if (run.isNewest) return "Newest run (reference)";
  if (run.sameInputsAsNewest) return "Same inputs as the newest run";
  if (run.differs.length === 0) return "Inputs hash differs, but the compared fields match";
  const labels: Record<ComparedField, string> = {
    snapshot: "snapshot", reserveUsd: "reserve", volume24hUsd: "24h volume",
    haircutPercent: "haircut", modelVersion: "model version"
  };
  return `Differs in ${run.differs.map((field) => labels[field]).join(", ")}`;
}
