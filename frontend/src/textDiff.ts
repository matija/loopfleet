// Line-level text diff for reviewing a plan edit before it is written. There is
// no backend command that diffs arbitrary text (the run diffs come from git),
// so the PRD edit review computes its own: a unified-diff-style patch string
// whose lines are prefixed " " (context), "+" (added), or "-" (removed). That
// is exactly what the run timeline's `Patch` renderer already colors, so the
// two diff surfaces read the same.
//
// No hunking or context collapsing: a plan document is small enough to show
// whole, and full context keeps the review unambiguous. Alignment is a standard
// longest-common-subsequence over lines.

export type TextDiff = {
  patch: string;
  insertions: number;
  deletions: number;
};

export function diffLines(oldText: string, newText: string): TextDiff {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const m = a.length;
  const n = b.length;

  const lines: string[] = [];
  let start = 0;
  while (start < m && start < n && a[start] === b[start]) {
    lines.push(" " + a[start]);
    start++;
  }

  let endA = m;
  let endB = n;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const width = endB - start + 1;
  const lcs = new Uint32Array((endA - start + 1) * width);
  for (let i = endA - 1; i >= start; i--) {
    const row = (i - start) * width;
    for (let j = endB - 1; j >= start; j--) {
      const k = row + j - start;
      lcs[k] =
        a[i] === b[j]
          ? lcs[k + width + 1] + 1
          : Math.max(lcs[k + width], lcs[k + 1]);
    }
  }

  function preferDeletion(i: number, j: number): boolean {
    if (i >= endA || j >= endB) return m - i > n - j;
    const k = (i - start) * width + j - start;
    return lcs[k + width] >= lcs[k + 1];
  }

  let insertions = 0;
  let deletions = 0;
  let i = start;
  let j = start;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push(" " + a[i]);
      i++;
      j++;
    } else if (preferDeletion(i, j)) {
      lines.push("-" + a[i]);
      deletions++;
      i++;
    } else {
      lines.push("+" + b[j]);
      insertions++;
      j++;
    }
  }
  for (; i < m; i++) {
    lines.push("-" + a[i]);
    deletions++;
  }
  for (; j < n; j++) {
    lines.push("+" + b[j]);
    insertions++;
  }

  return { patch: lines.join("\n"), insertions, deletions };
}
