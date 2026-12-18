# Loopfleet state machines

Use this map to find where a transition belongs. It covers the desktop app, agent transports and persisted work. Each row groups a workflow by the identity it tracks. A machine can live in an enum, an ordered decision, a collection of pending operations, or the lifetime of a resource. Repeated controls share a row. Build and release scripts are outside this map.

## Following a run

1. [LaunchControl](../frontend/src/components/PlanView.tsx) checks usage. A blocked prompt can start immediately, cancel, or schedule a fresh run for a known reset. Repair keeps its source run.
2. [spawn_run](../src-tauri/src/lib.rs) resolves the project, plan and task, creates the worktree and records the run. It registers Stop and Tap before emitting `run_started`. The command reply and event can describe the same run. [runRegistry](../frontend/src/runRegistry.ts) inserts each run ID once.
3. [run_loop](../crates/core/src/run_loop.rs) verifies an agent result and captures a snapshot. A pass can retry within the same run. A scheduled resume creates a new run ID. A terminal run stays terminal.
4. `run_status` switches the open pane to history and triggers a metadata read. Merge acceptance is separate from completion. Only a verified, completed, unaccepted run with a snapshot can merge.
5. [derive_status](../crates/core/src/task_status.rs) projects the whole run history onto a task. A later failed attempt cannot undo an accepted run.

## Runner and agents

Paths in this section are relative to [crates](../crates). The desktop coordinator is [src-tauri/src/lib.rs](../src-tauri/src/lib.rs).

| Machine | Owner | Transitions and guards |
| --- | --- | --- |
| Run lifecycle | `core/src/supervisor.rs`, `store/src/runs.rs` | `RunState` allows queued → running → completed, failed, blocked, stopped or limit-reached. Desktop launches insert running directly. Startup fails interrupted active rows. |
| Launch admission | `spawn_run` | Validate pass count and adapter → check concurrency, project, plan and unique anchor → prepare worktree, sandbox and captured inputs → register run. |
| Repair | `repair_run`, `spawn_run`, `gitx/src/worktree.rs` | Failed or blocked source → validate binding and current task → fork available changes → linked attempt with fresh evidence. A limited repair carries the link into its next attempt. Repairs skip auto-merge. |
| Preflight | `core/src/run_loop.rs` | Run checks once before any pass. Failure blocks, cancellation stops, recording failure fails. No agent pass is spent on a blocked preflight. |
| Agent pass | `PassOutcome` in `core/src/run_loop.rs` | Start eligible to retry. A limit notice carries an optional reset. A blocked result or verified handoff supersedes the notice. Stop takes precedence before snapshot. Snapshot failure fails the run. Only retry can spend another pass. |
| Handoff and verification | `core/src/execution.rs`, `core/src/progress.rs` | Read the pass-specific result → combine mandatory and supplied checks → run unique commands until failure → record evidence and feedback. Missing checks or failed recording prevent verification. |
| Process ownership | `core/src/supervisor.rs`, `execution.rs`, `sandbox/src/lib.rs` | Render confinement → spawn process group → wait, stop or time out → terminate and reap. Agent and check processes have separate lifetimes. |
| Adapter discovery | `adapters/src/discovery.rs`, `lib.rs` | Probe executable and version → unavailable, notes only or live steering. The chosen adapter owns its capability during a pass. |
| Codex | `adapters/src/codex.rs` | Initialize → start thread → start turn → active turn → completion or protocol failure. Correlate steering by request and turn ID. |
| pi | `adapters/src/pi.rs` | Configure steering → prompt → ready or handled → settled. A pending request occupies the single steering slot. A plain agent end cannot substitute for settlement. |
| Claude and Cursor | `adapters/src/claude.rs`, `cursor.rs` | Spawn → parse stream → terminal event or unexpected exit. Each mapper translates provider events separately. |
| Tap delivery | `core/src/tap.rs`, `run_loop.rs`, `frontend/src/status.ts` | Acknowledged steering → steered. Rejection or unavailable steering → queued → delivered in a later prompt. Lost acknowledgement → unknown. A queued note alone never starts a pass. |
| Agent usage | `core/src/usage.rs`, `store/src/agent_usage.rs`, `publish_usage` | Reported, inferred or unknown observation → available, low, exhausted or unknown. Age and reset can invalidate a reading. A limit notice can arrive without ending a pass. |
| Event history | `store/src/event_log.rs`, `core/src/timeline.rs` | Append event → capture pass offset → partition by iteration on replay. The grid preserves the first position and timestamp for each message ID. |

## Scheduling, acceptance and storage

| Machine | Owner | Transitions and guards |
| --- | --- | --- |
| Future launch, keyed by schedule ID | `schedule_launch`, `arm_scheduled_launch`, `LaunchAction`, `store/src/scheduled_launches.rs` | Persist → wait → check usage → fire, wait again on the same ID, or drop. Cancel removes the timer. A future reset permits up to three reschedules. |
| Rate-limit resume, keyed by source run ID | `arm_resume`, `rearm_pending_resumes`, `store/src/pending_resumes.rs` | Persist buffered deadline → wait → cancel, start a new run or report failure. Restart uses the saved milliseconds. The three attempts add 60, 120 and 240 seconds respectively. Missing reset and exhausted retries are distinct. |
| Startup | `run`, [orphans.rs](../src-tauri/src/orphans.rs), `App.tsx` | Establish instance ownership → recover orphan processes and interrupted rows → sweep → rearm schedules. The dock signals listener readiness. Recovery has a five-second fallback. Window visibility has its own readiness signal. |
| Autopilot recovery | `rearm_scheduled_launches`, `answer_autopilot_prompt` | Manual schedules rearm on restart. Recovered auto-advance waits for an answer. The oldest eligible prompt can resume immediately or be discarded. |
| Auto-merge | `core/src/autopilot.rs`, `spawn_run` | Check settings, completion, acceptance, snapshot and Git state → countdown → revalidate in the shared merge path → accepted or failure. |
| Merge | `merge_and_accept_run`, `gitx/src/merge.rs` | Serialize eligibility check through acceptance. Merge into the current branch or a named target → record acceptance → optional cleanup. A cleanup error leaves acceptance intact. |
| Plan continuation | `core/src/autopilot.rs`, `continue_plan` | Manual continuation can pick a blocked task. Auto-advance stops at a blocker, checks capacity and existing schedules, and schedules the next unstarted task after an automatic merge. |
| Git work | `gitx/src/actor.rs`, `worktree.rs`, `shadow.rs` | Serialize mutation requests. Add or fork a checkout → snapshot per pass → retain or reap. A snapshot reference and a live checkout have different lifetimes. |
| Retention | `reap_run`, `sweep_worktrees`, `sweep_worktrees_now` | Active, in-use, pending and retained work have cleanup guards. Age-based sweeps protect blocked work. Reaped history can still be inspected. Log cleanup is a separate choice. |
| Project | `register_project`, `project_removal_preview`, `remove_project` | Register → preview removal → reject active work or cancel pending work, clean up and delete project records. Remove its session entries only after success. |
| Plan parsing and sync | `core/src/plan.rs`, `overview.rs`, `store/src/plans.rs` | Track code fences and checkbox continuations → sync present and absent anchors → detect wholesale replacement and retire invalid positional hints. |
| Historical binding | `core/src/task_binding.rs` | Exact → unique legacy text → eligible nearby position → unbound. Text wins a disagreement. Overview and reports expose drift. |
| Task projection | `core/src/task_status.rs`, `overview.rs` | In priority order, accepted run → completed awaiting review → active → latest blocked → authored checkmark → not started. Failed and blocked source IDs drive repair controls. |
| Proposal ownership | `propose_plan`, `plan_edit_apply`, `plan_edit_discard`, `core/src/safe_file.rs` | Temporary worktree → pending edit ID → guarded replacement or discard → cleanup. A failed replacement returns the proposal to the pending map. |
| Archive | `core/src/archive.rs`, `store/src/plans.rs` | Preview → validate name, active runs and destination → move file → rekey persisted plan history. |

## Desktop interactions

Paths below are relative to [frontend/src](../frontend/src). View files live in [components](../frontend/src/components).

| Machine | Owner | Transitions and guards |
| --- | --- | --- |
| Project selection and routing | `App.tsx`, `lastProject.ts` | Load → empty, error or restore known project → plan, task, run, compare or settings. Back resolves the run's project when available. |
| Register and remove | `AddProject.tsx`, `App.tsx` | Picker → cancel, register or error. Removal has separate preview, confirm, busy and error states anchored to a project. |
| Plan availability | `PlanSurface.tsx`, `PlanTree.tsx`, `TaskTab.tsx`, `planHealth.ts` | Load → unavailable, no plans, no tasks or populated. A same-project background refresh keeps the current pane mounted. An explicit document change reloads it. |
| Create PRD | `CreatePrd.tsx` | Discover agents → brief → generate → review → save or discard. Retry discovery on failure. Discard abandoned proposals on unmount. |
| Edit and archive | `PrdView.tsx`, `PrdActivity.tsx`, `archiveName.ts` | Instructions → running → review → apply or discard. Archive uses preview → confirm → submit. Progress and validation belong to the selected plan. |
| Launch control | `launchState.ts`, `PlanView.tsx`, `launchPrefs.ts` | Restore project preferences → options or usage check → blocked, launching or scheduling → feedback. Probe failure or timeout permits launch. Only one operation occupies the control. |
| Session dock | `runRegistry.ts`, `App.tsx`, `RunDock.tsx` | Schedule → update deadline or remove on fire, cancel or drop. Run → finish → seen, merge or dismiss. Late metadata cannot undo acceptance. Timers display time, backend events decide whether work started. |
| Live view and history | `LiveRunView.tsx`, `RunTimeline.tsx`, `DataGrid.tsx` | Subscribe by run → accumulate events and files → follow tail or pause scrolling → switch to persisted events, diff and iteration pages on completion. |
| Steering UI | `TapComposer.tsx`, `CommandPalette.tsx`, `status.ts` | Choose active run → draft → send or retry → observe delivery by message ID. Dock and replay share the delivery rule. |
| Review and export | `CompareView.tsx`, `UseRun.tsx`, `ExportButton.tsx` | Load candidates → select target → merge, retry or show accepted. Export opens a save dialog and handles cancellation separately from failure. |
| Attention | `App.tsx`, `Toasts.tsx`, `notify_run_terminal` | Background finish can request OS attention. Focus acknowledges the badge. Opening a run clears its own unseen marker. Command errors expire or dismiss independently. |
| Cache and refresh | `commands.ts`, `appData.ts`, `agentUsage.ts`, `AgentStatusPanel.tsx` | Coalesce in-flight overviews, retain successful settings and catalog reads, refresh on save or probe. Usage subscribers share pushed observations and clock ticks. |
| Preferences and cleanup | `SettingsPanel.tsx`, `SandboxOverrides.tsx`, `retention.ts` | Load → edit or reset → save → feedback. Project write paths, retention and a requested sweep have separate operations. |
| Update | `UpdateNotice.tsx` | Background or manual check → current, available or error → dismiss or install → relaunch or retry. |
| Navigation and layout | `CommandPalette.tsx`, `shortcuts.ts`, `sidebarCollapse.ts`, `taskExpand.ts`, `themes.ts` | Open, filter, select or dismiss. Sidebar, dock, task expansion and theme have independent persisted choices. |
| Input and focus | `Popover.tsx`, `CrumbMenu.tsx`, `Select.tsx`, `NumberField.tsx`, `RunDock.tsx` | Open → navigate, type ahead or hover → commit or dismiss. Popovers restore focus on Escape or outside click. Numeric drafts commit, clamp or revert on blur. |

## Checking changes

Run `npm run verify` for the frontend build, tests, UI checks, Rust workspace tests and Clippy. For a change to event order, start with `frontend/src/runRegistry.test.ts`. For an agent handoff, start with the scripted adapter in `crates/core/src/run_loop.rs`. Keep [event payloads](../frontend/src/types.ts), [listeners](../frontend/src/events.ts) and their Rust emitters together when changing a transition.
