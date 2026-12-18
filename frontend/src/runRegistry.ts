import { isActiveRun, nextDelivery } from "./status";
import type { Delivery, RunIdentity, RunStartedPayload, RunStatus, RunStatusPayload, UserMessage } from "./types";

/// One run tracked by the dock. Seeded at launch, its `status` updated from the
/// `run_status` stream.
export type ActiveRun = {
  taps?: Record<string, Delivery>;
  runId: string;
  projectName: string;
  taskText: string;
  agent: string;
  /// Model override the run was launched with, "" for the agent's own default.
  model?: string;
  /// The project + task this run is bound to — carried so a finished run can be
  /// re-launched (e.g. retrying a rate-limited run). Optional so runs seeded from
  /// sources without the identity still render; retry is gated on both being set.
  projectId?: string;
  taskAnchor?: string;
  /// Max passes the loop was launched with. Optional so runs seeded from
  /// sources without the count still render.
  maxIterations?: number;
  /// Epoch ms captured when the run was launched, so a running run can show how
  /// long it has been going (session-scoped — runs don't survive a restart).
  startedAt: number;
  finishedAt?: number;
  status: RunStatus;
  unseen?: boolean;
  /// Set on a `limit-reached` run when the backend has scheduled an automatic
  /// re-run for it (`scheduled_resume`), carrying the epoch ms it fires at.
  /// Cleared when the resume fires or is cancelled.
  pendingResume?: { resumeAt: number };
  /// Whether the run has been accepted ("use this run" merged it into a
  /// branch). Read from the run's detail once it reaches a terminal status —
  /// `undefined` while the run is still active or its detail hasn't loaded.
  accepted?: boolean;
  /// Whether the run produced something to merge: at least one iteration has a
  /// shadow ref. Read alongside `accepted` from the run's detail — `undefined`
  /// until then, so "not known yet" stays distinct from "nothing to merge".
  mergeable?: boolean;
  /// Set on a `limit-reached` run when the backend's automatic resume chain hit
  /// its attempt cap: no further re-run is coming, so the chip reads "retries
  /// exhausted" instead of a resume time. Mutually exclusive with
  /// `pendingResume` — exhaustion means nothing was scheduled.
  resumeExhausted?: boolean;
  /// Set on a run whose fired auto-merge attempt failed (`auto_merge_failed`),
  /// carrying the backend's stated reason. The toast raised at the same time
  /// auto-dismisses; this is the marker that survives so the failure isn't
  /// missed. Cleared by merging the run another way ("use this run").
  autoMergeFailed?: { reason: string };
};

export type PendingLaunch = {
  id: number;
  projectId: string;
  projectName: string;
  taskText: string;
  /// Epoch ms the launch is booked to fire at.
  launchAt: number;
  /// What scheduled this launch — `"manual"` (the "run when the limit
  /// resets" path) or `"auto_advance"` (autopilot chaining the plan's next
  /// task after the current run finishes). Mirrors
  /// `ScheduledLaunchPayload.origin`; drives the chip's icon/label and
  /// whether the plan name is surfaced inline instead of only in the tooltip.
  origin: string;
};

type Schedule = Omit<PendingLaunch, "projectName">;
type Registry = { runs: ActiveRun[]; pendingLaunches: Schedule[] };
export const emptyRegistry: Registry = { runs: [], pendingLaunches: [] };

type Action =
  | { type: "scheduled"; launch: Schedule }
  | { type: "labeled"; id: number; taskText: string }
  | { type: "unscheduled"; id: number }
  | { type: "started"; run: ActiveRun; origin: RunStartedPayload["origin"] }
  | { type: "status"; payload: RunStatusPayload; open: boolean; at: number }
  | { type: "message"; runId: string; message: UserMessage }
  | { type: "metadata"; runId: string; accepted: boolean; mergeable: boolean }
  | { type: "accepted" | "seen" | "dismissed"; runId: string }
  | { type: "mergeFailed"; runId: string; reason: string }
  | { type: "resume"; runId: string; resumeAt?: number; restored?: RunIdentity | null }
  | { type: "removedProject"; projectId: string };

export function runEntry(runId: string, run: RunIdentity, startedAt: number): ActiveRun {
  return {
    runId,
    projectId: run.project_id,
    projectName: run.repo_path.replace(/\/+$/, "").split("/").at(-1) || run.repo_path,
    taskAnchor: run.task_anchor,
    taskText: run.task_text,
    agent: run.agent,
    model: run.model ?? "",
    maxIterations: run.max_iterations,
    startedAt,
    status: "running",
  };
}

export function runRegistry(state: Registry, action: Action): Registry {
  const { runs, pendingLaunches } = state;
  function update(runId: string, change: (run: ActiveRun) => ActiveRun): Registry {
    const index = runs.findIndex((run) => run.runId === runId);
    if (index < 0) return state;
    const run = change(runs[index]);
    if (run === runs[index]) return state;
    const next = runs.slice();
    next[index] = run;
    return { ...state, runs: next };
  }

  switch (action.type) {
    case "scheduled": {
      const { launch } = action;
      const existing = pendingLaunches.find((item) => item.id === launch.id);
      return { runs, pendingLaunches: existing
        ? pendingLaunches.map((item) => item === existing ? { ...launch, taskText: item.taskText } : item)
        : [...pendingLaunches, launch] };
    }
    case "labeled":
      return { runs, pendingLaunches: pendingLaunches.map((item) =>
        item.id === action.id ? { ...item, taskText: action.taskText } : item) };
    case "unscheduled":
      return { runs, pendingLaunches: pendingLaunches.filter((item) => item.id !== action.id) };
    case "started": {
      const { run, origin } = action;
      const next = origin.kind === "scheduled"
        ? runRegistry(state, { type: "unscheduled", id: origin.id })
        : origin.kind === "resume"
          ? runRegistry(state, { type: "resume", runId: origin.run_id })
          : state;
      if (next.runs.some((item) => item.runId === run.runId)) return next;
      return { ...next, runs: [run, ...next.runs] };
    }
    case "status": {
      const { run_id, status, resume_exhausted } = action.payload;
      return update(run_id, (run) => {
        if (!isActiveRun(run.status) || status === "queued") return run;
        return { ...run, status, finishedAt: isActiveRun(status) ? undefined : action.at, unseen: !isActiveRun(status) && !action.open,
          resumeExhausted: status === "limit-reached" && resume_exhausted };
      });
    }
    case "message":
      return update(action.runId, (run) => {
        const { id, delivery } = action.message;
        return { ...run, taps: { ...run.taps, [id]: nextDelivery(run.taps?.[id], delivery) } };
      });
    case "metadata":
      return update(action.runId, (run) => {
        const accepted = run.accepted || action.accepted;
        return { ...run, accepted, mergeable: action.mergeable,
          autoMergeFailed: accepted ? undefined : run.autoMergeFailed };
      });
    case "accepted":
      return update(action.runId, (run) => ({ ...run, accepted: true, autoMergeFailed: undefined }));
    case "mergeFailed":
      return update(action.runId, (run) => run.accepted ? run : { ...run, autoMergeFailed: { reason: action.reason } });
    case "resume":
      if (action.restored && action.resumeAt !== undefined && !runs.some((run) => run.runId === action.runId)) {
        const run = runEntry(action.runId, action.restored, 0);
        return { ...state, runs: [...runs, { ...run, status: "limit-reached", pendingResume: { resumeAt: action.resumeAt } }] };
      }
      return update(action.runId, (run) => run.status !== "limit-reached" || run.resumeExhausted
        ? run : { ...run, pendingResume: action.resumeAt === undefined ? undefined : { resumeAt: action.resumeAt } });
    case "seen":
      return update(action.runId, (run) => run.unseen ? { ...run, unseen: false } : run);
    case "dismissed":
      return { ...state, runs: runs.filter((run) => run.runId !== action.runId) };
    case "removedProject":
      return {
        runs: runs.filter((run) => run.projectId !== action.projectId),
        pendingLaunches: pendingLaunches.filter((item) => item.projectId !== action.projectId),
      };
  }
}
