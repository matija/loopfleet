import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  useCallback,
  useEffect,
  useRef,
  useReducer,
  useState,
  type ComponentType,
} from "react";
import {
  acknowledgeRuns,
  answerAutopilotPrompt,
  cancelScheduledLaunch,
  cancelScheduledResume,
  launchRun,
  listProjects,
  planOverview,
  projectRemovalPreview,
  removeProject,
  runMetadata,
  stopRun,
  useRun,
} from "./commands";
import { taskSummary } from "./displayText";
import {
  marksNoTasks,
  planHealth,
  planHealthTitle,
  type PlanHealth,
} from "./planHealth";
import {
  onAutoMergeFailed,
  onAutopilotResumePrompt,
  onMenuAbout,
  onMenuCheckUpdates,
  onRunEvent,
  onRunStatus,
  onScheduledLaunch,
  onScheduledLaunchCancelled,
  onScheduledLaunchDropped,
  onRunStarted,
  onAutoMerged,
  onResumeFailed,
  onScheduledResume,
  onScheduledResumeCancelled,
} from "./events";
import type {
  AutopilotResumePromptPayload,
  Project,
  ProjectRemovalPreview,
} from "./types";
import { isActiveRun } from "./status";
import { AppShell } from "./components/AppShell";
import { AddProject, pickAndRegisterProject } from "./components/AddProject";
import { PromptEmptyState } from "./components/EmptyState";
import { ProjectStart } from "./components/ProjectStart";
import { AgentStatusPanel } from "./components/AgentStatusPanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { SandboxBoundaryPanel } from "./components/SandboxBoundaryPanel";
import type { CompareTarget, LaunchedRun } from "./components/PlanView";
import { PlanSurface } from "./components/PlanSurface";
import { PlanTree } from "./components/PlanTree";
import { TaskTab } from "./components/TaskTab";
import { emptyRegistry, runEntry, runRegistry, type ActiveRun } from "./runRegistry";
import { RunDock } from "./components/RunDock";
import { LiveRunView } from "./components/LiveRunView";
import { RunTimeline } from "./components/RunTimeline";
import { CompareView } from "./components/CompareView";
import { About } from "./components/About";
import { Toasts, useToasts } from "./components/Toasts";
import { UpdateNotice, useAppUpdater } from "./components/UpdateNotice";
import { Toolbar } from "./components/Toolbar";
import { CrumbMenu, type CrumbMenuOption } from "./components/CrumbMenu";
import { Button, IconButton } from "./components/Button";
import { Popover } from "./components/Popover";
import {
  ChevronRightIcon,
  DiffIcon,
  FolderIcon,
  PanelBottomIcon,
  PanelLeftIcon,
  PlayIcon,
  SearchIcon,
  TrashIcon,
  type IconProps,
} from "./components/Icon";
import {
  CommandPalette,
  type PaletteOpenTask,
} from "./components/CommandPalette";
import { useSidebarCollapsed } from "./sidebarCollapse";
import { matchShortcut, shortcutEventFromDOM } from "./shortcuts";
import {
  readLastProject,
  writeLastProject,
  clearLastProject,
} from "./lastProject";
import {
  applyTheme,
  readStoredThemeId,
  storeThemeId,
  themeAppearance,
  type ThemeId,
} from "./themes";

const SIDEBAR_HIDDEN_KEY = "loopfleet.sidebar.hidden";
const DOCK_COLLAPSED_KEY = "loopfleet.dock.collapsed";

function readSidebarHidden(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_HIDDEN_KEY) === "true";
  } catch {
    return false;
  }
}

function readDockCollapsed(): boolean {
  try {
    return localStorage.getItem(DOCK_COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

// A run streams live while active; once terminal, its persisted timeline (with
// per-iteration events and diffs) is the surface. Opening a run from the dock
// picks the right one by status, and a still-open live view flips to the
// timeline automatically when the run ends (`isActiveRun`, from status.ts).

// --- View model ------------------------------------------------------------
//
// The main pane shows exactly one view at a time, driven by a single `view`
// state. Selecting a project opens its plan; opening a task / run / compare
// replaces the current view; the in-view "← Back" control returns to the
// selected project's plan (or the overview when no project is selected). The
// sidebar's plan tree and the bottom run dock are the always-present navigators.

type SettingsSection = "agents" | "defaults" | "sandbox";

type View =
  | { kind: "start" }
  | { kind: "settings" }
  | { kind: "plan"; projectId: string }
  | {
      kind: "task";
      projectId: string;
      planId: string;
      taskAnchor: string;
      taskText: string;
    }
  | { kind: "run"; runId: string }
  | { kind: "compare"; projectId?: string; planId: string; taskAnchor: string; taskText: string };

// Composition root. Loads registered projects into the sidebar (connections
// analog) and hosts a single main pane whose content follows `view`. The dock
// spans the bottom as the global run surface.
export default function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  // The connections list is itself an async surface: until the first
  // `listProjects` resolves, an empty `projects` must read as "loading", not as
  // the "No projects yet" empty state — and a load failure must surface, not be
  // masked by that same empty state. `projectsLoaded`/`projectsError` split the
  // three, mirroring the loaded+error pattern every other panel uses.
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<View>({ kind: "start" });
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>("defaults");
  // Set by the command palette's "Archive plan" action: the plan to jump
  // straight into the archive confirmation for once PlanSurface/PrdView have
  // switched to the PRD view for its project. Cleared once consumed.
  const [pendingArchivePlanId, setPendingArchivePlanId] = useState<
    string | null
  >(null);
  // Bumped by clicking a plan title in the sidebar tree: PlanSurface reads it
  // as "open the PRD view", the document form of the plan just clicked.
  const [prdFocusNonce, setPrdFocusNonce] = useState(0);
  // The picked palette. Seeded from localStorage rather than the default so a
  // reload doesn't briefly re-render in dark before the stored value lands —
  // the inline script in index.html has already set data-theme to this same
  // value, so the first React paint agrees with the first browser paint.
  const [themeId, setThemeId] = useState<ThemeId>(readStoredThemeId);
  const [projectFilter, setProjectFilter] = useState("");
  const [projectSearchActive, setProjectSearchActive] = useState(false);
  // The project a removal confirmation is open for — null when no row's
  // remove affordance has been clicked. Only one row's confirmation can be
  // open at a time, so a single anchor ref suffices for the Popover.
  const [removeTarget, setRemoveTarget] = useState<Project | null>(null);
  const removeAnchorRef = useRef<HTMLButtonElement | null>(null);
  // Every sidebar row's trash button, keyed by project id — populated as rows
  // mount. Lets the ⌘K palette's "Remove project" action anchor the same
  // confirmation to the matching row without needing a click event of its own.
  const removeButtonsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  // The counts fetched for `removeTarget` (plans/runs/worktrees), loaded on
  // open so the dialog can name what's about to go. Undefined while loading,
  // null on fetch failure (the dialog still lets the user cancel).
  const [removePreview, setRemovePreview] = useState<
    ProjectRemovalPreview | undefined | null
  >(undefined);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  // App-level command errors surface as transient toasts, not a persistent
  // banner. Contextual form errors stay inline in their own components.
  const { toasts, push: pushError, dismiss: dismissToast } = useToasts();
  const updater = useAppUpdater(pushError);
  const checkForUpdates = updater.checkNow;
  const [{ runs, pendingLaunches }, dispatch] = useReducer(runRegistry, emptyRegistry);
  // Bumped to force the plan overview to refetch after a run is accepted (its
  // derived TaskStatus changes).
  const [planNonce, setPlanNonce] = useState(0);
  // Per-project plan health, keyed by project id, for the sidebar's "no tasks"
  // marker. Only projects whose overview loaded appear here — a missing entry
  // means "not known yet", which shows no marker rather than a wrong one.
  const [health, setHealth] = useState<Record<string, PlanHealth>>({});
  // ⌘K command palette — global keyboard-first navigator across projects,
  // tasks, runs, and quick actions. Toggled by Cmd/Ctrl-K anywhere.
  const [paletteOpen, setPaletteOpen] = useState(false);
  // The About panel, opened only from the app menu — there is no in-app
  // affordance for it, which is where macOS users look for it anyway.
  const [aboutOpen, setAboutOpen] = useState(false);
  // Whole-sidebar visibility — separate from the "Projects" disclosure above.
  // persisted so the collapsed layout survives a reload.
  const [sidebarHidden, setSidebarHidden] = useState(readSidebarHidden);
  // Collapsed state of the run dock — separate from the sidebar toggle above.
  // Toggled by the panel-bottom button in the toolbar's trailing slot, and
  // persisted so the collapsed dock survives a reload.
  const [dockCollapsed, setDockCollapsed] = useState(readDockCollapsed);
  // Collapsed state of the "Projects" section disclosure, persisted so a
  // reload keeps the sidebar the way it was left.
  const [projectsCollapsed, toggleProjectsCollapsed] =
    useSidebarCollapsed("projects");
  // The toolbar's action-slot DOM node (Toolbar's ref), threaded down to
  // whichever view is open so its primary action button(s) can portal there —
  // Run/Compare for a task, Stop for a live run, Use run/Retry for a finished
  // run, Accept for a compare. Starts null until Toolbar's first commit.
  const [toolbarActionsEl, setToolbarActionsEl] =
    useState<HTMLDivElement | null>(null);
  // The toolbar's filter-slot DOM node, threaded down to LiveRunView so its
  // task pill / event filter / freshness / agent pill can portal there —
  // folding that per-tab strip into the shell's single toolbar. Starts null
  // until Toolbar's first commit.
  const [toolbarFilterEl, setToolbarFilterEl] =
    useState<HTMLDivElement | null>(null);

  const loadProjects = useCallback(() => {
    setProjectsLoaded(false);
    setProjectsError(null);
    return listProjects()
      .then((ps) => {
        setProjects(ps);
        setProjectsLoaded(true);
        const lastId = readLastProject();
        const restored = lastId ? ps.find((p) => p.id === lastId) : undefined;
        if (restored) {
          setSelectedId(restored.id);
          setView((cur) => cur.kind === "start" ? { kind: "plan", projectId: restored.id } : cur);
        } else {
          setSelectedId(null);
          clearLastProject();
        }
      })
      .catch((e) => {
        setProjectsError(String(e));
        setProjectsLoaded(true);
      });
  }, []);

  useEffect(() => { void loadProjects(); }, [loadProjects]);

  // Mirrors the sidebar selection into localStorage so a reload can restore
  // it (see the `listProjects` effect above) — gated on `projectsLoaded` so
  // the initial `selectedId === null` before the first load doesn't clear a
  // previously stored id out from under the restore read.
  useEffect(() => {
    if (!projectsLoaded || projectsError) return;
    if (selectedId) writeLastProject(selectedId);
    else clearLastProject();
  }, [selectedId, projectsLoaded, projectsError]);

  // Classify every project's plans so a repo with no plan file — or a plan
  // with no tasks — is visible in the list without clicking into it. Each
  // overview is fetched independently and failures are simply left unclassified
  // (the plan tree reports the error once the project is opened), so one bad
  // repo can't blank the markers for the rest.
  useEffect(() => {
    let cancelled = false;
    for (const p of projects) {
      planOverview(p.id)
        .then((plans) => {
          if (cancelled) return;
          setHealth((cur) => ({ ...cur, [p.id]: planHealth(plans) }));
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [projects]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    planOverview(selectedId).then((plans) => {
      if (!cancelled) setHealth((current) => ({ ...current, [selectedId]: planHealth(plans) }));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [selectedId, planNonce]);

  // The run currently shown in the main pane, read live from event handlers
  // (below) without re-subscribing. A run finishing while it is the open view is
  // already seen, so it never gets flagged for attention.
  const openRunIdRef = useRef<string | null>(null);

  // Read a run's persisted detail into its dock entry: whether it was accepted,
  // and whether it produced anything to merge (any iteration with a shadow
  // ref). Only meaningful once the run has ended — an active run's iterations
  // are still being written — so this is called on terminal status only, and a
  // failure just leaves both flags `undefined` ("not known") rather than
  // asserting a wrong one.
  const refreshRunOutcome = useCallback((runId: string) => {
    runMetadata(runId)
      .then(({ accepted, mergeable }) => {
        dispatch({ type: "metadata", runId, accepted, mergeable });
      })
      .catch(() => {});
  }, []);

  // The dock's merge action: "use this run" against the current branch, no
  // target-branch detour. On success the chip's `accepted` flag flips (which
  // also retires the action, per `canMergeFromDock`) and the plan overview
  // refetches, since accepting a run changes what the plan shows. A failure is
  // an app-level command error, so it goes to the toast lane.
  const markRunAccepted = useCallback((runId: string) => {
    dispatch({ type: "accepted", runId });
    setPlanNonce((n) => n + 1);
  }, []);

  const mergeRunFromDock = useCallback(
    async (runId: string) => {
      try {
        await useRun(runId, null);
        markRunAccepted(runId);
      } catch (e) {
        pushError(String(e));
      }
    },
    [pushError, markRunAccepted],
  );

  const [resumePrompt, setResumePrompt] =
    useState<AutopilotResumePromptPayload | null>(null);
  const resumePromptAnchorRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const listeners = [
      onRunStarted((p) => {
        dispatch({
          type: "started",
          origin: p.origin,
          run: runEntry(p.run_id, p.run, Date.now()),
        });
        setDockCollapsed(false);
        if (p.origin.kind !== "manual") setPlanNonce((n) => n + 1);
      }),
      onRunEvent(({ run_id, event }) => {
        if (event.kind === "user_message") dispatch({ type: "message", runId: run_id, message: event });
      }),
      onRunStatus((payload) => {
        dispatch({ type: "status", payload, at: Date.now(), open: openRunIdRef.current === payload.run_id });
        if (!isActiveRun(payload.status)) {
          refreshRunOutcome(payload.run_id);
          setPlanNonce((n) => n + 1);
        }
      }),
      onAutoMerged(markRunAccepted),
      onAutoMergeFailed(({ run_id, reason }) => {
        dispatch({ type: "mergeFailed", runId: run_id, reason });
        pushError(reason);
      }),
      onScheduledResume(({ run_id, resume_at, restored }) => {
        dispatch({ type: "resume", runId: run_id, resumeAt: resume_at, restored });
      }),
      onScheduledResumeCancelled(({ run_id }) => dispatch({ type: "resume", runId: run_id })),
      onResumeFailed(({ run_id, reason }) => {
        dispatch({ type: "resume", runId: run_id });
        pushError(reason);
      }),
      onScheduledLaunch((p) => {
        dispatch({
          type: "scheduled",
          launch: {
            id: p.id,
            projectId: p.project_id,
            taskText: p.task_anchor,
            launchAt: Date.parse(p.launch_at),
            origin: p.origin,
          },
        });
        planOverview(p.project_id).then((plans) => {
          const plan = plans.find((item) => item.plan_id === p.plan_id);
          const task = plan?.tasks.find((item) => item.anchor === p.task_anchor);
          if (task) dispatch({ type: "labeled", id: p.id, taskText: task.text });
        }).catch(() => {});
      }),
      onScheduledLaunchCancelled(({ id }) => dispatch({ type: "unscheduled", id })),
      onScheduledLaunchDropped(({ id, reason }) => {
        dispatch({ type: "unscheduled", id });
        pushError(reason);
      }),
      onAutopilotResumePrompt(setResumePrompt),
    ];
    let disposed = false;
    void Promise.all(listeners).then(() => {
      if (!disposed) return emit("dock-ready");
    }).catch((e) => pushError(String(e)));
    return () => {
      disposed = true;
      for (const listener of listeners) void listener.then((unlisten) => unlisten());
    };
  }, [markRunAccepted, pushError, refreshRunOutcome]);

  const answerResumePrompt = useCallback(
    (accept: boolean) => {
      if (!resumePrompt) return;
      setResumePrompt(null);
      answerAutopilotPrompt(resumePrompt.scheduled_launch_id, accept).catch((e) => pushError(String(e)));
    },
    [resumePrompt, pushError],
  );

  // The two app-menu items the Rust side owns. Each only announces itself; what
  // it opens lives here, next to the state it touches.
  useEffect(() => {
    const un = onMenuAbout(() => setAboutOpen(true));
    return () => {
      void un.then((f) => f());
    };
  }, []);

  useEffect(() => {
    const un = onMenuCheckUpdates(() => void checkForUpdates());
    return () => {
      void un.then((f) => f());
    };
  }, [checkForUpdates]);

  useEffect(() => {
    function onFocus() {
      acknowledgeRuns().catch(() => {});
    }
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // Global shortcuts (⌘K palette, ⌘B sidebar, ⌘, run defaults) dispatched
  // from the registry in shortcuts.ts. preventDefault stops e.g. the
  // browser's default "focus search" behavior on Ctrl-K.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      switch (matchShortcut(shortcutEventFromDOM(e))) {
        case "commandPalette":
          e.preventDefault();
          setPaletteOpen((o) => !o);
          break;
        case "toggleSidebar":
          e.preventDefault();
          setSidebarHidden((h) => !h);
          break;
        case "openSettings":
          e.preventDefault();
          openSettings("defaults");
          break;
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_HIDDEN_KEY, String(sidebarHidden));
    } catch {
      // localStorage unavailable (private mode, quota) — the toggle just
      // doesn't persist across reloads.
    }
  }, [sidebarHidden]);

  useEffect(() => {
    try {
      localStorage.setItem(DOCK_COLLAPSED_KEY, String(dockCollapsed));
    } catch {
      // localStorage unavailable (private mode, quota) — the toggle just
      // doesn't persist across reloads.
    }
  }, [dockCollapsed]);

  // Applies the theme and persists the pick. Runs on mount too, which is what
  // makes the app self-correcting: if index.html's bootstrap was skipped or
  // wrote a stale id, `applyTheme` resolves and rewrites data-theme here.
  useEffect(() => {
    applyTheme(themeId);
    storeThemeId(themeId);
    // The window's frame is drawn by the OS, not by the stylesheet: with an
    // overlay title bar, macOS still paints a hairline along the window's top
    // edge, in whatever appearance the window wears. Left on the system
    // appearance, a dark palette gets a white line across the top — so the
    // native appearance follows the palette.
    void getCurrentWindow()
      .setTheme(themeAppearance(themeId))
      .catch(() => {
        // Not fatal: the app is themed either way, only the window frame
        // stays on the system appearance.
      });
  }, [themeId]);

  const toggleSidebarHidden = useCallback(() => setSidebarHidden((h) => !h), []);
  const toggleDockCollapsed = useCallback(() => setDockCollapsed((c) => !c), []);

  const selected = projects.find((p) => p.id === selectedId) ?? null;
  // A connection's status dot lights while any of its runs is active. The dock
  // registry tags runs by project name (the only project handle it carries), so
  // the match is by repo name.
  const activeProjectNames = new Set(
    runs.filter((r) => isActiveRun(r.status)).map((r) => r.projectName),
  );
  const q = projectFilter.trim().toLowerCase();
  // The filter narrows both projects (by path) and, within the open connection,
  // its tasks (in PlanTree). The selected project stays pinned so its tree keeps
  // filtering tasks even when the query doesn't match its path.
  const visibleProjects = q
    ? projects.filter(
        (p) => p.id === selectedId || p.repo_path.toLowerCase().includes(q),
      )
    : projects;
  // The dock highlights whichever run is currently shown in the main pane.
  const selectedRunId = view.kind === "run" ? view.runId : null;
  // Keep the ref the run-status handler reads in sync with the open view.
  openRunIdRef.current = selectedRunId;

  // Open a run in the main pane and acknowledge it — opening a finished run is
  // the per-run counterpart to acknowledge-on-focus, clearing its attention
  // marker (and, since opening a run implies the window is focused, the same
  // OS-level dock badge/attention signal). Shared by the dock and the ⌘K palette.
  const openRun = useCallback((runId: string) => {
    setView({ kind: "run", runId });
    dispatch({ type: "seen", runId });
    acknowledgeRuns().catch(() => {});
  }, []);

  const goBack = useCallback(() => {
    if (view.kind === "plan" || view.kind === "settings" || view.kind === "start") return;
    const projectId = view.kind === "task" ? view.projectId
      : view.kind === "run" ? runs.find((run) => run.runId === view.runId)?.projectId
      : view.projectId;
    const destination = projectId ?? selectedId;
    setPrdFocusNonce(0);
    setPendingArchivePlanId(null);
    setSelectedId(destination);
    setView(destination ? { kind: "plan", projectId: destination } : { kind: "start" });
  }, [view, runs, selectedId]);

  // A launched run joins the dock, tagged with the project it ran against.
  const onLaunch = useCallback(
    (run: LaunchedRun) => {
      const projectName = run.projectName ?? (selected ? repoName(selected.repo_path) : "project");
      dispatch({
        type: "started",
        origin: { kind: "manual" },
        run: {
          runId: run.runId,
          projectName,
          taskText: run.taskText,
          agent: run.agent,
          model: run.model,
          maxIterations: run.maxIterations,
          startedAt: Date.now(),
          status: "running",
          projectId: run.projectId ?? selected?.id,
          taskAnchor: run.taskAnchor,
        },
      });
      setDockCollapsed(false);
      if (run.repairOf) {
        setPlanNonce((n) => n + 1);
        openRun(run.runId);
      }
    },
    [selected, openRun],
  );

  // Retry a finished run: re-launch the same task with the same agent + passes.
  // The control behind a rate-limited run's "Retry now" — its project/task
  // identity rides the dock entry, so this works from the run view without a
  // plan open. The fresh run joins the dock and opens as the live view.
  const onRetry = useCallback(
    async (run: ActiveRun) => {
      if (!run.projectId || !run.taskAnchor) return;
      const maxIterations = run.maxIterations ?? 1;
      try {
        const detail = await runMetadata(run.runId);
        const runId = await launchRun({
          planId: detail.plan_id,
          projectId: run.projectId,
          taskAnchor: run.taskAnchor,
          agent: run.agent,
          model: run.model,
          maxIterations,
        });
        onLaunch({
          runId,
          projectName: run.projectName,
          taskText: run.taskText,
          agent: run.agent,
          model: run.model ?? "",
          maxIterations,
          projectId: run.projectId,
          taskAnchor: run.taskAnchor,
        });
        openRun(runId);
      } catch (e) {
        pushError(String(e));
      }
    },
    [onLaunch, openRun, pushError],
  );

  // Selecting a project opens its plan in the main pane.
  function selectProject(id: string) {
    setSelectedId(id);
    setPrdFocusNonce(0);
    setPendingArchivePlanId(null);
    setView({ kind: "plan", projectId: id });
  }

  // Opens the remove-project confirmation for `p`, anchored to the row's own
  // trash button, and kicks off the preview fetch it names counts from.
  function openRemoveProject(p: Project, anchor: HTMLButtonElement) {
    removeAnchorRef.current = anchor;
    setRemoveTarget(p);
    setRemovePreview(undefined);
    setRemoveError(null);
    projectRemovalPreview(p.id)
      .then(setRemovePreview)
      .catch(() => setRemovePreview(null));
  }

  function closeRemoveProject() {
    setRemoveTarget(null);
    setRemovePreview(undefined);
    setRemoveError(null);
  }

  // Confirms removal of `removeTarget`: on success drops it from the sidebar
  // list and returns to the overview, since the plan/task view it might have
  // been showing no longer has a project behind it.
  async function confirmRemoveProject() {
    if (!removeTarget) return;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      await removeProject(removeTarget.id);
      const removedId = removeTarget.id;
      dispatch({ type: "removedProject", projectId: removedId });
      setProjects((prev) => prev.filter((p) => p.id !== removedId));
      setSelectedId((cur) => (cur === removedId ? null : cur));
      if (readLastProject() === removedId) clearLastProject();
      setView({ kind: "start" });
      closeRemoveProject();
    } catch (e) {
      setRemoveError(String(e));
    } finally {
      setRemoveBusy(false);
    }
  }

  // A newly registered project joins the list, becomes the selection, and opens
  // its plan.
  function onAdded(p: Project) {
    setProjects((prev) =>
      prev.some((x) => x.id === p.id) ? prev : [...prev, p],
    );
    setSelectedId(p.id);
    setView({ kind: "plan", projectId: p.id });
  }

  // ⌘K palette actions. Each opens the match in the main pane and closes the
  // palette. Opening a task also selects its project so the sidebar tree stays
  // in sync. The "add project" action reuses the shared pick-and-register flow.
  const paletteOpenProject = useCallback(
    (id: string) => selectProject(id),
    [],
  );
  const paletteOpenTask = useCallback((t: PaletteOpenTask) => {
    setSelectedId(t.projectId);
    setView({
      kind: "task",
      projectId: t.projectId,
      planId: t.planId,
      taskAnchor: t.taskAnchor,
      taskText: t.taskText,
    });
  }, []);
  const paletteOpenRun = useCallback(
    (runId: string) => openRun(runId),
    [openRun],
  );
  const paletteAddProject = useCallback(() => {
    pickAndRegisterProject()
      .then((p) => {
        if (p) onAdded(p);
      })
      .catch((e) => pushError(String(e)));
  }, [pushError]);
  const openSettings = useCallback((section?: SettingsSection) => {
    setView({ kind: "settings" });
    if (section) setSettingsSection(section);
  }, []);
  // Opens the same remove-project confirmation as the sidebar's trash icon,
  // anchored to that project's own (always-mounted) sidebar row button.
  // Jumps to the project's plan, switches to its PRD view, and starts the
  // archive flow for `planId` — the palette's disabled/enabled check already
  // confirmed the plan exists and has no active run.
  // Opens a plan as a document: selects its project's plan pane and forces the
  // PRD view. Shared by the sidebar tree's plan-title click.
  const openPlanPrd = useCallback((projectId: string) => {
    setSelectedId(projectId);
    setView({ kind: "plan", projectId });
    setPrdFocusNonce((n) => n + 1);
  }, []);
  const paletteArchivePlan = useCallback((projectId: string, planId: string) => {
    setSelectedId(projectId);
    setView({ kind: "plan", projectId });
    setPendingArchivePlanId(planId);
  }, []);
  const paletteRemoveProject = useCallback(
    (id: string) => {
      const p = projects.find((x) => x.id === id);
      const anchor = removeButtonsRef.current.get(id);
      if (p && anchor) openRemoveProject(p, anchor);
    },
    [projects],
  );

  return (
    <AppShell
      onOpenSettings={() => openSettings()}
      sidebarHidden={sidebarHidden}
      notice={null}
      dock={
        <RunDock
          runs={runs}
          pendingLaunches={pendingLaunches.map((launch) => {
            const project = projects.find((item) => item.id === launch.projectId);
            return { ...launch, projectName: project ? repoName(project.repo_path) : launch.projectId };
          })}
          selectedRunId={selectedRunId}
          collapsed={dockCollapsed}
          onOpen={openRun}
          onStop={(id) => {
            stopRun(id).catch((e) => pushError(String(e)));
          }}
          onDismiss={(id) => {
            dispatch({ type: "dismissed", runId: id });
            if (view.kind === "run" && view.runId === id) goBack();
          }}
          onCancelResume={(id) => {
            cancelScheduledResume(id).catch((e) => pushError(String(e)));
          }}
          onCancelLaunch={(id) => {
            cancelScheduledLaunch(id).catch((e) => pushError(String(e)));
          }}
          onMerge={mergeRunFromDock}
        />
      }
      sidebar={
        <>
          <div className="sidebar__section-head">
            <button
              type="button"
              className="sidebar__section-label sidebar__section-label--disclosure"
              aria-expanded={!projectsCollapsed}
              onClick={toggleProjectsCollapsed}
            >
              <ChevronRightIcon size={12} className="disclosure__chevron" />
              Projects
            </button>
            <AddProject onAdded={onAdded} compact />
          </div>
          {!projectsCollapsed && projects.length > 0 && (
            <div className="sidebar__search">
              <svg
                className="sidebar__search-icon"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <circle
                  cx="7"
                  cy="7"
                  r="4.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
                <path
                  d="M10.5 10.5L14 14"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
              {projectSearchActive || projectFilter ? (
                <input
                  className="sidebar__search-input"
                  type="text"
                  autoFocus
                  placeholder="Filter projects…"
                  aria-label="Filter projects"
                  value={projectFilter}
                  onChange={(e) => setProjectFilter(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && projectFilter) {
                      e.preventDefault();
                      e.stopPropagation();
                      setProjectFilter("");
                    }
                  }}
                  onBlur={() => {
                    if (!projectFilter) setProjectSearchActive(false);
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="sidebar__search-label"
                  onClick={() => setProjectSearchActive(true)}
                  onFocus={() => setProjectSearchActive(true)}
                >
                  Filter projects
                </button>
              )}
              {projectFilter && (
                <button
                  type="button"
                  className="sidebar__search-clear"
                  aria-label="Clear filter"
                  onClick={() => setProjectFilter("")}
                >
                  ×
                </button>
              )}
            </div>
          )}
          {projectsCollapsed ? null : !projectsLoaded ? (
            <div className="sidebar__empty">Loading projects…</div>
          ) : projectsError ? (
            <div className="sidebar__empty sidebar__empty--error">
              Couldn’t load projects: {projectsError}
            </div>
          ) : projects.length === 0 ? (
            <div className="sidebar__empty">
              No projects
            </div>
          ) : visibleProjects.length === 0 ? (
            <div className="sidebar__empty">
              No projects match “{projectFilter.trim()}”.
            </div>
          ) : (
            <div className="sidebar__list">
              {visibleProjects.map((p) => (
                <div key={p.id}>
                  <div
                    className="project-item"
                    role="button"
                    tabIndex={0}
                    title={p.repo_path}
                    aria-current={p.id === selectedId}
                    onClick={() => selectProject(p.id)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        selectProject(p.id);
                      }
                    }}
                  >
                    <FolderIcon size={16} className="project-item__icon" />
                    <span
                      className={`project-item__dot${
                        activeProjectNames.has(repoName(p.repo_path))
                          ? " project-item__dot--active"
                          : ""
                      }`}
                    />
                    <span className="project-item__name">
                      {repoName(p.repo_path)}
                    </span>
                    {(() => {
                      const h = health[p.id];
                      if (!h || !marksNoTasks(h)) return null;
                      return (
                        <span
                          className="project-item__flag"
                          title={planHealthTitle(h) ?? undefined}
                        >
                          {h === "no-plan" ? "No plan" : "No tasks"}
                        </span>
                      );
                    })()}
                    <span className="project-item__trail">
                      <IconButton
                        icon={TrashIcon}
                        aria-label={`Remove ${repoName(p.repo_path)}`}
                        className="project-row__remove"
                        buttonRef={(el) => {
                          if (el) removeButtonsRef.current.set(p.id, el);
                          else removeButtonsRef.current.delete(p.id);
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          openRemoveProject(p, e.currentTarget);
                        }}
                      />
                    </span>
                  </div>
                  {removeTarget?.id === p.id && (
                    <Popover
                      open
                      onClose={closeRemoveProject}
                      anchorRef={removeAnchorRef}
                      role="dialog"
                      aria-label={`Remove ${repoName(p.repo_path)}`}
                      className="remove-project"
                      scrim
                    >
                      <p className="remove-project__title">
                        Remove {repoName(p.repo_path)}?
                      </p>
                      <p className="remove-project__path">{p.repo_path}</p>
                      {removePreview === undefined ? (
                        <p className="remove-project__loading">
                          Loading…
                        </p>
                      ) : removePreview === null ? (
                        <p className="remove-project__loading">
                          Counts unavailable — removal still proceeds.
                        </p>
                      ) : (
                        <ul className="remove-project__counts">
                          <li>
                            {removePreview.plans}{" "}
                            {removePreview.plans === 1 ? "plan" : "plans"}
                          </li>
                          <li>
                            {removePreview.total_runs}{" "}
                            {removePreview.total_runs === 1
                              ? "run"
                              : "runs"}{" "}
                            across {removePreview.tasks_with_runs}{" "}
                            {removePreview.tasks_with_runs === 1
                              ? "task"
                              : "tasks"}
                          </li>
                          <li>
                            {removePreview.worktrees_on_disk}{" "}
                            {removePreview.worktrees_on_disk === 1
                              ? "worktree"
                              : "worktrees"}{" "}
                            on disk
                          </li>
                          {removePreview.active_runs > 0 && (
                            <li className="remove-project__warn">
                              {removePreview.active_runs} still queued or
                              running — stop{" "}
                              {removePreview.active_runs === 1
                                ? "it"
                                : "them"}{" "}
                              before removing
                            </li>
                          )}
                        </ul>
                      )}
                      {removeError && (
                        <p className="remove-project__error">{removeError}</p>
                      )}
                      <div className="remove-project__actions">
                        <Button
                          variant="quiet"
                          onClick={closeRemoveProject}
                          disabled={removeBusy}
                        >
                          Cancel
                        </Button>
                        <Button
                          variant="primary"
                          className="remove-project__confirm"
                          onClick={confirmRemoveProject}
                          disabled={removeBusy}
                        >
                          {removeBusy ? "Removing…" : "Remove project"}
                        </Button>
                      </div>
                    </Popover>
                  )}
                  {p.id === selectedId && (
                    <PlanTree
                      projectId={p.id}
                      filter={projectFilter}
                      nonce={planNonce}
                      activeTaskId={
                        view.kind === "task" || view.kind === "compare"
                          ? `task:${view.planId}:${view.taskAnchor}`
                          : null
                      }
                      onOpenTask={(t) =>
                        setView({
                          kind: "compare",
                          projectId: p.id,
                          planId: t.planId,
                          taskAnchor: t.taskAnchor,
                          taskText: t.taskText,
                        })
                      }
                      onOpenPrd={() => openPlanPrd(p.id)}
                      onArchivePlan={(planId) =>
                        paletteArchivePlan(p.id, planId)
                      }
                    />
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      }
    >
      <Toasts toasts={toasts} onDismiss={dismissToast} />
      <UpdateNotice
        state={updater.state}
        onInstall={updater.install}
        onDismiss={updater.dismiss}
      />
      <Toolbar
        filterRef={setToolbarFilterEl}
        actionsRef={setToolbarActionsEl}
        breadcrumb={<Breadcrumb crumbs={crumbsFor(view, projects, runs, selectProject)} />}
        trailing={
          <>
            <button
              ref={resumePromptAnchorRef}
              type="button"
              className="toolbar__palette"
              data-tauri-drag-region="false"
              onClick={() => setPaletteOpen(true)}
              title="Command palette"
              aria-label="Open command palette"
            >
              <SearchIcon size={14} className="toolbar__palette-icon" />
              <span className="toolbar__palette-label">Search</span>
              <kbd>⌘K</kbd>
            </button>
            {resumePrompt && (
              <Popover
                open
                onClose={() => answerResumePrompt(false)}
                anchorRef={resumePromptAnchorRef}
                role="dialog"
                placement="bottom-end"
                aria-label="Resume autopilot?"
                className="resume-prompt"
              >
                <p className="resume-prompt__title">
                  Resume auto-advance on{" "}
                  {resumePrompt.plan_title ?? resumePrompt.plan_id}?
                </p>
                <p className="resume-prompt__task">
                  {taskSummary(resumePrompt.task_text)}
                </p>
                <div className="resume-prompt__actions">
                  <Button
                    variant="quiet"
                    onClick={() => answerResumePrompt(false)}
                  >
                    Not now
                  </Button>
                  <Button
                    variant="primary"
                    onClick={() => answerResumePrompt(true)}
                  >
                    Start
                  </Button>
                </div>
              </Popover>
            )}
            <IconButton
              icon={PanelLeftIcon}
              aria-label="Sidebar"
              aria-pressed={!sidebarHidden}
              onClick={toggleSidebarHidden}
              title="Toggle sidebar (⌘B)"
            />
            <IconButton
              icon={PanelBottomIcon}
              aria-label="Run dock"
              aria-pressed={!dockCollapsed}
              onClick={toggleDockCollapsed}
              title="Toggle run dock"
            />
          </>
        }
      />
      <div
        className={`main__body${
          view.kind === "run" || view.kind === "compare"
            ? " main__body--run"
            : view.kind === "start" ? " main__body--start" : ""
        }`}
      >
        {view.kind === "start" ? (
          !projectsLoaded ? (
            <PromptEmptyState title="Loading projects…" />
          ) : projectsError ? (
            <PromptEmptyState
              title="Couldn’t load projects"
              subtitle={projectsError}
              action={<Button onClick={() => void loadProjects()}>Retry</Button>}
            />
          ) : (
            <ProjectStart>
              {projects.map((p) => (
                <Button key={p.id} icon={FolderIcon} title={p.repo_path} onClick={() => selectProject(p.id)}>
                  <span className="project-start__name">{repoName(p.repo_path)}</span>
                </Button>
              ))}
              <AddProject onAdded={onAdded} />
            </ProjectStart>
          )
        ) : view.kind === "run" ? (
          <RunPane
            runId={view.runId}
            runs={runs}
            onStop={(id) => {
              stopRun(id).catch((e) => pushError(String(e)));
            }}
            onClose={goBack}
            onAccepted={markRunAccepted}
            onRetry={onRetry}
            onLaunch={onLaunch}
            toolbarActions={toolbarActionsEl}
            toolbarFilter={toolbarFilterEl}
          />
        ) : view.kind === "compare" ? (
          <CompareView
            nonce={planNonce}
            key={`compare:${view.planId}:${view.taskAnchor}`}
            planId={view.planId}
            taskAnchor={view.taskAnchor}
            taskText={view.taskText}
            onClose={goBack}
            onAccepted={markRunAccepted}
            toolbarActions={toolbarActionsEl}
          />
        ) : view.kind === "task" ? (
          <TaskTab
            key={`task:${view.planId}:${view.taskAnchor}`}
            projectId={view.projectId}
            planId={view.planId}
            taskAnchor={view.taskAnchor}
            nonce={planNonce}
            onLaunch={onLaunch}
            onLaunched={() => setPlanNonce((n) => n + 1)}
            onError={pushError}
            onCompare={(target: CompareTarget) =>
              setView({
                kind: "compare",
                projectId: view.projectId,
                planId: target.planId,
                taskAnchor: target.taskAnchor,
                taskText: target.taskText,
              })
            }
            toolbarActions={toolbarActionsEl}
          />
        ) : view.kind === "plan" ? (
          <PlanSurface
            runs={runs}
            onOpenAgentSettings={() => openSettings("agents")}
            projectId={view.projectId}
            planNonce={planNonce}
            onPlanChanged={() => setPlanNonce((nonce) => nonce + 1)}
            onLaunch={onLaunch}
            onError={pushError}
            onCompare={(target: CompareTarget) =>
              setView({
                kind: "compare",
                projectId: view.projectId,
                planId: target.planId,
                taskAnchor: target.taskAnchor,
                taskText: target.taskText,
              })
            }
            toolbarActions={toolbarActionsEl}
            prdFocusNonce={prdFocusNonce}
            pendingArchivePlanId={pendingArchivePlanId}
            onPendingArchiveHandled={() => setPendingArchivePlanId(null)}
          />
        ) : (
          <SettingsView
            themeId={themeId}
            onThemeChange={setThemeId}
            section={settingsSection}
            onSelect={setSettingsSection}
          />
        )}
      </div>
      {aboutOpen && <About onClose={() => setAboutOpen(false)} />}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        projects={projects}
        runs={runs}
        currentProjectId={selectedId}
        onOpenProject={paletteOpenProject}
        onOpenTask={paletteOpenTask}
        onOpenRun={paletteOpenRun}
        onAddProject={paletteAddProject}
        onOpenSettings={() => openSettings()}
        onRemoveProject={paletteRemoveProject}
        onArchivePlan={paletteArchivePlan}
      />
    </AppShell>
  );
}

function SettingsView({
  themeId,
  onThemeChange,
  section,
  onSelect,
}: {
  themeId: ThemeId;
  onThemeChange: (id: ThemeId) => void;
  section: SettingsSection;
  onSelect: (section: SettingsSection) => void;
}) {
  return (
    <div className="settings-view">
      <nav className="settings-view__nav" aria-label="Settings categories">
        {([
          ["defaults", "Preferences"],
          ["agents", "Agents"],
          ["sandbox", "Sandbox"],
        ] as const).map(([value, label]) => (
          <Button key={value} variant="quiet" aria-pressed={section === value} onClick={() => onSelect(value)}>
            {label}
          </Button>
        ))}
      </nav>
      {section === "agents" ? (
        <AgentStatusPanel />
      ) : section === "defaults" ? (
        <SettingsPanel themeId={themeId} onThemeChange={onThemeChange} />
      ) : (
        <SandboxBoundaryPanel />
      )}
    </div>
  );
}

// The run pane hosts the live view while the run is active, then flips to the
// persisted timeline once terminal. The run is looked up from the session
// registry by id; a dismissed run navigates back, so a miss is only a transient
// race and renders a quiet fallback.
function RunPane({
  runId,
  runs,
  onStop,
  onClose,
  onAccepted,
  onRetry,
  onLaunch,
  toolbarActions,
  toolbarFilter,
}: {
  runId: string;
  runs: ActiveRun[];
  onStop: (runId: string) => void;
  onClose: () => void;
  onAccepted: (runId: string) => void;
  onRetry: (run: ActiveRun) => void;
  onLaunch: (run: LaunchedRun) => void;
  toolbarActions: HTMLDivElement | null;
  toolbarFilter: HTMLDivElement | null;
}) {
  const run = runs.find((r) => r.runId === runId);
  if (!run) {
    return <p className="main__placeholder">This run is no longer available.</p>;
  }
  return isActiveRun(run.status) ? (
    <LiveRunView
      key={run.runId}
      run={run}
      onStop={onStop}
      onClose={onClose}
      toolbarActions={toolbarActions}
      toolbarFilter={toolbarFilter}
    />
  ) : (
    <RunTimeline
      key={run.runId}
      run={run}
      onClose={onClose}
      onAccepted={onAccepted}
      onRetry={onRetry}
      onLaunch={onLaunch}
      toolbarActions={toolbarActions}
    />
  );
}

// One breadcrumb segment in the toolbar: project → plan → task/run/compare.
// `onClick` is only set when the caller passes `onSelectProject` (App wires
// its `selectProject`); without it every segment renders as inert text.
export type Crumb = {
  label: string;
  icon?: ComponentType<IconProps>;
  onClick?: () => void;
  /// Set on the project crumb: renders it as a menu listing every registered
  /// project instead of a plain link back to this one, so another project is
  /// reachable with the sidebar hidden (see CrumbMenu.tsx). `onClick` still
  /// applies when there's nothing to switch to (a single project registered).
  menu?: {
    options: CrumbMenuOption[];
    currentId?: string;
    onSelect: (id: string) => void;
  };
};

// Pure breadcrumb model for the active view. Runs carry their own project
// name/id (set at launch, see `onLaunch`), which is how the `run` case finds
// its project without a projects lookup.
//
// Task labels are the compact `taskSummary`, not the full text: the strip is
// one fixed-height row shared with the filter and action slots, so a full
// task paragraph would crowd everything else out (CSS ellipsis alone still
// lets the crumb claim the whole row).
export function crumbsFor(
  view: View,
  projects: Project[],
  runs: ActiveRun[],
  onSelectProject?: (projectId: string) => void,
): Crumb[] {
  function projectCrumb(projectId: string | undefined, label: string): Crumb {
    const onClick =
      projectId && onSelectProject
        ? () => onSelectProject(projectId)
        : undefined;
    // The switcher needs somewhere to switch to: with one project registered
    // (or no handler to switch with) the crumb stays the plain link it was.
    const menu =
      onSelectProject && projects.length > 1
        ? {
            options: projects.map((p) => ({
              id: p.id,
              label: repoName(p.repo_path),
              hint: parentPath(p.repo_path),
            })),
            currentId: projectId,
            onSelect: onSelectProject,
          }
        : undefined;
    return { label, icon: FolderIcon, onClick, menu };
  }

  function planCrumb(projectId: string | undefined): Crumb {
    return {
      label: "Plan",
      onClick:
        projectId && onSelectProject
          ? () => onSelectProject(projectId)
          : undefined,
    };
  }

  switch (view.kind) {
    case "start":
      return [{ label: "Projects" }];
    case "settings":
      return [{ label: "Settings" }];
    case "plan": {
      const p = projects.find((x) => x.id === view.projectId);
      return [
        projectCrumb(view.projectId, p ? repoName(p.repo_path) : "Project"),
        { label: "Plan" },
      ];
    }
    case "task": {
      const p = projects.find((x) => x.id === view.projectId);
      return [
        projectCrumb(view.projectId, p ? repoName(p.repo_path) : "Project"),
        planCrumb(view.projectId),
        { label: taskSummary(view.taskText) },
      ];
    }
    case "run": {
      const r = runs.find((x) => x.runId === view.runId);
      if (!r) return [{ label: "Run", icon: PlayIcon }];
      return [
        projectCrumb(r.projectId, r.projectName),
        planCrumb(r.projectId),
        { label: taskSummary(r.taskText), icon: PlayIcon },
      ];
    }
    case "compare": {
      const r = runs.find((x) => x.taskAnchor === view.taskAnchor && (!view.projectId || x.projectId === view.projectId));
      const project = projects.find((p) => p.id === view.projectId);
      const crumbs: Crumb[] = [];
      if (project) {
        crumbs.push(projectCrumb(project.id, repoName(project.repo_path)));
        crumbs.push(planCrumb(project.id));
      } else if (r) {
        crumbs.push(projectCrumb(r.projectId, r.projectName));
        crumbs.push(planCrumb(r.projectId));
      }
      crumbs.push({
        label: taskSummary(view.taskText),
        icon: DiffIcon,
      });
      return crumbs;
    }
  }
}

// Renders a Crumb[] as `--text-base` muted segments joined by dim "/"
// separators, with the final (current) segment in `--c-text`. A segment with
// a `menu` (the project crumb) becomes a switcher; other non-final segments
// with an `onClick` are buttons; everything else is inert text.
function Breadcrumb({ crumbs }: { crumbs: Crumb[] }) {
  return (
    <>
      {crumbs.map((c, i) => {
        const isLast = i === crumbs.length - 1;
        const Icon = c.icon;
        const content = (
          <>
            {Icon && <Icon size={13} className="toolbar__crumb-icon" />}
            {c.label}
          </>
        );
        return (
          <span className="toolbar__crumb-group" key={i}>
            {i > 0 && <span className="toolbar__crumb-sep">/</span>}
            {c.menu ? (
              <CrumbMenu
                label={c.label}
                icon={c.icon}
                options={c.menu.options}
                currentId={c.menu.currentId}
                onSelect={c.menu.onSelect}
                aria-label={`${c.label} — switch project`}
              />
            ) : !isLast && c.onClick ? (
              <button type="button" className="toolbar__crumb" onClick={c.onClick}>
                {content}
              </button>
            ) : (
              <span
                className={`toolbar__crumb${isLast ? " toolbar__crumb--current" : ""}`}
              >
                {content}
              </span>
            )}
          </span>
        );
      })}
    </>
  );
}

// The trailing path segment — the connection row's title.
function repoName(path: string): string {
  const parts = path.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || path;
}

// Everything before the repo name — the connection row's subtitle (the DB
// client's `user@host` analog).
function parentPath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx > 0 ? trimmed.slice(0, idx) : trimmed;
}
