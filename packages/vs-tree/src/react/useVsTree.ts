// React binding for VS Code's AsyncDataTree.
//
// The tree is an imperative DOM widget, so it is created once per container and
// kept in a ref; props are read through a ref too, so a re-render never rebuilds
// the widget (rebuilding would drop scroll position, expansion and selection).

import { useCallback, useEffect, useRef, useState } from "react";

import "../vs/base/browser/ui/codicons/codicon/codicon-font.css";
import "../vs/base/browser/ui/codicons/codicon/codicon-icons.css";
import { AsyncDataTree, type IAsyncDataTreeOptions } from "../vs/base/browser/ui/tree/asyncDataTree";
import type { IAsyncDataSource, ITreeRenderer } from "../vs/base/browser/ui/tree/tree";
import type { IListVirtualDelegate } from "../vs/base/browser/ui/list/list";

export interface UseVsTreeOptions<T, TInput> {
  /** Node identity + lazy children loading (AsyncDataTree expands via promises). */
  dataSource: IAsyncDataSource<TInput, T>;
  delegate: IListVirtualDelegate<T>;
  renderers: ITreeRenderer<T, void, unknown>[];
  /** Root input; changing it re-runs `setInput`. */
  input: TInput | null;
  options?: IAsyncDataTreeOptions<T, void>;
  /** Fires once the widget exists, so callers can wire their own listeners. */
  onReady?(tree: AsyncDataTree<TInput, T, void>): void;
}

export interface VsTreeHandle<T, TInput> {
  containerRef: React.RefObject<HTMLDivElement | null>;
  tree: AsyncDataTree<TInput, T, void> | null;
  /** Re-run the renderers (theme/decoration changes) without touching state. */
  rerender(): void;
}

export function useVsTree<T, TInput>(opts: UseVsTreeOptions<T, TInput>): VsTreeHandle<T, TInput> {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const treeRef = useRef<AsyncDataTree<TInput, T, void> | null>(null);
  const [readyToken, setReadyToken] = useState(0);

  // Latest props, read at use time so the creation effect stays mount-only.
  const latest = useRef(opts);
  latest.current = opts;

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const { dataSource, delegate, renderers, options, onReady } = latest.current;
    const tree = new AsyncDataTree<TInput, T, void>("LajiExplorer", container, delegate, renderers, dataSource, options);
    treeRef.current = tree;
    onReady?.(tree);

    // VS Code's list only needs an explicit height when it is not stretched by CSS.
    const observer = new ResizeObserver(() => tree.layout(container.clientHeight, container.clientWidth));
    observer.observe(container);
    tree.layout(container.clientHeight, container.clientWidth);

    setReadyToken((n) => n + 1);
    return () => {
      observer.disconnect();
      tree.dispose();
      treeRef.current = null;
    };
  }, []);

  useEffect(() => {
    const tree = treeRef.current;
    if (tree === null || opts.input === null) return;
    void tree.setInput(opts.input);
  }, [opts.input, readyToken]);

  const rerender = useCallback(() => treeRef.current?.rerender(), []);

  return { containerRef, tree: treeRef.current, rerender };
}
