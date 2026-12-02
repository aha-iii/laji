// `@deepseek-ai/dsh-client-ui-primitives` 的兼容层。
//
// DSH 的客户端插件在 `factory(require)` 里 require 这个包拿基础控件，而渲染层的
// `requireStub` 过去只认 react 三件套，其余直接抛 —— 于是插件一个都没跑起来。
// 实测两个市场样本用到的面很窄（whale-girl 只取 Button / Input / Switch），所以这里
// 按 DSH 的调用契约实现，而不是把它的组件库搬过来。
//
// 契约来自真实调用点，逐个对齐：
//   Button  { variant: "primary" | "outline", size: "sm", disabled, onClick }
//   Input   { value, onChange(event), type, inputMode, onKeyDown, onBlur, disabled }
//   Switch  { checked, onChange(checked: boolean), label, disabled }
// 注意 Switch 的回调收的是**布尔**而不是事件 —— 想在它上面挂通用表单处理器会错。
//
// 认不出的组件名不进 `undefined`：`<Dialog />` 拿到 undefined 会让 React 抛错、
// 整个插件白屏。所以兜底成一个「把它画成一个带名字的 inline 容器」的组件，
// 未知控件不至于把插件带走（`data-dsh-missing` 留着方便排查）。
import * as React from "react";

const surface = "var(--laji-input-background, rgba(127, 127, 127, 0.14))";
const border = "color-mix(in srgb, currentColor 18%, transparent)";

type AnyProps = Record<string, unknown> & { children?: React.ReactNode };

function Button(props: AnyProps): React.ReactElement {
  const { variant, size, disabled, children, style, ...rest } = props;
  const primary = variant === "primary";
  return React.createElement(
    "button",
    {
      type: "button",
      ...rest,
      disabled: disabled === true,
      style: {
        appearance: "none",
        cursor: disabled === true ? "default" : "pointer",
        opacity: disabled === true ? 0.5 : 1,
        padding: size === "sm" ? "3px 10px" : "6px 14px",
        borderRadius: 7,
        fontSize: size === "sm" ? 12 : 13,
        font: "inherit",
        lineHeight: 1.4,
        color: primary ? "#fff" : "inherit",
        background: primary ? "var(--laji-accent, #4d6bfe)" : surface,
        border: primary ? "1px solid transparent" : `1px solid ${border}`,
        ...(style as object),
      },
    },
    children,
  );
}

function Input(props: AnyProps): React.ReactElement {
  const { value, onChange, style, children: _children, ...rest } = props;
  return React.createElement("input", {
    ...rest,
    value: typeof value === "string" || typeof value === "number" ? value : "",
    onChange: typeof onChange === "function" ? onChange : undefined,
    style: {
      boxSizing: "border-box",
      width: "100%",
      padding: "5px 9px",
      borderRadius: 7,
      font: "inherit",
      fontSize: 13,
      color: "inherit",
      background: surface,
      border: `1px solid ${border}`,
      outline: "none",
      ...(style as object),
    },
  });
}

function Switch(props: AnyProps): React.ReactElement {
  const { checked, onChange, label, disabled, style, children, ...rest } = props;
  const on = checked === true;
  const toggle = () => {
    if (disabled === true) return;
    if (typeof onChange === "function") (onChange as (next: boolean) => void)(!on);
  };
  return React.createElement(
    "button",
    {
      type: "button",
      role: "switch",
      "aria-checked": on,
      ...rest,
      disabled: disabled === true,
      onClick: toggle,
      style: {
        display: "inline-flex",
        alignItems: "center",
        gap: 8,
        padding: 0,
        border: "none",
        background: "transparent",
        color: "inherit",
        font: "inherit",
        fontSize: 13,
        cursor: disabled === true ? "default" : "pointer",
        opacity: disabled === true ? 0.5 : 1,
        ...(style as object),
      },
    },
    React.createElement(
      "span",
      {
        style: {
          position: "relative",
          flex: "none",
          width: 32,
          height: 18,
          borderRadius: 9,
          background: on ? "var(--laji-accent, #4d6bfe)" : "rgba(127, 127, 127, 0.45)",
          transition: "background 120ms",
        },
      },
      React.createElement("span", {
        style: {
          position: "absolute",
          top: 2,
          left: on ? 16 : 2,
          width: 14,
          height: 14,
          borderRadius: "50%",
          background: "#fff",
          transition: "left 120ms",
        },
      }),
    ),
    typeof label === "string" && label !== "" ? React.createElement("span", null, label) : children,
  );
}

function Checkbox(props: AnyProps): React.ReactElement {
  const { checked, onChange, label, disabled, children } = props;
  return React.createElement(
    "label",
    { style: { display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13, opacity: disabled === true ? 0.5 : 1 } },
    React.createElement("input", {
      type: "checkbox",
      checked: checked === true,
      disabled: disabled === true,
      onChange: typeof onChange === "function" ? onChange : undefined,
    }),
    typeof label === "string" && label !== "" ? label : children,
  );
}

function Textarea(props: AnyProps): React.ReactElement {
  const { value, onChange, style, ...rest } = props;
  return React.createElement("textarea", {
    ...rest,
    value: typeof value === "string" ? value : "",
    onChange: typeof onChange === "function" ? onChange : undefined,
    style: {
      boxSizing: "border-box",
      width: "100%",
      minHeight: 64,
      padding: "6px 9px",
      borderRadius: 7,
      font: "inherit",
      fontSize: 13,
      color: "inherit",
      background: surface,
      border: `1px solid ${border}`,
      resize: "vertical",
      ...(style as object),
    },
  });
}

/** 表单里的一行：左边标签，右边控件 —— DSH 的设置面板都是这个骨架。 */
function Row(props: AnyProps): React.ReactElement {
  const { label, hint, children, style } = props;
  return React.createElement(
    "div",
    { style: { display: "flex", alignItems: "center", gap: 12, padding: "6px 0", ...(style as object) } },
    React.createElement(
      "div",
      { style: { flex: "1 1 auto", minWidth: 0 } },
      React.createElement("div", { style: { fontSize: 13 } }, (label as React.ReactNode) ?? null),
      typeof hint === "string" && hint !== ""
        ? React.createElement("div", { style: { fontSize: 11, opacity: 0.65 } }, hint)
        : null,
    ),
    React.createElement("div", { style: { flex: "none", display: "flex", alignItems: "center", gap: 8 } }, children as React.ReactNode),
  );
}

function Card(props: AnyProps): React.ReactElement {
  const { title, children, style } = props;
  return React.createElement(
    "section",
    {
      style: {
        padding: 12,
        borderRadius: 10,
        background: "var(--laji-panel-background, rgba(127, 127, 127, 0.08))",
        border: `1px solid ${border}`,
        ...(style as object),
      },
    },
    typeof title === "string" && title !== ""
      ? React.createElement("div", { style: { fontSize: 13, fontWeight: 600, marginBottom: 8 } }, title)
      : null,
    children as React.ReactNode,
  );
}

/** 认不出的控件：画出来、留个标记，但不带走整个插件。 */
function unknownComponent(name: string): (props: AnyProps) => React.ReactElement {
  const Fallback = (props: AnyProps): React.ReactElement =>
    React.createElement(
      "span",
      { "data-dsh-missing": name, style: { display: "inline-block", opacity: 0.7 } },
      props.children as React.ReactNode,
    );
  Fallback.displayName = `DshMissing(${name})`;
  return Fallback;
}

const base: Record<string, unknown> = {
  Button,
  Input,
  Switch,
  Checkbox,
  Textarea,
  Row,
  Card,
  /** 分隔线、标签、占位：形状固定，直接用原生元素顶上。 */
  Divider: () => React.createElement("div", { style: { height: 1, background: border, margin: "8px 0" } }),
  Label: (props: AnyProps) => React.createElement("label", { style: { fontSize: 13 } }, props.children as React.ReactNode),
  Spinner: () =>
    React.createElement("span", { "data-dsh-spinner": "", style: { display: "inline-block", width: 12, height: 12, opacity: 0.6 } }, "…"),
  Tooltip: (props: AnyProps) =>
    React.createElement(
      "span",
      { title: typeof props.content === "string" ? props.content : undefined, style: { display: "inline-flex" } },
      props.children as React.ReactNode,
    ),
  cx: (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(" "),
};

export const dshUiPrimitives: unknown = new Proxy(base, {
  get(target, prop) {
    if (typeof prop !== "string") return Reflect.get(target, prop);
    if (prop in target) return target[prop];
    // React 会来问 `$$typeof` / `displayName` 之类；这些必须返回 undefined。
    if (prop === "$$typeof" || prop === "__esModule" || prop === "then" || prop === "default") return undefined;
    const fallback = unknownComponent(prop);
    target[prop] = fallback;
    return fallback;
  },
  has() {
    return true;
  },
});
