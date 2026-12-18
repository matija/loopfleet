// Compare view (PRD M7): every run bound to one task, side by side, each with
// the diff it produced against its base (final shadow ref). The app never scores
// or judges — it shows what each run made. "Use this run" merges the chosen run's
// branch into the repo's current branch by default (one descriptive squashed commit),
// or into a custom branch you name, and marks the run accepted. Read-only
// otherwise.
//
// Reuses the Diff component from the run timeline (same per-file summary +
// collapsible patch) and the run-view header/status vocabulary. Consumes only
// pre-existing commands: `compare_task` and `use_run`.

import { useEffect, useState } from "react";
import { compareTask } from "../commands";
import { normalizeDisplayText } from "../displayText";
import type { CompareView as Compare, RunCompare } from "../types";
import { Diff, WorktreeReclaimed } from "./RunTimeline";
import { UseRun } from "./UseRun";
import { isActiveRun, isMergedRun, RUN_STATUS_LABEL } from "../status";

export function CompareView({
  nonce,
  planId,
  taskAnchor,
  taskText,
  onClose,
  onAccepted,
  toolbarActions,
}: {
  nonce: number;
  planId: string;
  taskAnchor: string;
  taskText: string;
  onClose: () => void;
  // Called after a run is accepted so the plan's derived status can refresh.
  onAccepted: (runId: string) => void;
  // The toolbar's action-slot DOM node. Each run's Accept ("Use this run")
  // button portals there instead of rendering inline.
  toolbarActions: HTMLElement | null;
}) {
  const [compare, setCompare] = useState<Compare | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let obsolete = false;
    compareTask(planId, taskAnchor)
      .then((result) => {
        if (obsolete) return;
        setCompare(result);
        setError(null);
      })
      .catch((e) => {
        if (!obsolete) setError(String(e));
      });
    return () => { obsolete = true; };
  }, [planId, taskAnchor, nonce]);

  return (
    <section className="run-view">
      <header className="run-view__head">
        <button className="run-view__back" onClick={onClose}>
          ← Back
        </button>
        <div className="run-view__ident">
          <span
            className="run-view__task"
            title={normalizeDisplayText(taskText)}
          >
            {normalizeDisplayText(taskText)}
          </span>
          <span className="run-view__meta">
            {compare ? compare.runs.length : "…"}{" "}
            {compare && compare.runs.length === 1 ? "run" : "runs"} · compare
          </span>
        </div>
      </header>

      <div className="run-view__stream run-view__stream--full compare">
        {error ? (
          <p className="panel__error">{error}</p>
        ) : !compare ? (
          <p className="run-view__empty">Loading runs…</p>
        ) : compare.runs.length === 0 ? (
          <p className="run-view__empty">
            No runs on this task yet. Launch one from the plan to compare.
          </p>
        ) : (
          <div className="compare__runs">
            {compare.runs.map((run) => (
              <RunColumn
                key={run.run_id}
                run={run}
                onAccepted={() => {
                  setCompare((current) => current ? {
                    ...current,
                    runs: current.runs.map((candidate) => candidate.run_id === run.run_id
                      ? { ...candidate, accepted: true }
                      : candidate),
                  } : current);
                  onAccepted(run.run_id);
                }}
                toolbarActions={toolbarActions}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

// One run's column: identity, status, its produced diff, and the "use this run"
// merge control.
function RunColumn({
  run,
  onAccepted,
  toolbarActions,
}: {
  run: RunCompare;
  onAccepted: () => void;
  toolbarActions: HTMLElement | null;
}) {
  return (
    <div className={`compare__run${run.accepted ? " compare__run--accepted" : ""}`}>
      <header className="compare__run-head">
        <span className={`run-view__status status-pill status-pill--${run.status}`}>
          {run.accepted ? "Merged" : RUN_STATUS_LABEL[run.status]}
        </span>
        <span className="compare__run-id" title={run.run_id}>
          {run.run_id.slice(0, 8)}
        </span>
        <span className="compare__run-agent">{run.agent}</span>
        {run.accepted && <span className="compare__accepted">✓ merged</span>}
      </header>

      {!isActiveRun(run.status) && run.worktree_path === null && (
        <WorktreeReclaimed className="compare__reclaimed" />
      )}

      {run.final_ref ? (
        <Diff diff={run.diff} />
      ) : (
        <p className="timeline__no-diff">
          This run produced no snapshot — nothing to diff.
        </p>
      )}

      <UseRun
        runId={run.run_id}
        mergeable={run.status === "completed" && run.final_ref !== null}
        accepted={isMergedRun(run)}
        onAccepted={onAccepted}
        actionsPortal={toolbarActions}
      />
    </div>
  );
}
