import { describe, expect, it } from "vitest";
import { normalizeDisplayText, taskSummary } from "./displayText";

it("keeps the full numbered title of a task linked to a plan heading", () => {
  expect(normalizeDisplayText("[T2. Extract `esploro-core` from Tauri](#t2-extract-core)"))
    .toBe("T2. Extract esploro-core from Tauri");
});

describe("taskSummary", () => {
  it("returns short text unchanged", () => {
    expect(taskSummary("Fix the build")).toBe("Fix the build");
  });

  it("keeps a single sentence with trailing period unchanged", () => {
    expect(taskSummary("Fix the build.")).toBe("Fix the build.");
  });

  it("cuts at the first sentence boundary with an ellipsis", () => {
    expect(taskSummary("Wire up the dock. Then polish the styling.")).toBe(
      "Wire up the dock…",
    );
  });

  it("treats ! and ? as sentence boundaries", () => {
    expect(taskSummary("Ship it! More work follows.")).toBe("Ship it…");
    expect(taskSummary("Does it build? Check CI first.")).toBe("Does it build…");
  });

  it("cuts at a word boundary within 90 chars when there is no sentence boundary", () => {
    const words = Array(40).fill("component").join(" "); // 399 chars, no punctuation
    const summary = taskSummary(words);
    expect(summary.endsWith("…")).toBe(true);
    const text = summary.slice(0, -1);
    expect(text.length).toBeLessThanOrEqual(90);
    // Never mid-word: the clipped text must align with a word boundary.
    expect(words.startsWith(text)).toBe(true);
    expect(words[text.length]).toBe(" ");
  });

  it("uses the 90-char cut when the first sentence boundary lies beyond it", () => {
    const long = "word ".repeat(25).trim() + ". Second sentence."; // boundary at 125
    const summary = taskSummary(long);
    expect(summary.endsWith("…")).toBe(true);
    expect(summary.length).toBeLessThanOrEqual(91);
  });

  it("hard-cuts a single unbroken run longer than 90 chars", () => {
    const run = "x".repeat(200);
    expect(taskSummary(run)).toBe("x".repeat(90) + "…");
  });

  it("strips markdown before measuring", () => {
    expect(taskSummary("**Fix** the `build` now")).toBe("Fix the build now");
  });

  it("does not count markdown syntax toward the limit", () => {
    // 88 visible chars once markdown is stripped, but >90 raw.
    const visible = "a".repeat(84) + " end";
    const marked = "**" + "a".repeat(84) + "** `end`";
    expect(taskSummary(marked)).toBe(visible);
  });

  it("cuts markdown-heavy text on the stripped form", () => {
    const marked = "`Update` the **dock**. Then refactor.";
    expect(taskSummary(marked)).toBe("Update the dock…");
  });
});
