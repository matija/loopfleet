// Live run view (PRD M7): the surface the run dock's `onOpen` renders. It
// subscribes to the `run_event` stream for one run, showing the normalized
// events as they arrive, the set of files the run has touched (the app-sourced
// `file_changed` lane), and a Stop button while the run is active.
//
// Scope note: the stream is live-only — `run_event` is not replayed on
// subscribe (see `record_event` in src-tauri), so this view shows events from
// the moment it mounts forward. Historical events (a run opened long after it
// started) are the Run timeline's job (the next M7 task), which reads the
// persisted log via `run_timeline`. Here we stream; there we replay.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { agentCatalog } from "../appData";
import { onRunEvent } from "../events";
import { matchShortcut, shortcutEventFromDOM } from "../shortcuts";
import { TapComposer } from "./TapComposer";
import type { AgentStatus } from "../types";
import { RUN_STATUS_ICON, RUN_STATUS_LABEL, isActiveRun } from "../status";
import { CommandBar } from "./CommandBar";
import { Elapsed } from "./Elapsed";
import { currentMessageRows, DataGrid, formatDuration, rowsDuration, GridFooter, type GridRow } from "./DataGrid";
import { RunSubtabs, type RunSubtab } from "./RunSubtabs";
import { FilesIcon, PlayIcon, SquareIcon } from "./Icon";
import type { ActiveRun } from "../runRegistry";

export function LiveRunView({
  run,
  onStop,
  onClose,
  toolbarActions,
  toolbarFilter,
}: {
  run: ActiveRun;
  onStop: (runId: string) => void;
  onClose: () => void;
  /// The toolbar's action-slot DOM node. Stop portals there instead of
  /// rendering inline.
  toolbarActions: HTMLElement | null;
  /// The toolbar's filter-slot DOM node. The task pill, freshness stamp,
  /// and agent pill portal there instead of rendering as a separate
  /// per-tab bar.
  toolbarFilter: HTMLElement | null;
}) {
  // The stream carries no persisted ts (see file header), so we stamp arrival
  // time as each event lands — the grid's `ts` column then reflects when it
  // was observed here, matching the timeline's recorded-ts column.
  const [events, setEvents] = useState<GridRow[]>([]);
  // Changed files accumulate as a set (an agent touches a path repeatedly); we
  // keep insertion order for a stable list.
  const [files, setFiles] = useState<string[]>([]);
  // The last-activity stamp the command bar's "Xs ago" freshness ticks against.
  const [lastAt, setLastAt] = useState(() => Date.now());
  const [agents, setAgents] = useState<AgentStatus[]>([]);
  // The Events / Diff / Files subtab. Panels stay mounted (toggled with
  // `hidden`) so switching preserves each panel's scroll — and the one live
  // `run_event` subscription lives on the parent effect, untouched by the switch.
  const [subtab, setSubtab] = useState<RunSubtab>("events");
  const listRef = useRef<HTMLDivElement>(null);
  // Whether the stream is pinned to the bottom. We only auto-scroll to the
  // newest event while the user is already there; once they scroll up to read
  // history, new events append silently instead of yanking the view down.
  // Scrolling back to the bottom re-pins. Starts true so the first events pin.
  const pinnedRef = useRef(true);

  // One subscription per run. Reset on run change so switching runs starts clean.
  useEffect(() => {
    setEvents([]);
    setFiles([]);
    setLastAt(Date.now());
    pinnedRef.current = true;
    const un = onRunEvent((p) => {
      if (p.run_id !== run.runId) return;
      const ts = Date.now();
      setLastAt(ts);
      if (p.event.kind === "file_changed") {
        const path = p.event.path;
        setFiles((prev) => (prev.includes(path) ? prev : [...prev, path]));
      } else {
        const row = { seq: p.seq, ts, event: p.event };
        setEvents((prev) => {
          const rows = [...prev, row];
          return row.event.kind === "user_message" ? currentMessageRows(rows) : rows;
        });
      }
    });
    return () => {
      un.then((f) => f());
    };
  }, [run.runId]);

  // Agent availability drives the command bar's Connected/missing pill.
  useEffect(() => {
    agentCatalog()
      .then(setAgents)
      .catch(() => {});
  }, []);

  // Follow the newest event as the stream grows, and restore the bottom when the
  // Events subtab is re-shown (a hidden panel can't scroll while display:none) —
  // but only while the user is pinned to the bottom (see `pinnedRef`).
  useEffect(() => {
    const el = listRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [events.length, subtab]);

  // Track whether the user is at the bottom. A small threshold absorbs subpixel
  // rounding and partial rows so "close enough" still counts as pinned.
  const onStreamScroll = () => {
    const el = listRef.current;
    if (!el) return;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };

  const active = isActiveRun(run.status);
  const [composerRunId, setComposerRunId] = useState<string | null>(null);
  const composerAnchor = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setComposerRunId(null);
  }, [run.runId, active]);

  useEffect(() => {
    if (!active || !toolbarActions) return;
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || matchShortcut(shortcutEventFromDOM(e)) !== "openComposer") return;
      e.preventDefault();
      setComposerRunId(run.runId);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [run.runId, active, toolbarActions]);
  // Resolve the agent's human name + detected version so the header states what
  // is actually running, not just the CLI key. (Model/effort are not tracked by
  // the backend in v1 — the agent identity + version is the run's real "what".)
  const matched = agents.find((a) => a.key === (run.agent === "cursor-agent" ? "cursor" : run.agent));
  const agentLabel = matched?.display ?? run.agent;
  const passLabel =
    run.maxIterations !== undefined
      ? `${run.maxIterations} ${run.maxIterations === 1 ? "pass" : "passes"}`
      : null;
  const StatusIcon = RUN_STATUS_ICON[run.status];

  return (
    <section className="run-view">
      <header className="run-view__head">
        <button className="run-view__back" onClick={onClose}>
          ← Back
        </button>
        <div className="run-view__ident">
          <span className={`run-view__status status-pill status-pill--${run.status}`}>
            <StatusIcon size={12} className="status-pill__icon" />
            {RUN_STATUS_LABEL[run.status]}
          </span>
          <span className="run-view__meta">
            <span className="run-view__agent">{agentLabel}</span>
            <span>{matched ? (matched.can_steer ? " · Live steering" : " · No live steering · Tap sends notes for the next pass") : " · Steering capability unknown"}</span>
            {matched?.version && (
              <span className="run-view__agent-ver">v{matched.version}</span>
            )}
            {passLabel && <> · {passLabel}</>} · {run.projectName}
            {active && <> · <Elapsed startedAt={run.startedAt} /></>}
          </span>
        </div>
      </header>

      {active &&
        toolbarActions &&
        createPortal(
          <>
            <button
              ref={composerAnchor}
              className="toolbar-btn"
              onClick={() => setComposerRunId(run.runId)}
              title="Send guidance to this run (⌘⇧T / Ctrl+Shift+T)"
              aria-haspopup="dialog"
              aria-expanded={composerRunId === run.runId}
            >
              Tap
            </button>
            <button
              className="run-view__stop"
              onClick={() => onStop(run.runId)}
              title="Stop at the next pass boundary"
            >
              <SquareIcon size={12} />
              Stop
            </button>
          </>,
          toolbarActions,
        )}

      {active && toolbarActions && composerRunId === run.runId && (
        <TapComposer key={run.runId} run={run} anchorRef={composerAnchor} onClose={() => setComposerRunId(null)} />
      )}

      <CommandBar
        toolbarFilter={toolbarFilter}
        agent={
          agents.length
            ? {
                name: run.agent,
                connected: agents.some(
                  (a) => a.key === run.agent && a.installed,
                ),
              }
            : undefined
        }
        since={active ? lastAt : undefined}
      />

      <RunSubtabs
        idPrefix="live-run"
        active={subtab}
        onSelect={setSubtab}
        counts={{ events: events.length, files: files.length }}
      />

      <div className="run-view__panels">
        <div
          className="run-view__stream run-view__stream--events"
          role="tabpanel"
          id="live-run-events-panel"
          aria-labelledby="live-run-events-tab"
          hidden={subtab !== "events"}
          aria-label="Run events"
        >
          <div className="run-view__grid-scroll" ref={listRef} onScroll={onStreamScroll}>
            {events.length === 0 ? (
              <div className="run-view__waiting">
                <span className="run-view__waiting-icon"><PlayIcon size={20} /></span>
                <h3>{active ? "Waiting for activity" : "No live events"}</h3>
                <p>{active ? "Events appear here as the agent works." : "No events streamed while this view was open."}</p>
                {active && <p>Use Tap to send guidance. Delivery status appears with each note.</p>}
              </div>
            ) : (
              <DataGrid rows={events} />
            )}
          </div>
          <GridFooter
            count={events.length}
            duration={formatDuration(rowsDuration(events))}
          />
        </div>

        <div
          className="run-view__files"
          role="tabpanel"
          id="live-run-files-panel"
          aria-labelledby="live-run-files-tab"
          hidden={subtab !== "files"}
          aria-label="Changed files"
        >
          <div className="run-view__files-head">
            Files changed
            <span className="run-view__files-count">{files.length}</span>
          </div>
          {files.length === 0 ? (
            <div className="run-view__waiting">
              <span className="run-view__waiting-icon"><FilesIcon size={20} /></span>
              <h3>No file changes yet</h3>
              <p>Changes appear here as files are edited in the worktree.</p>
            </div>
          ) : (
            <ul className="file-list">
              {files.map((path) => (
                <li key={path} className="file-list__item" title={path}>
                  {path}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

