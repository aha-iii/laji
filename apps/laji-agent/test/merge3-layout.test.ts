// The merge editor renders the three panes ROW-ALIGNED: every diff3 region
// becomes a fixed-height band in all three editors (short sides filled with
// filler rows) so line N of every pane shows the same region. These tests pin
// that invariant plus the "apply = result minus filler" contract — if it breaks,
// the panes desynchronise or filler rows leak into the file written to disk.
import { describe, expect, it } from "vitest";

import { diff3Merge, diff3MergeHunks, layoutPanes, padTo } from "../src/renderer/merge3";

function check(baseS: string, oursS: string, theirsS: string) {
  const base = baseS.split("\n");
  const ours = oursS.split("\n");
  const theirs = theirsS.split("\n");
  const L = layoutPanes(base, ours, theirs);

  // Panes are always equally tall …
  expect(L.oRows.length).toBe(L.rRows.length);
  expect(L.tRows.length).toBe(L.rRows.length);

  // … the bands partition those rows in order, with no gap or overlap …
  let cursor = 0;
  for (const b of L.blocks) {
    expect(b.line0).toBe(cursor);
    expect(b.h).toBeGreaterThanOrEqual(1);
    cursor += b.h;
  }
  expect(cursor).toBe(L.rRows.length);

  // … every filler row is empty in the result pane …
  for (const s of L.padR) {
    for (let l = s.a; l < s.b; l += 1) expect(L.rRows[l]).toBe("");
  }

  // … and a conflict starts out showing our side, in red in all three panes.
  for (const b of L.blocks) {
    if (b.kind !== "conflict") continue;
    expect(L.rRows.slice(b.line0, b.line0 + b.h)).toEqual(padTo(b.ours, b.h));
    expect(b.ours).not.toEqual(b.theirs);
    expect(L.tintR).toContainEqual({ cls: "nd-cmp-tint-both", a: b.line0, b: b.line0 + b.h });
  }

  // What git receives after "Apply": the result minus the filler rows.
  const kill = new Set<number>();
  for (const s of L.padR) for (let l = s.a; l < s.b; l += 1) kill.add(l);
  return { L, applied: L.rRows.filter((_, i) => !kill.has(i)).join("\n") };
}

describe("merge editor row-aligned layout", () => {
  it("keeps identical inputs byte-identical", () => {
    expect(check("a\nb\nc", "a\nb\nc", "a\nb\nc").applied).toBe("a\nb\nc");
  });

  it("auto-merges disjoint edits and tints each side in its own colour", () => {
    const { L, applied } = check("a\nb\nc\nd\ne", "a\nB\nc\nd\ne", "a\nb\nc\nd\nE");
    expect(L.blocks.filter((b) => b.kind === "conflict")).toHaveLength(0);
    expect(applied).toBe("a\nB\nc\nd\nE");
    expect(L.tintO.some((t) => t.cls === "nd-cmp-tint-ours")).toBe(true);
    expect(L.tintT.some((t) => t.cls === "nd-cmp-tint-theirs")).toBe(true);
  });

  it("flags a both-sides edit as a conflict defaulting to ours", () => {
    const { L, applied } = check("a\nb\nc", "a\nOURS\nc", "a\nTHEIRS\nc");
    const cf = L.blocks.filter((b) => b.kind === "conflict");
    expect(cf).toHaveLength(1);
    expect(cf[0]?.h).toBe(1);
    expect(applied).toBe("a\nOURS\nc");
  });

  it("pads the band to the longer side when both sides insert", () => {
    const { L, applied } = check("a\nd", "a\nb1\nb2\nd", "a\nz1\nz2\nz3\nd");
    const cf = L.blocks.filter((b) => b.kind === "conflict")[0];
    expect(cf?.h).toBe(3);
    expect(L.rRows[(cf?.line0 ?? 0) + 2]).toBe("");
    expect(applied).toBe("a\nb1\nb2\nd");
  });

  it("fills the alignment hole left by a one-sided deletion", () => {
    const { L, applied } = check("a\nb\nc", "a\nc", "a\nb\nc");
    expect(L.blocks.filter((b) => b.kind === "conflict")).toHaveLength(0);
    expect(L.padR.length).toBeGreaterThan(0);
    expect(applied).toBe("a\nc");
  });

  it("treats an identical change on both sides as resolved, not a conflict", () => {
    const { L, applied } = check("a\nb\nc", "a\nX\nc", "a\nX\nc");
    expect(L.blocks.filter((b) => b.kind === "conflict")).toHaveLength(0);
    expect(applied).toBe("a\nX\nc");
  });

  it("merges an append at EOF and an added file (empty base)", () => {
    expect(check("a\nb", "a\nb\nc", "a\nb").applied).toBe("a\nb\nc");
    expect(check("", "l1\nl2", "").applied).toBe("l1\nl2");
  });

  it("partitions base/ours/theirs exactly across the diff3 chunks", () => {
    const base = ["a", "b", "c", "d", "e", "f"];
    const ours = ["a", "B", "c", "d", "e", "f", "g"];
    const theirs = ["a", "b", "c", "D", "e", "f"];
    let bo = 0;
    let oo = 0;
    let to = 0;
    for (const c of diff3Merge(ours, base, theirs)) {
      expect(c.baseRange[0]).toBe(bo);
      expect(c.oursRange[0]).toBe(oo);
      expect(c.theirsRange[0]).toBe(to);
      bo = c.baseRange[1];
      oo = c.oursRange[1];
      to = c.theirsRange[1];
    }
    expect(bo).toBe(base.length);
    expect(oo).toBe(ours.length);
    expect(to).toBe(theirs.length);
  });
});


describe("layoutPanes with git xdiff hunks", () => {
  const H = (b0: number, b1: number, s0: number, s1: number) => ({ b0, b1, s0, s1 });

  it("shows each pane its OWN lines in one-sided regions (the stash-pop regression)", () => {
    // Real shape of the recloud pom conflict: ours rewrote the version line,
    // theirs only bumped a property further down. git merge-file's ok region
    // carries OUR line — but the theirs pane must still show theirs' own text,
    // which is exactly what the old layoutFromMerged path got wrong.
    const base = [
      "<project>",
      "  <version>${revision}</version>",
      "  <mid/>",
      "  <rev>6.0.0</rev>",
      "</project>",
    ];
    const ours = [
      "<project>",
      "  <version>5.3.3.9</version>",
      "  <mid/>",
      "  <rev>6.0.0</rev>",
      "</project>",
    ];
    const theirs = [
      "<project>",
      "  <version>${revision}</version>",
      "  <mid/>",
      "  <rev>6.0.1.67</rev>",
      "</project>",
    ];
    const L = layoutPanes(base, ours, theirs, {
      ours: [H(1, 2, 1, 2)],
      theirs: [H(3, 4, 3, 4)],
    });
    // disjoint hunks → no conflict at all
    expect(L.blocks.every((b) => b.kind === "ok")).toBe(true);
    // one-sided region: each pane keeps its OWN text — the theirs pane must NOT
    // inherit ours' version line the way the old merged-text layout did
    expect(L.oRows[1]).toBe("  <version>5.3.3.9</version>");
    expect(L.tRows[1]).toBe("  <version>${revision}</version>");
    expect(L.oRows[3]).toBe("  <rev>6.0.0</rev>");
    expect(L.tRows[3]).toBe("  <rev>6.0.1.67</rev>");
    // result takes each side's edit in its own region
    expect(L.rRows[1]).toBe("  <version>5.3.3.9</version>");
    expect(L.rRows[3]).toBe("  <rev>6.0.1.67</rev>");
  });

  it("builds a conflict from overlapping git hunks with per-side candidates", () => {
    const base = ["a", "x", "c"];
    const ours = ["a", "OURS", "c"];
    const theirs = ["a", "T1", "T2", "c"];
    const L = layoutPanes(base, ours, theirs, { ours: [H(1, 2, 1, 2)], theirs: [H(1, 2, 1, 3)] });
    const conflict = L.blocks.find((b) => b.kind === "conflict");
    expect(conflict).toBeDefined();
    // display: a(0) OURS(1) pad(2) c(3)
    expect(L.oRows).toEqual(["a", "OURS", "", "c"]);
    expect(L.tRows).toEqual(["a", "T1", "T2", "c"]);
    expect(L.rRows).toEqual(["a", "OURS", "", "c"]);
  });

  it("produces the same chunk partition as the self LCS for overlapping edits", () => {
    const base = ["a", "x", "c"];
    const ours = ["a", "OURS", "c"];
    const theirs = ["a", "T1", "T2", "c"];
    const selfChunks = diff3Merge(ours, base, theirs);
    const gitChunks = diff3MergeHunks(ours, base, theirs, [H(1, 2, 1, 2)], [H(1, 2, 1, 3)]);
    expect(gitChunks).toEqual(selfChunks);
  });

  it("falls back to the self diff3 when git hunks are unavailable", () => {
    const base = ["a", "x", "c"];
    const ours = ["a", "OURS", "c"];
    const theirs = ["a", "T1", "T2", "c"];
    const L = layoutPanes(base, ours, theirs);
    expect(L.oRows).toEqual(["a", "OURS", "", "c"]);
    expect(L.tRows).toEqual(["a", "T1", "T2", "c"]);
  });

  it("keeps the apply contract: result minus filler equals the resolved text", () => {
    // ours 1 row vs theirs 2 rows → the shorter RESULT side gets a filler row
    // that must never reach the file written back by Apply.
    const base = ["one", "B1", "three"];
    const ours = ["one", "O1", "three"];
    const theirs = ["one", "T1", "T2", "three"];
    const L = layoutPanes(base, ours, theirs, { ours: [H(1, 2, 1, 2)], theirs: [H(1, 2, 1, 3)] });
    const pads = new Set<number>();
    for (const s of L.padR) for (let l = s.a; l < s.b; l += 1) pads.add(l);
    expect(pads.size).toBe(1);
    // Result starts as "take ours" inside the conflict
    expect(L.rRows.filter((_, i) => !pads.has(i)).join("\n")).toBe(["one", "O1", "three"].join("\n"));
  });

  it("keeps the untouched side aligned after a conflict whose tail is ours-only (drift regression)", () => {
    // Real shape of the recloud pom conflict: ours rewrote a WIDE base region
    // while theirs changed ONE line inside it. The conflict's base range ends
    // at OURS' hunk end; the base lines past theirs' hunk are unchanged in
    // theirs, so theirs' range must extend 1:1 — otherwise theirs' cursor ends
    // up short and every later region shows the wrong lines of theirs' file.
    const base = ["l0", "l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8", "l9"];
    const ours = ["l0", "l1", "OURS", "l8", "l9"];
    const theirs = ["l0", "l1", "l2", "l3", "T4", "l5", "l6", "l7", "l8", "l9"];
    const L = layoutPanes(base, ours, theirs, {
      ours: [H(2, 8, 2, 3)],
      theirs: [H(4, 5, 4, 5)],
    });
    const conflict = L.blocks.find((b) => b.kind === "conflict");
    expect(conflict).toBeDefined();
    // theirs' candidate is its FULL version of the conflict region: the
    // untouched head (region starts at ours' hunk start), its edit, the tail
    expect(conflict?.theirs).toEqual(["l2", "l3", "T4", "l5", "l6", "l7"]);
    expect(conflict?.ours).toEqual(["OURS"]);
    // after the conflict both panes are back in lockstep (l8/l9 region)
    expect(L.oRows.at(-2)).toBe("l8");
    expect(L.tRows.at(-2)).toBe("l8");
    expect(L.oRows.at(-1)).toBe("l9");
    expect(L.tRows.at(-1)).toBe("l9");
  });

  it("tints a one-sided change on its own display row after a lopsided conflict", () => {
    // Conflict: ours 1 row vs theirs 3 rows → 2 fillers in the ours pane. The
    // ours-only change AFTER it must be banded on its display row, not shifted.
    const base = ["a", "x", "c", "d", "e", "f", "g"];
    const ours = ["a", "OURS", "c", "d", "e", "f", "CHANGED", "g"];
    const theirs = ["a", "T1", "T2", "T3", "c", "d", "e", "f", "g"];
    const L = layoutPanes(base, ours, theirs, {
      ours: [H(1, 2, 1, 2), H(6, 7, 6, 7)],
      theirs: [H(1, 2, 1, 4)],
    });
    const row = L.oRows.indexOf("CHANGED");
    expect(row).toBeGreaterThan(-1);
    expect(L.tintO.some((t) => t.cls === "nd-cmp-tint-ours" && t.a === row && t.b === row + 1)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// diffPreviewRows — unified ours-vs-theirs preview in the conflicts dialog
// ---------------------------------------------------------------------------

import { diffPreviewRows } from "../src/renderer/merge3";

describe("diffPreviewRows", () => {
  it("emits del/add rows around a change with context", () => {
    const ours = ["a", "b", "OLD", "c", "d", "e", "f", "g", "h"];
    const theirs = ["a", "b", "NEW1", "NEW2", "c", "d", "e", "f", "g", "h"];
    const rows = diffPreviewRows(ours, theirs);
    const kinds = rows.map((r) => r.kind).join(",");
    expect(kinds).toBe("ctx,ctx,del,add,add,ctx,ctx,gap");
    expect(rows.find((r) => r.kind === "del")?.no).toBe(3);
    expect(rows.find((r) => r.kind === "add")?.text).toBe("NEW1");
    expect(rows.find((r) => r.kind === "add")?.no).toBe(3);
  });

  it("collapses far-apart regions with gap rows and never duplicates lines", () => {
    const ours: string[] = [];
    const theirs: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      ours.push(`l${i}`);
      theirs.push(i === 15 ? `X${i}` : `l${i}`);
    }
    const rows = diffPreviewRows(ours, theirs);
    const oursNos = rows.filter((r) => r.kind === "ctx" || r.kind === "del").map((r) => r.no);
    const theirsNos = rows.filter((r) => r.kind === "ctx" || r.kind === "add").map((r) => r.no);
    expect(new Set(oursNos).size).toBe(oursNos.length);
    expect(new Set(theirsNos).size).toBe(theirsNos.length);
    expect(rows.some((r) => r.kind === "gap")).toBe(true);
    expect(rows.filter((r) => r.kind === "del").length).toBe(1);
  });

  it("identical sides yield only context and gaps", () => {
    const rows = diffPreviewRows(["a", "b", "c", "d", "e", "f"], ["a", "b", "c", "d", "e", "f"]);
    expect(rows.every((r) => r.kind === "ctx" || r.kind === "gap")).toBe(true);
    expect(rows.some((r) => r.kind === "gap")).toBe(true);
  });
});
