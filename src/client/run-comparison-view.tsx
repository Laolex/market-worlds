import React from "react";
import { compareRuns, differenceSummary, type ComparedField, type ComparedRun } from "./run-comparison.ts";

const usd = (value: number | null) => value === null
  ? "missing"
  : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 2 }).format(value);
const short = (value: string | null) => value === null ? "missing" : `${value.slice(0, 10)}…`;
const when = (value: string | null) => value === null ? "missing" : new Date(value).toLocaleString("en-US", {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
});

function Cell({ run, field, children }: { run: ComparedRun; field?: ComparedField; children: React.ReactNode }) {
  const differs = field !== undefined && run.differs.includes(field);
  return (
    <td className={differs ? "run-diff" : undefined}>
      {children}
      {differs && <span className="visually-hidden"> (differs from the newest run)</span>}
    </td>
  );
}

/** Run history for the selected pool, compared with the newest run. */
export function RunComparison({ rows }: { rows: unknown[] }) {
  const { runs, unreadable } = compareRuns(rows);
  if (!runs.length) return null;
  return (
    <section className="run-comparison" aria-label="Run history">
      <h3>Run history ({runs.length})</h3>
      <p className="run-comparison-note">
        Compared with the newest run; highlighted values differ from it. Each run uses the snapshot it was frozen
        on. These are scenario results under stated assumptions, not forecasts.
      </p>
      {runs.length === 1 && <p className="run-comparison-note">Run the experiment again later to compare snapshots.</p>}
      <div className="run-table-wrap">
        <table className="run-table">
          <thead>
            <tr>
              <th scope="col">Run</th>
              <th scope="col">Snapshot</th>
              <th scope="col">Reserve</th>
              <th scope="col">24h volume</th>
              <th scope="col">Haircut</th>
              <th scope="col">Model</th>
              <th scope="col">Inputs SHA-256</th>
              <th scope="col">Adjusted reserve</th>
              <th scope="col">Compared</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id}>
                <th scope="row">{when(run.createdAt)}</th>
                <Cell run={run} field="snapshot">
                  {run.snapshotSequence === null ? "missing" : `#${run.snapshotSequence}`} {short(run.snapshotHash)}
                </Cell>
                <Cell run={run} field="reserveUsd">{usd(run.reserveUsd)}</Cell>
                <Cell run={run} field="volume24hUsd">{usd(run.volume24hUsd)}</Cell>
                <Cell run={run} field="haircutPercent">{run.haircutPercent === null ? "missing" : `${run.haircutPercent}%`}</Cell>
                <Cell run={run} field="modelVersion">{run.modelVersion ?? "missing"}</Cell>
                <Cell run={run}><span className="mono">{short(run.inputsHash)}</span></Cell>
                <Cell run={run}>{usd(run.adjustedReserveUsd)}</Cell>
                <Cell run={run}>{differenceSummary(run)}</Cell>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {unreadable > 0 && <p className="run-comparison-note">{unreadable} run record(s) could not be read and are not shown.</p>}
    </section>
  );
}
