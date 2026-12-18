import { describe, expect, it } from "vitest";
import { diffLines } from "./textDiff";

describe("diffLines", () => {
  it.each([
    ["", "", " ", 0, 0],
    ["a\nb\n", "a\nb\n", " a\n b\n ", 0, 0],
    ["abc\n", "abc", " abc\n-", 0, 1],
    ["abc", "abc\n", " abc\n+", 1, 0],
    ["a\nb", "b\na", "-a\n b\n+a", 1, 1],
    ["a\nb", "b\nx\nb", "-a\n b\n+x\n+b", 2, 1],
    ["a\nb\nx\nb", "b", "-a\n b\n-x\n-b", 0, 3],
    ["a\nb\na", "b\na\nb\na", "+b\n a\n b\n a", 1, 0],
  ] as const)(
    "aligns %j with %j",
    (original, proposed, patch, insertions, deletions) => {
      expect(diffLines(original, proposed)).toEqual({ patch, insertions, deletions });
    },
  );

  it("keeps all context around a small change in a long plan", () => {
    const context = Array.from({ length: 2000 }, (_, i) => "Task " + i);
    const plan = (line: string) => [...context, line, ...context].join("\n");
    const unchanged = context.map((line) => " " + line).join("\n");
    expect(diffLines(plan("old"), plan("new"))).toEqual({
      patch: [unchanged, "-old", "+new", unchanged].join("\n"),
      insertions: 1,
      deletions: 1,
    });
  });

  it("finds the best alignment even when the first greedy match is wrong", () => {
    const middle = Array.from({ length: 100 }, (_, i) => "Task " + i);
    const original = ["title", "a", "b", "c", "d", ...middle, "old", ""];
    const proposed = ["title", "b", "a", "b", "c", ...middle, "new", ""];
    expect(diffLines(original.join("\n"), proposed.join("\n"))).toEqual({
      patch: [
        " title", "+b", " a", " b", " c", "-d",
        ...middle.map((line) => " " + line),
        "-old", "+new", " ",
      ].join("\n"),
      insertions: 2,
      deletions: 2,
    });
  });

  it("keeps repeated lines aligned across distant insertions and deletions", () => {
    const middle = "same\n".repeat(65_536);
    expect(diffLines(middle + "old", "one\ntwo\n" + middle)).toEqual({
      patch: "+one\n+two\n" + " same\n".repeat(65_536) + "-old\n+",
      insertions: 3,
      deletions: 1,
    });
  });
});
