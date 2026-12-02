// Three-way merge (the classic diff3 algorithm, self-contained): given ours /
// base / theirs line arrays, produce merge regions — regions one side changed
// are taken from that side, regions both sides changed identically are taken
// once, and regions both changed differently become conflict chunks with the
// candidate line arrays attached. Every chunk carries its half-open index range
// in ALL THREE source arrays, so the merge editor can render row-aligned panes
// (pad each chunk's sides to the same height). Mirrors node-diff3 without the
// dependency.

export interface MergeChunk {
  type: "ok" | "conflict";
  /** ok: the merged lines. conflict: empty (candidates ride on ours/theirs). */
  lines: string[];
  /** conflict: ours-side candidate lines. */
  ours: string[];
  /** conflict: theirs-side candidate lines. */
  theirs: string[];
  /** Half-open [start, end) index ranges into base / ours / theirs. */
  baseRange: [number, number];
  oursRange: [number, number];
  theirsRange: [number, number];
}

/** One side's change region against the base: half-open [start, end) ranges
 *  into the base array (b0..b1) and the side array (s0..s1). Produced either by
 *  the self LCS below or by the main process's `git diff --no-index -U0` (git's
 *  own xdiff — identical hunk boundaries to `git merge-file`). */
export interface ChangeHunk {
  /** Half-open range in the base array. */
  b0: number;
  b1: number;
  /** Half-open range in the side array. */
  s0: number;
  s1: number;
}

/** One line of the unified ours-vs-theirs preview in the conflicts dialog. */
export interface DiffRow {
  kind: "ctx" | "del" | "add" | "gap";
  text: string;
  /** 1-based source line: ctx/del → ours, add → theirs; 0 for gap rows. */
  no: number;
}

/** Unified diff of ours against theirs with ±2 context lines and "gap" rows
 *  where unchanged runs were collapsed. Pure — unit-tested. */
export function diffPreviewRows(ours: string[], theirs: string[]): DiffRow[] {
  const hunks = changeHunks(ours, theirs, lcsMatches(ours, theirs));
  const rows: DiffRow[] = [];
  const ctx = (k: number): void => {
    rows.push({ kind: "ctx", text: ours[k] ?? "", no: k + 1 });
  };
  let lastEmitted = -1;
  for (const h of hunks) {
    const start = Math.max(lastEmitted + 1, h.b0 - 2);
    if (start > lastEmitted + 1) rows.push({ kind: "gap", text: "", no: 0 });
    for (let k = start; k < h.b0; k += 1) ctx(k);
    for (let k = h.b0; k < h.b1; k += 1) rows.push({ kind: "del", text: ours[k] ?? "", no: k + 1 });
    for (let k = h.s0; k < h.s1; k += 1) rows.push({ kind: "add", text: theirs[k] ?? "", no: k + 1 });
    lastEmitted = h.b1 - 1;
  }
  const tailStart = lastEmitted + 1;
  if (tailStart < ours.length) {
    if (ours.length > tailStart + 2) {
      for (let k = tailStart; k < tailStart + 2; k += 1) ctx(k);
      rows.push({ kind: "gap", text: "", no: 0 });
    } else {
      for (let k = tailStart; k < ours.length; k += 1) ctx(k);
    }
  }
  return rows;
}

/** Map each matched index of A to its matched index in B (LCS, prefix/suffix
 *  trimmed, huge middles left unmatched instead of exploding memory). */
function lcsMatches(A: string[], B: string[]): Map<number, number> {
  const map = new Map<number, number>();
  let p = 0;
  while (p < A.length && p < B.length && A[p] === B[p]) {
    map.set(p, p);
    p += 1;
  }
  let endA = A.length;
  let endB = B.length;
  while (endA > p && endB > p && A[endA - 1] === B[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const n = endA - p;
  const m = endB - p;
  if (n > 0 && m > 0 && n * m <= 4_000_000) {
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i -= 1) {
      const aLine = A[p + i] ?? "";
      for (let j = m - 1; j >= 0; j -= 1) {
        const diag = dp[(i + 1) * w + j + 1] ?? 0;
        const down = dp[(i + 1) * w + j] ?? 0;
        const right = dp[i * w + j + 1] ?? 0;
        dp[i * w + j] = aLine === (B[p + j] ?? "") ? diag + 1 : Math.max(down, right);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if ((A[p + i] ?? "") === (B[p + j] ?? "")) {
        map.set(p + i, p + j);
        i += 1;
        j += 1;
      } else {
        const down = dp[(i + 1) * w + j] ?? 0;
        const right = dp[i * w + j + 1] ?? 0;
        if (down >= right) i += 1;
        else j += 1;
      }
    }
  }
  const tail = Math.min(A.length - endA, B.length - endB);
  for (let k = 0; k < tail; k += 1) map.set(endA + k, endB + k);
  return map;
}

/** Change hunks of side B relative to base A: base range + side range, covering
 *  deletions (empty side range) and insertions (empty base range). */
export function changeHunks(A: string[], B: string[], match: Map<number, number>): ChangeHunk[] {
  const hunks: ChangeHunk[] = [];
  let bCursor = 0;
  let i = 0;
  while (i < A.length) {
    const matched = match.get(i);
    if (matched === undefined) {
      let i2 = i;
      while (i2 < A.length && !match.has(i2)) i2 += 1;
      const next = i2 < A.length ? match.get(i2) : undefined;
      const s1 = next === undefined ? B.length : next;
      hunks.push({ b0: i, b1: i2, s0: bCursor, s1 });
      bCursor = s1;
      i = i2;
      continue;
    }
    if (bCursor < matched) {
      // Pure insertion in B before this matched line.
      hunks.push({ b0: i, b1: i, s0: bCursor, s1: matched });
    }
    bCursor = matched + 1;
    i += 1;
  }
  if (bCursor < B.length) {
    hunks.push({ b0: A.length, b1: A.length, s0: bCursor, s1: B.length });
  }
  return hunks;
}

/** diff3: merge `ours` and `theirs` against `base`. Non-conflicting changes are
 *  applied; overlapping different changes become conflict chunks (identical
 *  changes on both sides are NOT conflicts). Chunk ranges partition each source
 *  array, in order. */
export function diff3Merge(ours: string[], base: string[], theirs: string[]): MergeChunk[] {
  return diff3MergeHunks(ours, base, theirs, changeHunks(base, ours, lcsMatches(base, ours)), changeHunks(base, theirs, lcsMatches(base, theirs)));
}

/** Same merge as {@link diff3Merge}, but the per-side change regions come from
 *  git's own xdiff (`git diff --no-index -U0`, parsed by the main process)
 *  instead of the self LCS — identical hunk boundaries to `git merge-file` /
 *  IDEA, without the self diff3's fragmentation on repetitive content. */
export function diff3MergeHunks(
  ours: string[],
  base: string[],
  theirs: string[],
  hunksOurs: ChangeHunk[],
  hunksTheirs: ChangeHunk[],
): MergeChunk[] {
  const out: MergeChunk[] = [];
  /** `take` says which side's text the MERGED result uses for an "ok" region:
   *  the side that actually changed it, so a theirs-only edit is not thrown away. */
  const region = (
    type: "ok" | "conflict",
    take: "ours" | "theirs",
    b0: number,
    b1: number,
    o0: number,
    o1: number,
    t0: number,
    t1: number,
  ): MergeChunk => ({
    type,
    lines: type !== "ok" ? [] : take === "ours" ? ours.slice(o0, o1) : theirs.slice(t0, t1),
    ours: ours.slice(o0, o1),
    theirs: theirs.slice(t0, t1),
    baseRange: [b0, b1],
    oursRange: [o0, o1],
    theirsRange: [t0, t1],
  });
  let bi = 0;
  let oC = 0;
  let tC = 0;
  let io = 0;
  let it = 0;
  const stable = (upTo: number) => {
    if (upTo > bi) out.push(region("ok", "ours", bi, upTo, oC, oC + (upTo - bi), tC, tC + (upTo - bi)));
    oC += upTo - bi;
    tC += upTo - bi;
    bi = upTo;
  };
  while (io < hunksOurs.length || it < hunksTheirs.length) {
    const ho = hunksOurs[io];
    const ht = hunksTheirs[it];
    if (ho !== undefined && (ht === undefined || ho.b1 < ht.b0)) {
      // Ours-only change (strictly left of any theirs hunk): take ours.
      stable(ho.b0);
      out.push(region("ok", "ours", ho.b0, ho.b1, ho.s0, ho.s1, tC, tC + (ho.b1 - ho.b0)));
      oC = ho.s1;
      tC += ho.b1 - ho.b0;
      bi = ho.b1;
      io += 1;
      continue;
    }
    if (ht !== undefined && (ho === undefined || ht.b1 < ho.b0)) {
      // Theirs-only change: take theirs.
      stable(ht.b0);
      out.push(region("ok", "theirs", ht.b0, ht.b1, oC, oC + (ht.b1 - ht.b0), ht.s0, ht.s1));
      oC += ht.b1 - ht.b0;
      tC = ht.s1;
      bi = ht.b1;
      it += 1;
      continue;
    }
    // Overlapping (or touching) changes → conflict. Absorb the union.
    const b0 = Math.min(ho?.b0 ?? 0, ht?.b0 ?? 0);
    let b1 = Math.max(ho?.b1 ?? 0, ht?.b1 ?? 0);
    stable(b0);
    const o0 = oC;
    const t0 = tC;
    // Last absorbed hunk per side. Outside its OWN hunks a side matches the
    // base line-for-line, so the conflict tail past a side's last hunk extends
    // that side's range 1:1. Cutting the range at the last hunk (the old code)
    // left the side cursor short by (b1 - lastHunk.b1) and every later region
    // read the WRONG lines of that side's pane.
    let oEndB = ho?.b1 ?? b0;
    let o1 = ho?.s1 ?? oC;
    let tEndB = ht?.b1 ?? b0;
    let t1 = ht?.s1 ?? tC;
    io += 1;
    it += 1;
    for (;;) {
      const no = hunksOurs[io];
      if (no !== undefined && no.b0 <= b1) {
        b1 = Math.max(b1, no.b1);
        oEndB = no.b1;
        o1 = no.s1;
        io += 1;
        continue;
      }
      const nt = hunksTheirs[it];
      if (nt !== undefined && nt.b0 <= b1) {
        b1 = Math.max(b1, nt.b1);
        tEndB = nt.b1;
        t1 = nt.s1;
        it += 1;
        continue;
      }
      break;
    }
    o1 += Math.max(0, b1 - oEndB);
    t1 += Math.max(0, b1 - tEndB);
    const chunk = region("conflict", "ours", b0, b1, o0, o1, t0, t1);
    // Identical changes on both sides are not a real conflict.
    if (chunk.ours.join("\n") === chunk.theirs.join("\n")) {
      out.push({
        type: "ok",
        lines: chunk.ours.slice(),
        ours: chunk.ours,
        theirs: chunk.theirs,
        baseRange: chunk.baseRange,
        oursRange: chunk.oursRange,
        theirsRange: chunk.theirsRange,
      });
    } else {
      out.push(chunk);
    }
    oC = o1;
    tC = t1;
    bi = b1;
  }
  stable(base.length);
  return out;
}

// ---------------------------------------------------------------------------
// Row-aligned pane layout for the merge editor (self diff3 fallback)
// ---------------------------------------------------------------------------

/** A whole-line tint over 0-based display rows [a, b). */
export interface TintSpec {
  cls: string;
  a: number;
  b: number;
}

/** One merge region, occupying the same `h` display rows in all three panes. */
export interface LayoutBlock {
  kind: "ok" | "conflict";
  /** 0-based first display row (identical in every pane). */
  line0: number;
  /** Display rows the region occupies in every pane. */
  h: number;
  /** The region's base lines (what ✕ / "discard change" restores). */
  base: string[];
  /** conflict: candidate lines of each side (empty for ok blocks). */
  ours: string[];
  theirs: string[];
  /** True once the user picked a side (conflicts), always true for ok blocks. */
  resolved: boolean;
}

export interface PaneLayout {
  oRows: string[];
  rRows: string[];
  tRows: string[];
  tintO: TintSpec[];
  tintR: TintSpec[];
  tintT: TintSpec[];
  /** Rows appended to the RESULT band as pure filler (stripped before write-back). */
  padR: TintSpec[];
  blocks: LayoutBlock[];
}

/** Pad (or truncate) a line array to exactly `h` rows with empty fillers. */
export function padTo(rows: string[], h: number): string[] {
  const out = rows.slice(0, h);
  while (out.length < h) out.push("");
  return out;
}

/** Lay the diff3 chunks out as row-aligned fixed-height bands: every chunk gets
 *  height max(ours, theirs) and the shorter sides are filled with blank rows so
 *  line N of every pane shows the same region. `hunks` supplies git's own xdiff
 *  change regions when available (see {@link diff3MergeHunks}). */
export function layoutPanes(
  base: string[],
  ours: string[],
  theirs: string[],
  hunks?: { ours: ChangeHunk[]; theirs: ChangeHunk[] },
): PaneLayout {
  const L: PaneLayout = { oRows: [], rRows: [], tRows: [], tintO: [], tintR: [], tintT: [], padR: [], blocks: [] };
  const chunks =
    hunks !== undefined
      ? diff3MergeHunks(ours, base, theirs, hunks.ours, hunks.theirs)
      : diff3Merge(ours, base, theirs);
  for (const c of chunks) {
    const [b0, b1] = c.baseRange;
    const line0 = L.rRows.length;
    if (c.type === "ok") {
      const n = Math.max(c.ours.length, c.theirs.length, c.lines.length, 1);
      L.oRows.push(...padTo(c.ours, n));
      L.rRows.push(...padTo(c.lines, n));
      L.tRows.push(...padTo(c.theirs, n));
      // A side pane only tints what THAT side changed against the base, and only
      // the rows it actually has content for — the rest is filler.
      const baseTxt = base.slice(b0, b1).join("\n");
      if (c.ours.join("\n") !== baseTxt) {
        L.tintO.push({ cls: "nd-cmp-tint-ours", a: line0, b: line0 + c.ours.length });
      }
      if (c.theirs.join("\n") !== baseTxt) {
        L.tintT.push({ cls: "nd-cmp-tint-theirs", a: line0, b: line0 + c.theirs.length });
      }
      if (c.ours.length < n) L.tintO.push({ cls: "nd-cmp-pad", a: line0 + c.ours.length, b: line0 + n });
      if (c.theirs.length < n) L.tintT.push({ cls: "nd-cmp-pad", a: line0 + c.theirs.length, b: line0 + n });
      // Rows the result pane has no content for (deletion) are filler.
      if (c.lines.length < n) L.padR.push({ cls: "nd-cmp-pad", a: line0 + c.lines.length, b: line0 + n });
      L.blocks.push({ kind: "ok", line0, h: n, base: base.slice(b0, b1), ours: c.ours, theirs: c.theirs, resolved: true });
      continue;
    }
    const h = Math.max(c.ours.length, c.theirs.length, 1);
    L.oRows.push(...padTo(c.ours, h));
    L.rRows.push(...padTo(c.ours, h)); // starts as "take ours", like IDEA
    L.tRows.push(...padTo(c.theirs, h));
    L.tintO.push({ cls: "nd-cmp-tint-both", a: line0, b: line0 + c.ours.length });
    L.tintT.push({ cls: "nd-cmp-tint-both", a: line0, b: line0 + c.theirs.length });
    L.tintR.push({ cls: "nd-cmp-tint-both", a: line0, b: line0 + h });
    if (c.ours.length < h) {
      L.tintO.push({ cls: "nd-cmp-pad", a: line0 + c.ours.length, b: line0 + h });
      L.padR.push({ cls: "nd-cmp-pad", a: line0 + c.ours.length, b: line0 + h });
    }
    if (c.theirs.length < h) L.tintT.push({ cls: "nd-cmp-pad", a: line0 + c.theirs.length, b: line0 + h });
    L.blocks.push({ kind: "conflict", line0, h, base: base.slice(b0, b1), ours: c.ours, theirs: c.theirs, resolved: false });
  }
  return L;
}
