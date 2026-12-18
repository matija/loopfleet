import { describe, expect, it } from "vitest";
import { runEntry, runRegistry, emptyRegistry } from "./runRegistry";
import { canMergeFromDock } from "./status";
import { currentMessageRows } from "./components/DataGrid";
import type { RunStatus, UserMessage } from "./types";

const identity = {
  project_id: "p", repo_path: "/tmp/example/", task_anchor: "task", task_text: "Run tests",
  agent: "codex", model: "custom", max_iterations: 3,
};
const run = runEntry("r", identity, 100);
const start = { type: "started", run, origin: { kind: "manual" } } as const;
const active = runRegistry(emptyRegistry, start);
const launch = { id: 8, projectId: "p", taskText: "task", launchAt: 100, origin: "manual" };
const scheduled = runRegistry(emptyRegistry, { type: "scheduled", launch });

function finish(status: RunStatus, open = false, exhausted = false) {
  return runRegistry(active, {
    type: "status", payload: { run_id: "r", status, resume_exhausted: exhausted }, open, at: 200,
  });
}

describe("session runs", () => {
  it.each(["failed", "blocked", "completed", "stopped", "limit-reached"] as const)(
    "keeps %s after duplicate starts, acknowledgement and late status events", (status) => {
      const ended = finish(status);
      expect(ended.runs[0]).toMatchObject({ status, finishedAt: 200, unseen: true });
      expect(runRegistry(ended, start)).toBe(ended);
      const seen = runRegistry(ended, { type: "seen", runId: "r" });
      expect(seen.runs[0].unseen).toBe(false);
      for (const late of [status, "running", "queued"] as const) {
        expect(runRegistry(seen, {
          type: "status", payload: { run_id: "r", status: late, resume_exhausted: false }, open: false, at: 300,
        })).toBe(seen);
      }
      expect(finish(status, true).runs[0].unseen).toBe(false);
    },
  );

  it("preserves acceptance against stale metadata and failed automatic attempts", () => {
    const failure = { type: "mergeFailed", runId: "r", reason: "dirty" } as const;
    const metadata = { type: "metadata", runId: "r", accepted: false, mergeable: true } as const;
    const failed = runRegistry(finish("completed"), failure);
    expect(failed.runs[0].autoMergeFailed?.reason).toBe("dirty");
    expect(canMergeFromDock(runRegistry(failed, metadata).runs[0])).toBe(true);
    const accepted = runRegistry(failed, { type: "accepted", runId: "r" });
    const final = runRegistry(runRegistry(accepted, metadata), failure);
    expect(final.runs[0].accepted).toBe(true);
    expect(final.runs[0].autoMergeFailed).toBeUndefined();
    expect(canMergeFromDock(final.runs[0])).toBe(false);
    const dismissed = runRegistry(final, { type: "dismissed", runId: "r" });
    expect(runRegistry(dismissed, metadata)).toEqual(emptyRegistry);
  });

  it("keeps live and replayed delivery consistent after a delayed queued event", () => {
    const message = { kind: "user_message", id: "n", text: "note" } as const;
    const queued: UserMessage = { ...message, delivery: { kind: "queued" } };
    const delivered: UserMessage = { ...message, delivery: { kind: "delivered", pass: 2 } };
    const messages = [queued, delivered, queued];
    const state = messages.reduce((s, event) => runRegistry(s, { type: "message", runId: "r", message: event }), active);
    expect(state.runs[0].taps?.n).toEqual(delivered.delivery);
    const rows = currentMessageRows(messages.map((event, seq) => ({ seq, ts: seq, event })));
    expect(rows).toEqual([{ seq: 0, ts: 0, event: delivered }]);
  });
});

describe("scheduled launches and resumes", () => {
  it("updates deadlines without losing labels and swaps the scheduled chip for its run", () => {
    const labeled = runRegistry(scheduled, { type: "labeled", id: 8, taskText: "Run tests" });
    const delayed = runRegistry(labeled, { type: "scheduled", launch: { ...launch, launchAt: 200 } });
    expect(delayed.pendingLaunches).toEqual([{ ...launch, launchAt: 200, taskText: "Run tests" }]);
    const fired = runRegistry(delayed, { ...start, origin: { kind: "scheduled", id: 8 } });
    expect(fired).toEqual(active);
    expect(fired.runs[0]).toMatchObject({ model: "custom", projectName: "example", taskText: "Run tests" });
  });

  it("ignores late labels after cancel or drop and retires only the removed project", () => {
    const dropped = runRegistry(scheduled, { type: "unscheduled", id: 8 });
    expect(runRegistry(dropped, { type: "labeled", id: 8, taskText: "late" })).toEqual(emptyRegistry);
    const other = { ...run, projectId: "q", runId: "s" };
    const both = runRegistry(runRegistry(scheduled, start), { ...start, run: other });
    expect(runRegistry(both, { type: "removedProject", projectId: "p" })).toEqual({ runs: [other], pendingLaunches: [] });
  });

  it("tracks a recovered resume until the backend starts a distinct run or clears it", () => {
    const booked = { type: "resume", runId: "r", resumeAt: 500 } as const;
    const pending = runRegistry(emptyRegistry, { ...booked, restored: identity });
    expect(pending.runs[0]).toMatchObject({ status: "limit-reached", pendingResume: { resumeAt: 500 } });
    const resumed = runRegistry(pending, { type: "started", origin: { kind: "resume", run_id: "r", attempt: 1 }, run: runEntry("next", identity, 501) });
    expect(resumed.runs.map((r) => r.status)).toEqual(["running", "limit-reached"]);
    expect(resumed.runs[1].pendingResume).toBeUndefined();
    const waiting = runRegistry(finish("limit-reached"), booked);
    expect(runRegistry(waiting, { type: "resume", runId: "r" }).runs[0].pendingResume).toBeUndefined();
    expect(runRegistry(finish("limit-reached", false, true), booked).runs[0].pendingResume).toBeUndefined();
    expect(runRegistry(active, booked)).toBe(active);
  });
});
