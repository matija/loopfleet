import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { currentMessageRows, DataGrid, formatDuration, type GridRow } from "./DataGrid";

describe("event rows", () => {
  it("replaces only the updated message and keeps its original position and time", () => {
    const queued: GridRow = {
      seq: 1, ts: 1000,
      event: { kind: "user_message", id: "a", text: "Check", delivery: { kind: "queued" } },
    };
    const other: GridRow = { seq: 2, ts: null, event: { kind: "turn_started" } };
    const delivered: GridRow = {
      seq: 3, ts: 2000,
      event: { kind: "user_message", id: "a", text: "Check", delivery: { kind: "delivered", pass: 1 } },
    };

    const rows = currentMessageRows([queued, other, delivered]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toBe(queued);
    expect(rows[0]).toEqual({ ...queued, event: delivered.event });
    expect(rows[1]).toBe(other);

    const html = renderToStaticMarkup(createElement(DataGrid, { rows }));
    expect(html).toContain("Delivered");
    expect(html).not.toContain("Queued");
    expect(html).toContain(new Date(1000).toLocaleTimeString([], {
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }));
    expect(html).toContain('<span class="grid-null">—</span>');
  });
});

describe("formatDuration", () => {
  it("renders sub-second spans in milliseconds", () => {
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(42)).toBe("42ms");
    expect(formatDuration(999)).toBe("999ms");
  });

  it("renders sub-minute spans in seconds to one decimal", () => {
    expect(formatDuration(1000)).toBe("1.0s");
    expect(formatDuration(1300)).toBe("1.3s");
    expect(formatDuration(59999)).toBe("60.0s");
  });

  it("renders sub-hour spans as minutes and seconds", () => {
    expect(formatDuration(60_000)).toBe("1m 00s");
    expect(formatDuration(125_000)).toBe("2m 05s");
  });

  it("renders hour-plus spans as hours and minutes", () => {
    expect(formatDuration(3_600_000)).toBe("1h 00m");
    expect(formatDuration(3_600_000 + 4 * 60_000)).toBe("1h 04m");
  });

  it("returns the placeholder for a missing or unusable span", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(-1)).toBe("—");
    expect(formatDuration(Infinity)).toBe("—");
    expect(formatDuration(NaN)).toBe("—");
  });
});
