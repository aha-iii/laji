// 计划面板的编辑器：Vditor 的 IR（即时渲染）模式 —— 与 Typora 同一套手感，
// 整篇文档是一个连续编辑区，光标所在行显语法、其余行照常渲染，任意位置都能插入。
import "vditor/dist/index.css";

import { useEffect, useRef } from "react";
import Vditor from "vditor";

import { useLocale } from "../i18n";

interface Props {
  value: string;
  onChange(markdown: string): void;
}

const TOOLBAR = [
  "headings",
  "bold",
  "italic",
  "strike",
  "|",
  "list",
  "ordered-list",
  "check",
  "|",
  "quote",
  "code",
  "table",
  "link",
  "|",
  "undo",
  "redo",
];

function themeOf(): "classic" | "dark" {
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "dark" || attr === "classic") return attr;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "classic";
}

const ICON_SCRIPT_ID = "vditorIconScript";
let iconSprite: Promise<void> | null = null;

/**
 * Vditor 用 XHR 取图标精灵后以 `script.text` 内联注入，会被生产的 `script-src 'self'` 拦掉，
 * 结果工具栏只剩分隔线。这里用普通 `<script src>` 先把同一份精灵装好；Vditor 看到
 * `#vditorIconScript` 就跳过自己的内联注入。
 */
function ensureIconSprite(): Promise<void> {
  iconSprite ??= new Promise<void>((resolve) => {
    if (document.getElementById(ICON_SCRIPT_ID)) {
      resolve();
      return;
    }
    const script = document.createElement("script");
    script.id = ICON_SCRIPT_ID;
    script.src = new URL("vditor/dist/js/icons/ant.js", document.baseURI).href;
    script.onload = () => resolve();
    script.onerror = () => {
      console.warn("[plan-editor] icon sprite failed to load");
      resolve();
    };
    document.head.appendChild(script);
  });
  return iconSprite;
}

export function PlanMarkdownEditor({ value, onChange }: Props) {
  const locale = useLocale();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<Vditor | null>(null);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;

  // 外部改稿（例如面板下方 todos 清单里的编辑）要回灌进编辑器；
  // 焦点在编辑器内时不动，否则会把正在输的字符光标顶走。
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const element = editor.element as HTMLElement | undefined;
    if (element?.contains(document.activeElement)) return;
    if (editor.getValue() !== value) editor.setValue(value);
  }, [value]);

  // 编辑器实例只建一次：Vditor 的初始化是命令式的，重建会丢光标和撤销栈。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // 每个实例占一个自己新建的容器：StrictMode 开发态会先 cleanup 再跑一遍 effect，
    // 被丢掉的实例即使随后才初始化完，也只写它自己那个已卸载的容器。
    const mount = document.createElement("div");
    mount.className = "nd-plan-editor-mount";
    host.appendChild(mount);

    let editor: Vditor | null = null;
    let disposed = false;
    void ensureIconSprite().then(() => {
      // 精灵加载是异步的，期间面板可能已经退出编辑态。
      if (disposed) return;
      editor = new Vditor(mount, {
        mode: "ir",
        value,
        cdn: new URL("vditor", document.baseURI).href,
        lang: locale === "en" ? "en_US" : "zh_CN",
        theme: themeOf(),
        icon: "ant",
        // 高度交给内容：滚动由面板的 .nd-plan-doc-body 统一接管。
        height: "auto",
        cache: { enable: false },
        counter: { enable: false },
        outline: { enable: false, position: "left" },
        toolbar: TOOLBAR,
        input: () => {
          if (editor && !disposed) changeRef.current(editor.getValue());
        },
        after: () => {
          if (!disposed) editor?.focus();
        },
      });
      editorRef.current = editor;
    });
    return () => {
      disposed = true;
      // 不调 editor.destroy()：Vditor 3.11 的 destroy 直接读 this.vditor.element，初始化
      // 未完成时抛「Cannot read properties of undefined (reading 'element')」；已初始化时
      // 实测会让渲染进程卡死（探针可复现）。编辑器占着自己新建的容器，摘掉容器即可。
      editor = null;
      editorRef.current = null;
      mount.remove();
    };
    // value 只在挂载时喂一次，之后由编辑器自己持有内容（外部改稿走上面的 setValue 同步）。
  }, [locale]);

  return <div className="nd-plan-editor" ref={hostRef} />;
}
