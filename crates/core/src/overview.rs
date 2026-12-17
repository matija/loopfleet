//! The plan overview (M4): render a project's plan(s) with a derived
//! `TaskStatus` overlay per task.
//!
//! This is the read side of the plan-centric UI. It discovers the project's plan
//! file(s) under its convention, parses each (deterministically, no inference),
//! syncs the plan + tasks into the store so runs can bind to a stable
//! `(plan_id, task_anchor)`, then joins the parsed tasks against their runs to
//! derive each task's live `TaskStatus`. The PRD is frozen — this never edits it;
//! `markdown` is the raw file for the UI to render as-is.

use std::collections::HashSet;
use std::path::Path;

use loopfleet_store::{Connection, Project};
use serde::Serialize;

use crate::plan::{discover_plans, parse_plan, ParsedTask, PlanConvention};
use crate::task_binding::{resolve as resolve_task_anchor, MatchKind};
use crate::task_status::{derive_status, TaskRun, TaskStatus};
use crate::RunState;

/// One plan rendered for the overview: its identity, raw markdown (rendered
/// as-is), and tasks with their derived status.
#[derive(Debug, Serialize)]
pub struct PlanView {
    pub plan_id: String,
    pub file_path: String,
    pub title: Option<String>,
    /// The raw plan file, for the UI to render the frozen PRD verbatim.
    pub markdown: String,
    pub tasks: Vec<TaskView>,
    /// Runs on this plan that resolve to no task at all — their history is
    /// stranded. Surfaced rather than swallowed: the tasks they belonged to
    /// otherwise read as untouched, which is indistinguishable from real work
    /// never started.
    pub unbound_runs: usize,
    /// Runs that resolved, but not by their stored anchor matching the current
    /// one — recovered via an older text form or by position. A non-zero count
    /// means this plan's anchors have drifted from what its runs were stored
    /// against.
    pub drifted_runs: usize,
}

/// One task with its authored fields plus the app-derived live state.
#[derive(Debug, Serialize)]
pub struct TaskView {
    /// The stable anchor identity — what a launched run binds to.
    pub anchor: String,
    pub line_hint: u32,
    pub text: String,
    /// Authored `- [x]` state: reads as "implemented" in the derived status
    /// (the `Accepted` baseline), and is still runnable — launching is never
    /// gated by it.
    pub checked: bool,
    pub status: TaskStatus,
    /// How many runs are bound to this task (context for the compare queue).
    pub run_count: usize,
    pub failed_run_id: Option<String>,
    pub blocked_run_id: Option<String>,
}

/// Why a plan overview could not be built.
#[derive(Debug)]
pub enum OverviewError {
    /// The project's `plan_convention` token is unrecognized.
    UnknownConvention(String),
    /// Reading a plan file (or the plans dir) failed.
    Io(std::io::Error),
    /// Persisting the synced plan/tasks or reading runs failed.
    Store(rusqlite::Error),
}

impl std::fmt::Display for OverviewError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OverviewError::UnknownConvention(c) => write!(f, "unknown plan convention: {c}"),
            OverviewError::Io(e) => write!(f, "reading plan: {e}"),
            OverviewError::Store(e) => write!(f, "persisting plan: {e}"),
        }
    }
}

impl std::error::Error for OverviewError {}

/// Whether the plan file has been replaced rather than edited: tasks were synced
/// from it before, it still holds tasks now, and not one of the previous ones
/// survived.
///
/// The two guards against a false positive matter. An empty `previous` is a plan
/// synced for the first time, which has nothing to have lost. An empty parse is
/// a file that momentarily holds no tasks — a half-written save, a plan being
/// restructured — and absence of tasks is not evidence that different ones
/// arrived. Only a full turnover between two populated task sets counts.
fn plan_was_replaced(previous: &HashSet<String>, now: &[ParsedTask]) -> bool {
    !previous.is_empty()
        && !now.is_empty()
        && !now
            .iter()
            .any(|t| previous.contains(&t.anchor.normalized_text))
}

fn sync_plan(
    conn: &Connection,
    pid: &str,
    project_id: &str,
    file_path: &str,
    tasks: &[ParsedTask],
) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    loopfleet_store::upsert_plan(&tx, pid, project_id, file_path)?;

    // Decide, before the sync overwrites the evidence, whether this file is
    // still the plan the stored tasks came from. Nothing surviving from the
    // last sync means the plan at this path was replaced — the archive-and-
    // start-the-next-one cycle a `prd`-convention project runs on — and the
    // outgoing tasks' lines stop being evidence about anything, for good.
    //
    // The decision has to be made here, and it has to stick. It cannot be
    // re-derived at read time from the runs, because the moment one run is
    // launched against the new plan its anchor matches by text and any such
    // test flips back, resurrecting every old binding.
    let mut absent = loopfleet_store::present_task_anchors(&tx, pid)?;
    let replaced = plan_was_replaced(&absent, tasks);
    for task in tasks {
        absent.remove(&task.anchor.normalized_text);
        loopfleet_store::upsert_task(
            &tx,
            pid,
            &task.anchor.normalized_text,
            task.anchor.line_hint,
            &task.text,
            task.checked,
        )?;
    }
    for anchor in absent {
        loopfleet_store::mark_task_absent(&tx, pid, &anchor, replaced)?;
    }
    tx.commit()
}

/// Build the overview for `project`: one [`PlanView`] per discovered plan file
/// (PRD convention → 0 or 1; folder convention → one per `.md`).
pub fn plan_overview(conn: &Connection, project: &Project) -> Result<Vec<PlanView>, OverviewError> {
    let convention = PlanConvention::from_token(&project.plan_convention)
        .ok_or_else(|| OverviewError::UnknownConvention(project.plan_convention.clone()))?;
    let files =
        discover_plans(Path::new(&project.repo_path), convention).map_err(OverviewError::Io)?;

    let mut views = Vec::with_capacity(files.len());
    for file in files {
        let file_path = file.to_string_lossy().into_owned();
        let markdown = std::fs::read_to_string(&file).map_err(OverviewError::Io)?;
        let parsed = parse_plan(&markdown);

        let pid = loopfleet_store::plan_id(&project.id, &file_path);
        sync_plan(conn, &pid, &project.id, &file_path, &parsed.tasks)
            .map_err(OverviewError::Store)?;

        let runs = loopfleet_store::list_runs_for_plan(conn, &pid).map_err(OverviewError::Store)?;
        let hints = loopfleet_store::task_line_hints(conn, &pid).map_err(OverviewError::Store)?;

        // Resolve each run to its task once. A stored anchor that no longer
        // matches the current derivation needs the whole task list (and its own
        // last known line) to place it, not a single equality test per task.
        //
        let mut bound: Vec<Vec<TaskRun>> = vec![Vec::new(); parsed.tasks.len()];
        let mut latest_runs = vec![None; parsed.tasks.len()];
        let mut unbound_runs = 0;
        let mut drifted_runs = 0;
        for r in &runs {
            let Some(state) = RunState::from_token(&r.status) else {
                continue;
            };
            match resolve_task_anchor(
                &parsed.tasks,
                &r.task_anchor,
                hints.get(&r.task_anchor).copied(),
            ) {
                Some(res) => {
                    if res.kind != MatchKind::Exact || res.position_disagreed {
                        drifted_runs += 1;
                    }
                    latest_runs[res.task_index] = Some(r);
                    bound[res.task_index].push(TaskRun {
                        state,
                        accepted: r.accepted,
                    });
                }
                None => unbound_runs += 1,
            }
        }

        let tasks = parsed
            .tasks
            .iter()
            .zip(bound)
            .zip(latest_runs)
            .map(|((t, task_runs), latest)| TaskView {
                anchor: t.anchor.normalized_text.clone(),
                line_hint: t.anchor.line_hint,
                text: t.text.clone(),
                checked: t.checked,
                status: derive_status(&task_runs, t.checked),
                run_count: task_runs.len(),
                blocked_run_id: latest
                    .filter(|r| r.status == "blocked" && derive_status(&task_runs, t.checked) == TaskStatus::Blocked)
                    .map(|r| r.id.clone()),
                failed_run_id: latest
                    .filter(|r| r.status == "failed" && derive_status(&task_runs, t.checked) == TaskStatus::NotStarted)
                    .map(|r| r.id.clone()),
            })
            .collect();
        // Implemented tasks (Accepted — either an accepted run or an authored
        // `- [x]`) sink below not-yet-implemented ones so the work left to do
        // reads first; document order is preserved within each group.
        let mut tasks: Vec<TaskView> = tasks;
        tasks.sort_by_key(|t| t.status == TaskStatus::Accepted);

        views.push(PlanView {
            plan_id: pid,
            file_path,
            title: parsed.title,
            markdown,
            tasks,
            unbound_runs,
            drifted_runs,
        });
    }
    Ok(views)
}

#[cfg(test)]
mod tests {
    use super::*;
    use loopfleet_store::NewRun;

    /// A project whose repo dir holds a PRD.md, registered in the store.
    fn project_with_prd(conn: &Connection, prd: &str) -> (Project, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("PRD.md"), prd).unwrap();
        let project = Project {
            id: "proj".into(),
            repo_path: dir.path().to_string_lossy().into_owned(),
            plan_convention: "prd".into(),
        };
        conn.execute(
            "INSERT INTO projects (id, repo_path, plan_convention) VALUES (?1, ?2, ?3)",
            rusqlite::params![project.id, project.repo_path, project.plan_convention],
        )
        .unwrap();
        (project, dir)
    }

    fn run_row(pid: &str, anchor: &str, status: &str) -> NewRun {
        NewRun {
            id: format!("run-{anchor}-{status}"),
            plan_id: pid.into(),
            task_anchor: anchor.into(),
            agent: "claude".into(),
            model: None,
            worktree_path: "/wt".into(),
            branch: "agent/x".into(),
            sb_profile: "/p.sb".into(),
            progress_path: "/prog.md".into(),
            max_iterations: 3,
            status: status.into(),
        }
    }

    #[test]
    fn a_run_on_the_new_plan_does_not_resurrect_the_old_plan_s_bindings() {
        // The regression a first attempt at this shipped with. Deciding at read
        // time whether the file is "still the same plan" by asking if any run's
        // anchor matches by text works exactly until the first run is launched
        // against the new plan: that run's anchor matches, the test flips, and
        // every old run is positionally rebound. The plan reads correctly once,
        // then reverts the moment it is used.
        //
        // Recording the decision when the replacement is observed is what makes
        // it hold. Nothing a later run does can put those lines back in play.
        let conn = loopfleet_store::open(":memory:").unwrap();
        let (project, dir) =
            project_with_prd(&conn, "# Old\n- [ ] ship the widget\n- [ ] ship the gadget\n");

        let views = plan_overview(&conn, &project).unwrap();
        let plan_id = views[0].plan_id.clone();
        for anchor in ["ship the widget", "ship the gadget"] {
            let run = run_row(&plan_id, anchor, "completed");
            loopfleet_store::insert_run(&conn, &run).unwrap();
            loopfleet_store::set_run_accepted(&conn, &run.id).unwrap();
        }

        std::fs::write(
            dir.path().join("PRD.md"),
            "# New\n- [ ] add a theme picker\n- [ ] remove the brand mark\n",
        )
        .unwrap();
        // The replacement is observed here.
        let views = plan_overview(&conn, &project).unwrap();
        assert!(views[0].tasks.iter().all(|t| t.status == TaskStatus::NotStarted));

        // Now work actually starts on the new plan: one run against one of its
        // tasks, which of course matches by text.
        let run = run_row(&plan_id, "add a theme picker", "completed");
        loopfleet_store::insert_run(&conn, &run).unwrap();
        loopfleet_store::set_run_accepted(&conn, &run.id).unwrap();

        let views = plan_overview(&conn, &project).unwrap();
        let v = &views[0];
        let picker = v.tasks.iter().find(|t| t.anchor == "add a theme picker").unwrap();
        let mark = v.tasks.iter().find(|t| t.anchor == "remove the brand mark").unwrap();
        // The task that was actually run is accepted, by its own run and nothing
        // else; the untouched one is still untouched.
        assert_eq!(picker.status, TaskStatus::Accepted);
        assert_eq!(picker.run_count, 1);
        assert_eq!(mark.status, TaskStatus::NotStarted);
        assert_eq!(mark.run_count, 0);
        assert_eq!(v.unbound_runs, 2);
    }

    #[test]
    fn a_reworded_task_still_recovers_its_runs_by_position() {
        // The case the positional signal exists for, and the reason a replaced
        // plan is distinguished from an edited one rather than the signal simply
        // being removed. One task is rewritten past all textual recognition
        // while the rest of the plan stands; its line is still good evidence.
        let conn = loopfleet_store::open(":memory:").unwrap();
        let (project, dir) = project_with_prd(
            &conn,
            "# Plan\n- [ ] ship the widget\n- [ ] ship the gadget\n- [ ] ship the doohickey\n",
        );

        let views = plan_overview(&conn, &project).unwrap();
        let plan_id = views[0].plan_id.clone();
        let run = run_row(&plan_id, "ship the gadget", "completed");
        loopfleet_store::insert_run(&conn, &run).unwrap();
        loopfleet_store::set_run_accepted(&conn, &run.id).unwrap();

        // Same plan, one task reworded in place. Its neighbours survive, so this
        // is an edit and not a replacement.
        std::fs::write(
            dir.path().join("PRD.md"),
            "# Plan\n- [ ] ship the widget\n- [ ] deliver the contraption\n- [ ] ship the doohickey\n",
        )
        .unwrap();

        let views = plan_overview(&conn, &project).unwrap();
        let v = &views[0];
        let reworded = v
            .tasks
            .iter()
            .find(|t| t.anchor == "deliver the contraption")
            .unwrap();
        assert_eq!(reworded.status, TaskStatus::Accepted);
        assert_eq!(reworded.run_count, 1);
        assert_eq!(v.unbound_runs, 0);
        // Recovered by a signal other than an exact anchor match: the plan's
        // anchors have drifted, and the count is how that is surfaced.
        assert_eq!(v.drifted_runs, 1);
    }

    #[test]
    fn a_replaced_plan_does_not_inherit_the_previous_plan_s_accepted_runs() {
        // The archive-and-start-the-next-one cycle, which is how a project at
        // the `prd` convention moves from one plan to the next: PRD.md is
        // rewritten in place, so the plan id — derived from the path — carries
        // the finished plan's runs onto a plan nobody has started.
        //
        // Every ingredient for a misbinding is present: the old task rows are
        // still stored (upsert_task never deletes) with the lines they sat on,
        // those lines land inside the new file, and no new task matches any
        // stored anchor by text. Without the per-plan gate on the positional
        // signal, the new tasks read as accepted work.
        let conn = loopfleet_store::open(":memory:").unwrap();
        let (project, dir) =
            project_with_prd(&conn, "# Old\n- [ ] ship the widget\n- [ ] ship the gadget\n");

        let views = plan_overview(&conn, &project).unwrap();
        let plan_id = views[0].plan_id.clone();
        for anchor in ["ship the widget", "ship the gadget"] {
            let run = run_row(&plan_id, anchor, "completed");
            loopfleet_store::insert_run(&conn, &run).unwrap();
            loopfleet_store::set_run_accepted(&conn, &run.id).unwrap();
        }

        // The finished plan is archived by hand and a new one written in its
        // place. Same path, same plan id, same two lines — different plan.
        std::fs::write(
            dir.path().join("PRD.md"),
            "# New\n- [ ] add a theme picker\n- [ ] remove the brand mark\n",
        )
        .unwrap();

        let views = plan_overview(&conn, &project).unwrap();
        let v = &views[0];
        assert_eq!(v.tasks.len(), 2);
        for t in &v.tasks {
            assert_eq!(
                t.status,
                TaskStatus::NotStarted,
                "{} inherited a previous plan's run",
                t.anchor
            );
            assert_eq!(t.run_count, 0);
        }
        // The old runs are not silently dropped either: they are stranded, and
        // the count says so. Drift is for anchors that moved within a plan, not
        // for runs belonging to a plan that is gone.
        assert_eq!(v.unbound_runs, 2);
        assert_eq!(v.drifted_runs, 0);
    }

    #[test]
    fn overlays_derived_status_and_syncs_tasks() {
        let conn = loopfleet_store::open(":memory:").unwrap();
        let (project, _dir) =
            project_with_prd(&conn, "# Plan\n- [ ] alpha\n- [ ] beta\n- [x] gamma\n");

        // First call syncs the plan + tasks; no runs yet. alpha/beta are
        // not-started; gamma is authored-checked → Accepted (implemented).
        let views = plan_overview(&conn, &project).unwrap();
        assert_eq!(views.len(), 1);
        let v = &views[0];
        assert_eq!(v.title.as_deref(), Some("Plan"));
        assert!(v.markdown.contains("- [ ] alpha"));
        assert_eq!(v.tasks.len(), 3);
        let gamma = v.tasks.iter().find(|t| t.anchor == "gamma").unwrap();
        assert!(gamma.checked);
        assert_eq!(gamma.status, TaskStatus::Accepted);
        // Implemented tasks sink below not-yet-implemented ones: alpha, beta,
        // then gamma — even though gamma is authored-third, it's last here.
        assert_eq!(v.tasks[0].anchor, "alpha");
        assert_eq!(v.tasks[1].anchor, "beta");
        assert_eq!(v.tasks[2].anchor, "gamma");

        // A completed run on "alpha" → completed-unaccepted overlay on re-read.
        loopfleet_store::insert_run(&conn, &run_row(&v.plan_id, "alpha", "completed")).unwrap();
        loopfleet_store::insert_run(&conn, &run_row(&v.plan_id, "beta", "running")).unwrap();

        let changes = conn.total_changes();
        let views = plan_overview(&conn, &project).unwrap();
        assert_eq!(conn.total_changes(), changes);
        let tasks = &views[0].tasks;
        let alpha = tasks.iter().find(|t| t.anchor == "alpha").unwrap();
        let beta = tasks.iter().find(|t| t.anchor == "beta").unwrap();
        let gamma = tasks.iter().find(|t| t.anchor == "gamma").unwrap();
        assert_eq!(alpha.status, TaskStatus::CompletedUnaccepted);
        assert_eq!(alpha.run_count, 1);
        assert_eq!(beta.status, TaskStatus::InProgress);
        assert_eq!(gamma.status, TaskStatus::Accepted);
        // gamma (implemented) still sinks below alpha/beta (not implemented).
        assert_eq!(tasks.last().unwrap().anchor, "gamma");
    }

    #[test]
    fn sync_only_writes_changed_tasks() {
        let conn = loopfleet_store::open(":memory:").unwrap();
        let (project, dir) = project_with_prd(&conn, "- [ ] **One** old\n- [ ] Two\n- [ ] Three\n");
        let pid = plan_overview(&conn, &project).unwrap().remove(0).plan_id;
        let path = dir.path().join("PRD.md");
        let changes = conn.total_changes();
        std::fs::write(&path, "- [ ] **One** new\n- [ ] Two\n- [ ] Three\n").unwrap();
        plan_overview(&conn, &project).unwrap();
        assert_eq!(conn.total_changes() - changes, 1);
        let one = loopfleet_store::load_task(&conn, &pid, "one")
            .unwrap()
            .unwrap();
        assert_eq!(one.text, "**One** new");

        std::fs::write(&path, "- [ ] **One** new\n- [x] Two\n").unwrap();
        plan_overview(&conn, &project).unwrap();
        assert_eq!(conn.total_changes() - changes, 3);
        assert_eq!(
            loopfleet_store::task_count_for_plan(&conn, &pid).unwrap(),
            2
        );
        assert!(
            loopfleet_store::load_task(&conn, &pid, "two")
                .unwrap()
                .unwrap()
                .checked
        );

        std::fs::write(&path, "- [ ] **One** new\n- [x] Two\n- [ ] Three\n").unwrap();
        plan_overview(&conn, &project).unwrap();
        assert_eq!(conn.total_changes() - changes, 4);
        assert_eq!(
            loopfleet_store::task_count_for_plan(&conn, &pid).unwrap(),
            3
        );
    }

    #[test]
    fn failed_sync_preserves_previous_tasks() {
        let conn = loopfleet_store::open(":memory:").unwrap();
        let (project, dir) = project_with_prd(&conn, "- [ ] One\n");
        let pid = plan_overview(&conn, &project).unwrap().remove(0).plan_id;
        conn.execute_batch(
            "CREATE TRIGGER reject_removal BEFORE UPDATE OF present ON tasks
             WHEN NEW.present = 0 BEGIN SELECT RAISE(ABORT, 'rejected'); END",
        )
        .unwrap();
        std::fs::write(dir.path().join("PRD.md"), "- [ ] Two\n").unwrap();
        assert!(matches!(
            plan_overview(&conn, &project),
            Err(OverviewError::Store(_))
        ));
        assert_eq!(
            loopfleet_store::present_task_anchors(&conn, &pid).unwrap(),
            HashSet::from(["one".to_owned()])
        );
        assert_eq!(
            loopfleet_store::task_line_hints(&conn, &pid).unwrap()["one"],
            1
        );
        assert!(loopfleet_store::load_task(&conn, &pid, "two")
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_run_stored_under_an_older_anchor_still_binds_to_its_task() {
        // The regression this guards: an accepted run whose stored anchor
        // predates a change in how anchors are derived. Left unresolved, its
        // task reads NotStarted — finished work looking untouched.
        let conn = loopfleet_store::open(":memory:").unwrap();
        let prd = "# Plan\n\
                   - [ ] **Add the widget to\n  the registry.**\n  Rationale here.\n";
        let (project, _dir) = project_with_prd(&conn, prd);
        let pid = loopfleet_store::plan_id(&project.id, &format!("{}/PRD.md", project.repo_path));

        // Simulate the older sync: the anchor truncated at its first physical
        // line, which is what the run's FK points at.
        let legacy = "**add the widget to";
        loopfleet_store::upsert_plan(&conn, &pid, &project.id, "unused").unwrap();
        loopfleet_store::upsert_task(&conn, &pid, legacy, 2, "**Add the widget to", false).unwrap();
        let run = run_row(&pid, legacy, "completed");
        loopfleet_store::insert_run(&conn, &run).unwrap();
        loopfleet_store::set_run_accepted(&conn, &run.id).unwrap();

        let views = plan_overview(&conn, &project).unwrap();
        let v = &views[0];
        assert_eq!(v.tasks.len(), 1);
        let task = &v.tasks[0];
        // The current anchor is the bold span; the old run binds to it anyway.
        assert_eq!(task.anchor, "add the widget to the registry.");
        assert_eq!(task.status, TaskStatus::Accepted);
        assert_eq!(task.run_count, 1);
        // Bound, but not by its stored anchor — reported, not swallowed.
        assert_eq!(v.drifted_runs, 1);
        assert_eq!(v.unbound_runs, 0);
    }

    #[test]
    fn a_run_matching_nothing_is_counted_as_unbound() {
        let conn = loopfleet_store::open(":memory:").unwrap();
        let (project, _dir) = project_with_prd(&conn, "# Plan\n- [ ] alpha\n");
        let views = plan_overview(&conn, &project).unwrap();
        let pid = views[0].plan_id.clone();

        // A task that has since vanished from the file entirely.
        loopfleet_store::upsert_task(&conn, &pid, "long gone", 400, "long gone", false).unwrap();
        loopfleet_store::insert_run(&conn, &run_row(&pid, "long gone", "completed")).unwrap();

        let v = &plan_overview(&conn, &project).unwrap()[0];
        // Neither signal reaches: the text matches nothing and line 400 is far
        // outside the positional window. The run is reported as stranded rather
        // than pinned onto the unrelated task that happens to survive.
        assert_eq!(v.unbound_runs, 1);
        assert_eq!(v.drifted_runs, 0);
        assert_eq!(v.tasks[0].run_count, 0);
        assert_eq!(v.tasks[0].status, TaskStatus::NotStarted);
    }

    #[test]
    fn missing_prd_yields_no_plans() {
        let conn = loopfleet_store::open(":memory:").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let project = Project {
            id: "proj".into(),
            repo_path: dir.path().to_string_lossy().into_owned(),
            plan_convention: "prd".into(),
        };
        conn.execute(
            "INSERT INTO projects (id, repo_path, plan_convention) VALUES (?1, ?2, ?3)",
            rusqlite::params![project.id, project.repo_path, project.plan_convention],
        )
        .unwrap();
        assert!(plan_overview(&conn, &project).unwrap().is_empty());
    }

    #[test]
    fn rejects_unknown_convention() {
        let conn = loopfleet_store::open(":memory:").unwrap();
        let project = Project {
            id: "proj".into(),
            repo_path: "/nope".into(),
            plan_convention: "bogus".into(),
        };
        assert!(matches!(
            plan_overview(&conn, &project),
            Err(OverviewError::UnknownConvention(_))
        ));
    }
}
