// IDEA's "Merge Revisions" editor, self-built (monaco ships no merge editor):
//
//     我方（只读）      |      Result（可编辑）      |      对方（只读）
//
// The three panes are ROW-ALIGNED — the diff3 region chunks are laid out as
// fixed-height bands (short sides padded with hatched filler rows), so line N of
// every pane always shows the same region and the gutter numbers line up exactly
// like IDEA's merge view.
//
//   · ours-only change      → blue band in the 我方 pane
//   · theirs-only change    → green band in the 对方 pane
//   · both changed (真冲突) → red band in all three + a badge strip with
//                             «  (take ours)  » (take theirs)
//   · filler rows           → hatched, and are stripped again before the result
//                             is written back to disk (they are view-only).
//
// Page Down / Page Up and F7 / Shift+F7 jump between conflicts (IDEA's
// "Page Down 9 of 21"); the current conflict is outlined in the result pane.
// Apply writes the (edited) result minus the filler rows and stages the file.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useDialogDrag } from "../hooks/useDialogDrag";
import { useT } from "../i18n";
import { conflictPaneLabels, type ConflictSourceInfo } from "../conflict-origin";
import { editorScheme, languageForPath, monaco, monacoTheme, useEditorScheme } from "../monaco/setup";
import { layoutPanes, padTo, type ChangeHunk, type LayoutBlock, type TintSpec } from "../merge3";

export interface ConflictVersions {
  base: string | null;
  ours: string | null;
  theirs: string | null;
  /** git-xdiff change regions per side (git diff --no-index -U0): every pane shows
   *  its OWN file content while conflicts still match git's layout.
   *  null = unavailable (renderer falls back to the self diff3). */
  oursHunks: ChangeHunk[] | null;
  theirsHunks: ChangeHunk[] | null;
}

type Editor = monaco.editor.IStandaloneCodeEditor;

const CMP_OPTIONS = {
  automaticLayout: true,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  fontSize: 12,
  lineNumbersMinChars: 3,
  overviewRulerLanes: 0,
  hideCursorInOverviewRuler: true,
  renderLineHighlight: "none" as const,
  scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8, useShadows: false },
};

function decos(specs: TintSpec[]): monaco.editor.IModelDeltaDecoration[] {
  const out: monaco.editor.IModelDeltaDecoration[] = [];
  for (const s of specs) {
    for (let l = s.a; l < s.b; l += 1) {
      out.push({
        range: new monaco.Range(l + 1, 1, l + 1, 1),
        options: { isWholeLine: true, className: s.cls, zIndex: 0 },
      });
    }
  }
  return out;
}

interface Props {
  path: string;
  yoursLabel: string;
  theirsLabel: string;
  fetchVersions(path: string): Promise<ConflictVersions>;
  /** Kept for API symmetry with the list dialog (single-file resolve). */
  onAccept(path: string, side: "ours" | "theirs"): void;
  /** Apply: write the (edited) result back and stage the file. */
  onApply(path: string, content: string): void;
  onClose(): void;
}

export function ConflictCompareDialog({
  path,
  yoursLabel,
  theirsLabel,
  fetchVersions,
  onApply,
  onClose,
}: Props) {
  const t = useT();
  const drag = useDialogDrag();
  const [data, setData] = useState<ConflictVersions | null>(null);
  const [nav, setNav] = useState({ i: 0, n: 0 });
  const oursHost = useRef<HTMLDivElement>(null);
  const resultHost = useRef<HTMLDivElement>(null);
  const theirsHost = useRef<HTMLDivElement>(null);
  const gutterLRef = useRef<HTMLDivElement>(null);
  const gutterRRef = useRef<HTMLDivElement>(null);
  /** Serialised result content with the filler rows already removed. */
  const collectRef = useRef<() => string>(() => "");
  const goToRef = useRef<(n: number) => void>(() => {});
  const updateGuttersRef = useRef<() => void>(() => {});
  const scheme = useEditorScheme();

  // setTheme 是 Monaco 全局的：明暗/皮肤切换时重刷三个 pane（编辑器实例不重建）。
  useEffect(() => {
    monaco.editor.setTheme(monacoTheme(scheme));
  }, [scheme]);

  useEffect(() => {
    let alive = true;
    setData(null);
    setNav({ i: 0, n: 0 });
    fetchVersions(path)
      .then((v) => {
        if (alive) setData(v);
      })
      .catch(() => {
        if (alive) onClose();
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    if (data === null) return;
    const h0 = oursHost.current;
    const h1 = resultHost.current;
    const h2 = theirsHost.current;
    if (h0 === null || h1 === null || h2 === null) return;
    const baseArr = (data.base ?? "").split("\n");
    const oursArr = (data.ours ?? "").split("\n");
    const theirsArr = (data.theirs ?? "").split("\n");
    // git's own xdiff hunks decide the layout: every pane shows its own file
    // content, and conflict regions match git / IDEA. The self diff3 is only the
    // fallback when the hunks could not be read.
    const L =
      data.oursHunks && data.theirsHunks
        ? layoutPanes(baseArr, oursArr, theirsArr, { ours: data.oursHunks, theirs: data.theirsHunks })
        : layoutPanes(baseArr, oursArr, theirsArr);
    const theme = monacoTheme(editorScheme());
    const lang = languageForPath(path);

    const mk = (host: HTMLDivElement, value: string, readOnly: boolean): Editor =>
      monaco.editor.create(host, { ...CMP_OPTIONS, readOnly, value, language: lang, theme });
    const oursEd = mk(h0, L.oRows.join("\n"), true);
    const resultEd = mk(h1, L.rRows.join("\n"), false);
    const theirsEd = mk(h2, L.tRows.join("\n"), true);
    const eds = [oursEd, resultEd, theirsEd];

    const colO = oursEd.createDecorationsCollection(decos(L.tintO));
    const colT = theirsEd.createDecorationsCollection(decos(L.tintT));
    const rTints = L.tintR.slice();
    const rPad = L.padR.slice();
    const colR = resultEd.createDecorationsCollection(decos(rTints));
    const padCol = resultEd.createDecorationsCollection(decos(rPad));
    const curCol = resultEd.createDecorationsCollection([]);

    // Badge strip per conflict — IDEA puts "✕ »" / "« ✕" buttons in the narrow
    // GUTTER between the panes, riding next to each conflict block, plus a soft
    // band connecting the changed regions across the gutter.
    const conflicts = L.blocks.filter((b) => b.kind === "conflict");

    const trackL = gutterLRef.current;
    const trackR = gutterRRef.current;
    /** y offset of a track's top relative to the result editor's content origin. */
    const trackOff = (tr: HTMLDivElement | null): number =>
      tr === null ? 0 : tr.getBoundingClientRect().top - h1.getBoundingClientRect().top;
    const offL = trackOff(trackL);
    const offR = trackOff(trackR);

    const bandCls = (tint: string): string =>
      tint === "nd-cmp-tint-ours" ? "b-ours" : tint === "nd-cmp-tint-theirs" ? "b-theirs" : "b-both";
    const mkBand = (tr: HTMLDivElement | null, off: number, tint: string, line0: number, h: number): void => {
      // Zero-length tints (a side DELETED those lines — the pane shows hatched
      // blanks) would still render as a min-height 3px dash: pure noise.
      if (tr === null || tint === "nd-cmp-pad" || h <= 0) return;
      const el = document.createElement("div");
      el.className = `nd-cmp-band ${bandCls(tint)}`;
      // Hover hint — the bands are meaningless dots unless they explain themselves.
      el.title =
        tint === "nd-cmp-tint-ours"
          ? t("git.bandOurs")
          : tint === "nd-cmp-tint-theirs"
            ? t("git.bandTheirs")
            : t("git.bandBoth");
      el.dataset.line0 = String(line0);
      el.dataset.h = String(h);
      el.dataset.off = String(off);
      tr.appendChild(el);
    };
    for (const s of L.tintO) mkBand(trackL, offL, s.cls, s.a, s.b - s.a);
    for (const s of L.tintT) mkBand(trackR, offR, s.cls, s.a, s.b - s.a);

    // Text glyphs ("»", "↩") render small and sit below the optical centre in a
    // button; VS Code uses stroke SVGs, so we do too — perfectly centred.
    const GLYPHS: Record<string, string> = {
      "✕": '<path d="M4 4l6 6M10 4l-6 6"/>',
      "»": '<path d="M4 3.5L8 7l-4 3.5M8 3.5L12 7l-4 3.5"/>',
      "«": '<path d="M10 3.5L6 7l4 3.5M6 3.5L2 7l4 3.5"/>',
      "↩": '<path d="M6.5 3.5L3 7l3.5 3.5M3 7h6.5a2.75 2.75 0 0 1 2.75 2.75v.75"/>',
    };
    const glyphSvg = (g: string): string =>
      `<svg viewBox="0 0 14 14" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${GLYPHS[g] ?? ""}</svg>`;

    const mkCluster = (
      tr: HTMLDivElement | null,
      off: number,
      line0: number,
      h: number,
      items: Array<[txt: string, title: string, fn: () => void]>,
    ): HTMLDivElement | null => {
      if (tr === null) return null;
      const dom = document.createElement("div");
      dom.className = "nd-cmp-gcluster";
      for (const [txt, title, fn] of items) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "nd-cmp-zone-btn";
        btn.innerHTML = glyphSvg(txt);
        btn.title = title;
        btn.onclick = () => fn();
        dom.appendChild(btn);
      }
      dom.dataset.line0 = String(line0);
      dom.dataset.h = String(h);
      dom.dataset.off = String(off);
      tr.appendChild(dom);
      return dom;
    };
    const clusters = conflicts.map((b) => ({
      b,
      // VS Code parity: two icon buttons, terse tooltips ("应用", not "使用
      // 我方的版本（branch…）"); undo is a plain button on the resolved cluster.
      left: mkCluster(trackL, offL, b.line0, b.h, [
        ["✕", t("git.takeBaseShort"), () => applyChoice(b, "base")],
        ["»", t("git.acceptShort"), () => applyChoice(b, "ours")],
      ]),
      right: mkCluster(trackR, offR, b.line0, b.h, [
        ["«", t("git.acceptShort"), () => applyChoice(b, "theirs")],
        ["✕", t("git.takeBaseShort"), () => applyChoice(b, "base")],
      ]),
    }));

    /** Original Result lines of each conflict region — undo needs the exact
     *  pre-choice content to restore. */
    const origRegion = new Map<LayoutBlock, string[]>();
    for (const b of conflicts) {
      origRegion.set(b, L.rRows.slice(b.line0, b.line0 + b.h));
    }
    /** Cluster DOM saved when swapped to the undo button, for restore. */
    const savedChildren = new Map<HTMLDivElement, Element[]>();

    function applyChoice(b: LayoutBlock, side: "ours" | "theirs" | "base"): void {
      if (b.kind !== "conflict" || b.resolved) return;
      const model = resultEd.getModel();
      if (model === null) return;
      const keepScroll = resultEd.getScrollTop();
      if (side !== "base") {
        const text = padTo(side === "ours" ? b.ours : b.theirs, b.h);
        resultEd.executeEdits("merge", [
          {
            range: new monaco.Range(b.line0 + 1, 1, b.line0 + b.h, model.getLineMaxColumn(b.line0 + b.h)),
            text: text.join("\n"),
          },
        ]);
        // executeEdits selects the inserted range — collapse it (IDEA leaves no
        // giant blue selection after a conflict choice).
        resultEd.setSelection(new monaco.Range(b.line0 + text.length + 1, 1, b.line0 + text.length + 1, 1));
      } else {
        resultEd.executeEdits("merge", [
          {
            range: new monaco.Range(b.line0 + 1, 1, b.line0 + b.h, model.getLineMaxColumn(b.line0 + b.h)),
            text: padTo(b.base, b.h).join("\n"),
          },
        ]);
        resultEd.setSelection(new monaco.Range(b.line0 + b.h + 1, 1, b.line0 + b.h + 1, 1));
      }
      b.resolved = true;
      // Re-tint: colour only the CHOSEN lines, hatch the padded remainder —
      // a full-region wash turns a 19-line conflict into a solid colour slab.
      const drop = (arr: TintSpec[]): void => {
        const at = arr.findIndex((s) => s.a === b.line0 && s.b === b.line0 + b.h && s.cls === "nd-cmp-tint-both");
        if (at >= 0) arr.splice(at, 1);
      };
      drop(rTints);
      drop(rPad);
      if (side === "ours" || side === "theirs") {
        const pick = side === "ours" ? b.ours : b.theirs;
        if (pick.length > 0) {
          rTints.push({
            cls: side === "ours" ? "nd-cmp-tint-ours" : "nd-cmp-tint-theirs",
            a: b.line0,
            b: b.line0 + pick.length,
          });
        }
        if (pick.length < b.h) rPad.push({ cls: "nd-cmp-pad", a: b.line0 + pick.length, b: b.line0 + b.h });
      }
      colR.set(decos(rTints));
      padCol.set(decos(rPad));
      // Swap both clusters to a single ↩ undo button (VS Code marks resolved
      // conflicts with one glyph — no text label, no menu). The button is
      // tinted with the applied side's colour and the tooltip names it, so
      // "which side did I take?" stays answerable after the fact.
      const cl = clusters[conflicts.indexOf(b)];
      if (cl !== undefined) {
        for (const dom of [cl.left, cl.right]) {
          if (dom === null) continue;
          savedChildren.set(dom, Array.from(dom.children));
          const undo = document.createElement("button");
          undo.type = "button";
          undo.className = `nd-cmp-zone-btn nd-cmp-zone-applied-${side}`;
          undo.innerHTML = glyphSvg("↩");
          const applied = side === "ours" ? yoursLabel : side === "theirs" ? theirsLabel : t("git.takeBaseShort");
          undo.title = `${t("git.undoChoice")}（${applied}）`;
          undo.onclick = () => undoChoice(b);
          dom.replaceChildren(undo);
          dom.classList.add("resolved");
        }
      }
      // Do NOT auto-jump to the next unresolved conflict (IDEA does, but it
      // yanks the viewport away from where the user is working — typically to
      // the topmost remaining conflict). Navigation stays manual: F7 / Page
      // Down / the header arrows. Monaco reveals the cursor a frame later, so
      // the scroll is restored twice.
      resultEd.setScrollTop(keepScroll);
      requestAnimationFrame(() => requestAnimationFrame(() => resultEd.setScrollTop(keepScroll)));
    }

    /** Take a choice back: restore the conflict region verbatim and the
     *  ✕»/«✕ buttons, so either side (or base) can be applied again. */
    function undoChoice(b: LayoutBlock): void {
      if (b.kind !== "conflict" || !b.resolved) return;
      const model = resultEd.getModel();
      const orig = origRegion.get(b);
      if (model === null || orig === undefined) return;
      const keepScroll = resultEd.getScrollTop();
      resultEd.executeEdits("merge", [
        {
          range: new monaco.Range(b.line0 + 1, 1, b.line0 + b.h, model.getLineMaxColumn(b.line0 + b.h)),
          text: orig.join("\n"),
        },
      ]);
      resultEd.setSelection(new monaco.Range(b.line0 + 1, 1, b.line0 + 1, 1));
      // The restored selection would reveal itself on the next frame — hold the
      // viewport so taking a choice back does not move the view either.
      resultEd.setScrollTop(keepScroll);
      requestAnimationFrame(() => requestAnimationFrame(() => resultEd.setScrollTop(keepScroll)));
      b.resolved = false;
      // Region tints back to the unresolved layout: both-tint over the whole
      // region, hatch after ours' line count (mirrors layoutPanes' initial state).
      const wipe = (arr: TintSpec[]): void => {
        for (let i = arr.length - 1; i >= 0; i -= 1) {
          const s = arr[i];
          if (s !== undefined && s.a < b.line0 + b.h && s.b > b.line0) arr.splice(i, 1);
        }
      };
      wipe(rTints);
      wipe(rPad);
      rTints.push({ cls: "nd-cmp-tint-both", a: b.line0, b: b.line0 + b.h });
      if (b.ours.length < b.h) rPad.push({ cls: "nd-cmp-pad", a: b.line0 + b.ours.length, b: b.line0 + b.h });
      colR.set(decos(rTints));
      padCol.set(decos(rPad));
      const cl = clusters[conflicts.indexOf(b)];
      if (cl !== undefined) {
        for (const dom of [cl.left, cl.right]) {
          if (dom === null) continue;
          const saved = savedChildren.get(dom);
          if (saved !== undefined) dom.replaceChildren(...saved);
          savedChildren.delete(dom);
          dom.classList.remove("resolved");
        }
      }
    }

    /** Keep the gutter buttons/bands glued to their conflict rows while scrolling. */
    function updateGutters(): void {
      const lineHeight = resultEd.getOption(monaco.editor.EditorOption.lineHeight);
      const st = resultEd.getScrollTop();
      for (const tr of [trackL, trackR]) {
        if (tr === null) continue;
        const trackH = tr.clientHeight;
        for (const el of Array.from(tr.children) as HTMLElement[]) {
          const line0 = Number(el.dataset.line0 ?? "");
          const off = Number(el.dataset.off ?? "0");
          if (!Number.isFinite(line0) || el.dataset.line0 === undefined) continue;
          const h = Number(el.dataset.h ?? "1");
          const y0 = resultEd.getTopForLineNumber(line0 + 1) - st + off;
          if (el.classList.contains("nd-cmp-gcluster")) {
            // Pin the «/» cluster inside the visible track — a conflict at the
            // very top/bottom of the file would otherwise be half-clipped by
            // the track's overflow:hidden. Hide it once the block is fully
            // scrolled past the opposite edge.
            const bottom = resultEd.getTopForLineNumber(line0 + h) + lineHeight - st + off;
            el.style.visibility = bottom < 0 || y0 > trackH ? "hidden" : "visible";
            el.style.top = `${Math.max(0, Math.min(y0 - 10, trackH - 20))}px`;
            continue;
          }
          el.style.top = `${y0}px`;
          if (!el.classList.contains("nd-cmp-band")) continue;
          const y1 = resultEd.getTopForLineNumber(line0 + h) + lineHeight - st + off;
          el.style.height = `${Math.max(3, y1 - y0)}px`;
        }
      }
    }
    updateGuttersRef.current = updateGutters;

    let curIdx = 0;
    function goTo(n: number): void {
      if (conflicts.length === 0) return;
      const i = Math.min(Math.max(n, 0), conflicts.length - 1);
      curIdx = i;
      const b = conflicts[i];
      if (b === undefined) return;
      const top = Math.max(0, resultEd.getTopForLineNumber(b.line0 + 1) - 20);
      eds.forEach((ed) => ed.setScrollTop(top));
      curCol.set([
        {
          range: new monaco.Range(b.line0 + 1, 1, b.line0 + b.h, 1),
          options: { isWholeLine: true, className: "nd-cmp-current", zIndex: 2 },
        },
      ]);
      setNav({ i: i + 1, n: conflicts.length });
      updateGuttersRef.current();
    }
    goToRef.current = goTo;

    collectRef.current = (): string => {
      const model = resultEd.getModel();
      if (model === null) return "";
      const kill = new Set<number>();
      for (const r of padCol.getRanges()) {
        for (let l = r.startLineNumber; l <= r.endLineNumber; l += 1) kill.add(l);
      }
      const out: string[] = [];
      for (let l = 1; l <= model.getLineCount(); l += 1) {
        if (!kill.has(l)) out.push(model.getLineContent(l));
      }
      return out.join("\n");
    };

    // Same keybindings as IDEA's merge editor: page up/down and F7/Shift+F7 walk
    // through the conflicts instead of paging the text.
    for (const ed of eds) {
      ed.addCommand(monaco.KeyCode.PageDown, () => goTo(curIdx + 1));
      ed.addCommand(monaco.KeyCode.PageUp, () => goTo(curIdx - 1));
      ed.addCommand(monaco.KeyCode.F7, () => goTo(curIdx + 1));
      ed.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.F7, () => goTo(curIdx - 1));
    }
    // Undo/redo reveals the restored cursor — for a first edit that is (1,1),
    // yanking the viewport to the top of the file. Hold the scroll position
    // instead: undo should change the text, not where the user is looking.
    // Monaco's reveal runs a frame later, so the restore is deferred twice.
    const holdScrollUndo = (key: number, action: string): void => {
      resultEd.addCommand(key, () => {
        const keep = resultEd.getScrollTop();
        resultEd.trigger("merge", action, null);
        resultEd.setScrollTop(keep);
        requestAnimationFrame(() => requestAnimationFrame(() => resultEd.setScrollTop(keep)));
      });
    };
    holdScrollUndo(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyZ, "undo");
    holdScrollUndo(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyY, "redo");
    holdScrollUndo(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyZ, "redo");

    // Linked scrolling (IDEA's "synchronize scrolling" is always on here).
    let syncing = false;
    const wires = eds.map((src, i) =>
      src.onDidScrollChange((e) => {
        if (syncing || !e.scrollTopChanged) return;
        syncing = true;
        eds.forEach((dst, j) => {
          if (j !== i) dst.setScrollTop(e.scrollTop);
        });
        syncing = false;
      }),
    );
    // Gutter buttons/bands must ride along with every scroll and edit.
    wires.push(resultEd.onDidScrollChange(() => updateGuttersRef.current()));
    wires.push(resultEd.onDidChangeModelContent(() => updateGuttersRef.current()));

    goTo(0);

    return () => {
      wires.forEach((w) => w.dispose());
      collectRef.current = () => "";
      goToRef.current = () => {};
      updateGuttersRef.current = () => {};
      for (const tr of [gutterLRef.current, gutterRRef.current]) {
        if (tr !== null) tr.replaceChildren();
      }
      [colO, colT, colR, padCol, curCol].forEach((c) => c.clear());
      eds.forEach((ed) => {
        ed.getModel()?.dispose();
        ed.dispose();
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, path]);

  const norm = path.replace(/\\/g, "/");
  const slash = norm.lastIndexOf("/");
  const name = slash >= 0 ? norm.slice(slash + 1) : norm;
  const dir = slash >= 0 ? norm.slice(0, slash) : "";

  // Portaled to document.body: this dialog is opened from hosts nested in their own
  // stacking contexts (CommitTab → .nd-drawer is `position:fixed; z-index:90`), and a
  // z-index only counts inside its nearest stacking context. Rendered in place, the
  // overlay's 240 never escaped the drawer and the right-edge activity strip
  // (.nd-panel-strip, root-level z-index:100) painted on top of it.
  return createPortal(
    <div className="nd-overlay nd-overlay-center nd-diffdlg-overlay" onMouseDown={onClose}>
      <div
        className="nd-dialog nd-conflict-compare"
        role="dialog"
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-diffdlg-head" {...drag}>
          <Icon name="diff" size={14} />
          <span className="nd-diffdlg-name">{name}</span>
          {dir !== "" ? <span className="nd-diffdlg-dir">({dir})</span> : null}
          <span className="nd-cmp-legend">
            <i className="nd-cmp-swatch sw-ours" /> {t("git.conflictLegendOurs")}
            <i className="nd-cmp-swatch sw-theirs" /> {t("git.conflictLegendTheirs")}
            <i className="nd-cmp-swatch sw-both" /> {t("git.conflictLegendBoth")}
          </span>
          <div className="nd-diffdlg-right">
            <button
              type="button"
              className="icon-btn nd-diffdlg-navbtn"
              title="Shift+F7"
              aria-label={t("git.conflictPrev")}
              disabled={nav.n === 0}
              onClick={() => goToRef.current(nav.i - 2)}
            >
              <span className="nd-diffdlg-chev up">
                <Icon name="chevron" size={11} />
              </span>
            </button>
            <button
              type="button"
              className="icon-btn nd-diffdlg-navbtn"
              title="F7"
              aria-label={t("git.conflictNext")}
              disabled={nav.n === 0}
              onClick={() => goToRef.current(nav.i)}
            >
              <span className="nd-diffdlg-chev down">
                <Icon name="chevron" size={11} />
              </span>
            </button>
            {nav.n > 0 ? (
              <span className="nd-diffdlg-count" title={t("git.conflictNavHint")}>
                {t("git.conflictNav", { i: nav.i, n: nav.n })}
              </span>
            ) : null}
            <button type="button" className="icon-btn nd-push-close" onClick={onClose}>
              <Icon name="x" size={15} />
            </button>
          </div>
        </header>
        <div className="nd-conflict-compare-body">
          {data === null ? null : (
            <>
              <section className="nd-conflict-pane nd-conflict-pane--ours">
                <div className="nd-conflict-pane-head">{yoursLabel}</div>
                <div className="nd-conflict-pane-body">
                  <div ref={oursHost} className="nd-conflict-monaco" />
                </div>
              </section>
              <div className="nd-cmp-gutter">
                <div className="nd-cmp-gutter-spacer" />
                <div ref={gutterLRef} className="nd-cmp-gutter-track" />
              </div>
              <section className="nd-conflict-pane nd-conflict-pane--result">
                <div className="nd-conflict-pane-head">{t("git.conflictResult")}</div>
                <div className="nd-conflict-pane-body">
                  <div ref={resultHost} className="nd-conflict-monaco" />
                </div>
              </section>
              <div className="nd-cmp-gutter">
                <div className="nd-cmp-gutter-spacer" />
                <div ref={gutterRRef} className="nd-cmp-gutter-track" />
              </div>
              <section className="nd-conflict-pane nd-conflict-pane--theirs">
                <div className="nd-conflict-pane-head">{theirsLabel}</div>
                <div className="nd-conflict-pane-body">
                  <div ref={theirsHost} className="nd-conflict-monaco" />
                </div>
              </section>
            </>
          )}
        </div>
        <footer className="nd-conflict-compare-footer">
          <button type="button" className="nd-commit-submit nd-commit-submit--secondary" onClick={onClose}>
            {t("git.cancel")}
          </button>
          <button
            type="button"
            className="nd-commit-submit"
            disabled={data === null}
            onClick={() => onApply(path, collectRef.current())}
          >
            {t("git.conflictApply")}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
