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

  const { lcs, stride, offset } = alignment(a, b, start, endA, endB);

  function preferDeletion(i: number, j: number): boolean {
    if (i >= endA || j >= endB) return m - i > n - j;
    const k = (i - start) * stride + offset + j - start;
    return lcs[k + stride] >= lcs[k + 1];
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

function greedyMatches(a: string[], b: string[], start: number, endA: number, endB: number) {
  let matches = 0;
  let i = start;
  let j = start;
  let skip = 0;
  while (i + skip < endA && j + skip < endB) {
    if (a[i + skip] === b[j + skip]) {
      i += skip + 1;
      j += skip + 1;
    } else if (a[i + skip] === b[j]) {
      i += skip + 1;
      j++;
    } else if (a[i] === b[j + skip]) {
      i++;
      j += skip + 1;
    } else {
      skip++;
      continue;
    }
    matches++;
    skip = 0;
  }
  return matches;
}

function alignment(a: string[], b: string[], start: number, endA: number, endB: number) {
  const rows = endA - start;
  const cols = endB - start;
  const minMatches = greedyMatches(a, b, start, endA, endB);
  const maxDeletes = rows - minMatches;
  const maxInserts = cols - minMatches;
  const diagonals = maxDeletes + 1 + maxInserts;
  const bandWidth = diagonals + 2;
  const banded = bandWidth < cols + 1;
  const width = banded ? bandWidth : cols + 1;
  const stride = banded ? width - 1 : width;
  const offset = banded ? maxDeletes + 1 : 0;
  const size = (rows + 1) * width;
  const lcs = Math.min(rows, cols) <= 0xffff ? new Uint16Array(size) : new Uint32Array(size);

  for (let i = rows - 1; i >= 0; i--) {
    const row = i * stride + offset;
    const line = a[start + i];
    const first = banded ? Math.max(0, i - maxDeletes) : 0;
    const last = banded ? Math.min(cols - 1, i + maxInserts) : cols - 1;
    for (let j = last; j >= first; j--) {
      const k = row + j;
      lcs[k] =
        line === b[start + j]
          ? lcs[k + stride + 1] + 1
          : Math.max(lcs[k + stride], lcs[k + 1]);
    }
  }
  return { lcs, stride, offset };
}
