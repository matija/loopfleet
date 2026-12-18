// Typed event grid (Workbench task 6): the database-client "typed data grid"
// analog. Renders normalized events as rows with columns (type, detail, ts); the
// `type` column labels each `NormalizedEvent` variant, and only the exceptional
// variants (warn/error) and agent speech carry a colored pill — the routine flow
// reads as calm muted text so warnings and failures stand out. An empty detail
// or unknown ts renders as a quiet em-dash. Reused by both the live run view and
// the run timeline so the streamed and replayed logs share one vocabulary and
// one layout.

import { memo, useMemo } from "react";
import type { NormalizedEvent } from "../types";
import { DELIVERY_LABEL, nextDelivery } from "../status";

/// One grid row: the event's log position, its recorded/observed time (unix
/// millis, or `null` when unknown — the live stream carries no persisted ts),
/// and the normalized event itself.
export type GridRow = { seq: number; ts: number | null; event: NormalizedEvent };

export function currentMessageRows<T extends GridRow>(rows: T[]): T[] {
  const result: T[] = [];
  const messages = new Map<string, number>();
  for (const row of rows) {
    if (row.event.kind !== "user_message") {
      result.push(row);
      continue;
    }
    const index = messages.get(row.event.id);
    if (index === undefined) {
      messages.set(row.event.id, result.length);
      result.push(row);
    } else {
      const previous = result[index].event;
      if (previous.kind === "user_message" && nextDelivery(previous.delivery, row.event.delivery) === row.event.delivery) {
        result[index] = { ...result[index], event: row.event };
      }
    }
  }
  return result;
}

type Pill = { label: string; tone: string };

// The enum vocabulary: one PascalCase label + a stable tone per variant. Tones
// map to `.grid-pill--<tone>` colors in grid.css; related variants (the turn
// lifecycle) share a tone while keeping distinct labels.
export function eventPill(e: NormalizedEvent): Pill {
  switch (e.kind) {
    case "turn_started":
      return { label: "Start", tone: "neutral" };
    case "user_message":
      return { label: "User", tone: "text" };
    case "assistant_text":
      return { label: "Agent", tone: "text" };
    case "reasoning":
      return { label: "Thinking", tone: "neutral" };
    case "tool_call":
      return { label: "Tool", tone: "neutral" };
    case "tool_result":
      return { label: "Result", tone: e.ok ? "neutral" : "error" };
    case "command_run":
      return { label: "Command", tone: "neutral" };
    case "turn_completed":
      return { label: "Complete", tone: "neutral" };
    case "needs_approval":
      return { label: "Approval", tone: "warn" };
    case "rate_limited":
      return { label: "Rate Limit", tone: "warn" };
    case "failed":
      return { label: "Error", tone: "error" };
    case "ended":
      return { label: "End", tone: "neutral" };
    case "file_changed":
      return { label: "File", tone: "neutral" };
    default: {
      const exhaustive: never = e;
      return exhaustive;
    }
  }
}

// The `detail` cell content: whatever payload the variant carries, or "" for the
// payload-less events (rendered as the NULL pill).
export function eventDetail(e: NormalizedEvent): string {
  switch (e.kind) {
    case "user_message":
    case "assistant_text":
    case "reasoning":
      return e.text;
    case "tool_call":
      return `${e.name} · ${e.input_excerpt}`;
    case "tool_result":
      return e.output_excerpt;
    case "command_run":
      return e.exit === null ? e.cmd : `${e.cmd}  → exit ${e.exit}`;
    case "turn_completed":
      return `${e.usage.input_tokens} in · ${e.usage.output_tokens} out tokens`;
    case "rate_limited":
      return e.reset_at
        ? `rate limited until ${e.reset_at}`
        : e.message ?? "rate limited";
    case "failed":
      return e.reason;
    case "file_changed":
      return e.path;
    case "turn_started":
    case "needs_approval":
    case "ended":
      return "";
    default: {
      const exhaustive: never = e;
      return exhaustive;
    }
  }
}

const EventRow = memo(function EventRow({ row, clock }: { row: GridRow; clock: Intl.DateTimeFormat }) {
  const pill = eventPill(row.event);
  const detail = eventDetail(row.event);
  return (
    <div className="data-grid__row" role="row">
      <span className="data-grid__cell data-grid__cell--type">
        <span className={`grid-pill grid-pill--${pill.tone}`}>
          {pill.label}
        </span>
      </span>
      <span
        className="data-grid__cell data-grid__cell--detail"
        title={detail || undefined}
      >
        {row.event.kind === "user_message" && (
          <strong>{DELIVERY_LABEL[row.event.delivery.kind]} · </strong>
        )}
        {detail ? detail : <span className="grid-null">—</span>}
      </span>
      <span className="data-grid__cell data-grid__cell--ts">
        {row.ts === null ? <span className="grid-null">—</span> : clock.format(row.ts)}
      </span>
    </div>
  );
});

export function DataGrid({ rows }: { rows: GridRow[] }) {
  const clock = useMemo(() => new Intl.DateTimeFormat([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }), []);
  return (
    <div className="data-grid" role="table" aria-label="Events">
      <div className="data-grid__row data-grid__row--head" role="row">
        <span className="data-grid__cell data-grid__cell--type">type</span>
        <span className="data-grid__cell data-grid__cell--detail">detail</span>
        <span className="data-grid__cell data-grid__cell--ts">ts</span>
      </div>
      {rows.map((row) => <EventRow key={row.seq} row={row} clock={clock} />)}
    </div>
  );
}

/// Format a millisecond span the way a database-client footer times a query:
/// `42ms`, `1.3s`, `2m 05s`, `1h 04m`. `null`/negative (no usable span) → `—`.
export function formatDuration(ms: number | null): string {
  if (ms === null || ms < 0 || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const totalSecs = Math.round(s);
  const m = Math.floor(totalSecs / 60);
  const rs = totalSecs % 60;
  if (m < 60) return `${m}m ${rs.toString().padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}h ${rm.toString().padStart(2, "0")}m`;
}

/// The wall-clock span covered by a set of rows: last ts − first ts across the
/// rows that carry one. `null` when no row has a ts (e.g. an empty grid). Used
/// by the grid footer's `· <duration>` segment so live and timeline share one
/// derivation.
export function rowsDuration(rows: GridRow[]): number | null {
  let min = Infinity;
  let max = -Infinity;
  let any = false;
  for (const r of rows) {
    if (r.ts === null) continue;
    any = true;
    if (r.ts < min) min = r.ts;
    if (r.ts > max) max = r.ts;
  }
  return any ? max - min : null;
}

/// The database-client grid footer: `Showing N events · <duration>`, an
/// optional iteration label (`Iteration X of Y`), and — in the timeline —
/// Prev/Next paging through iterations. Structural only; values come from the
/// caller so this stays a pure presentation leaf shared by both run surfaces.
export function GridFooter({
  count,
  duration,
  iterLabel,
  paging,
}: {
  count: number;
  duration: string;
  iterLabel?: string;
  paging?: {
    onPrev: () => void;
    onNext: () => void;
    prevDisabled: boolean;
    nextDisabled: boolean;
  };
}) {
  return (
    <div className="grid-footer" role="status" aria-live="polite">
      <span className="grid-footer__count">
        Showing {count} {count === 1 ? "event" : "events"} · {duration}
      </span>
      {iterLabel && <span className="grid-footer__iter">{iterLabel}</span>}
      {paging && (
        <span className="grid-footer__paging">
          <button
            type="button"
            className="grid-footer__btn"
            onClick={paging.onPrev}
            disabled={paging.prevDisabled}
          >
            Prev
          </button>
          <button
            type="button"
            className="grid-footer__btn"
            onClick={paging.onNext}
            disabled={paging.nextDisabled}
          >
            Next
          </button>
        </span>
      )}
    </div>
  );
}
