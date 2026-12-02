import type { ReactNode } from "react";

import { liveShimmerClass } from "../live-shimmer";
import type { HarnessStreamModel } from "../harness-stream-kind";
import { HARNESS_STREAM_ICON } from "../harness-stream-kind";
import { openFilePathMenu } from "./FilePathMenuBus";
import { HarnessStreamLinkButton } from "../harness-stream-link";
import { HarnessStreamMetaReason } from "./HarnessStreamMetaReason";
import { Icon } from "./Icon";

interface Props {
  model: HarnessStreamModel;
  failed?: boolean;
  onOpenPath?: (path: string) => void;
  /** Right-click anywhere on the row opens the file-path menu for `model.path`.
   *  Defaults to the shared bus so every step row (Write / Explore / read …) gets
   *  the same four-item menu without threading handlers through each renderer. */
  onPathContextMenu?: (path: string, x: number, y: number) => void;
  /** Plan / detail: open linked doc when clicking the name token. */
  onNameClick?: () => void;
  /** Live shimmer on name/path only (B scheme). */
  shimmerName?: boolean;
  /** Live shimmer on meta (todo step: current write/shell). */
  metaShimmer?: boolean;
  /** Replaces plain `model.name` (e.g. Mode switch target word coloring). */
  nameOverride?: ReactNode;
  /** Extra body class (e.g. `harness-stream-body--pause-tail` flex tail). */
  bodyClassName?: string;
  /** Rendered last inside the body — after meta (compact −n% pill / pause Continue link). */
  trailing?: ReactNode;
  className?: string;
}

/** Compact harness log row: icon + kind tag · verb name meta. */
export function HarnessStreamRow({
  model,
  failed,
  onOpenPath,
  onPathContextMenu = openFilePathMenu,
  onNameClick,
  shimmerName = true,
  metaShimmer = false,
  nameOverride,
  bodyClassName,
  trailing,
  className,
}: Props) {
  const { cat, tagLabel, verb, name, meta, path, live, linkLead } = model;
  const metaClass = `harness-stream-meta${model.metaTone ? ` harness-stream-meta--${model.metaTone}` : ""}${metaShimmer ? ` ${liveShimmerClass(true)}` : ""}`.trim();
  const executing = model.executing ?? live;
  const icon = model.icon ?? HARNESS_STREAM_ICON[cat];
  /** 组头 preview 自己加 shimmer。name/path 一律不用 clip:text，Electron 上会整段透明（读取 / Skill / MCP 都中过）。 */
  const tagShimmer = "";
  const nameShimmer = "";
  const pathLiveShimmer = cat === "write" && live && path ? liveShimmerClass(true) : "";
  const showSpinner =
    executing &&
    cat !== "think" &&
    cat !== "plan" &&
    cat !== "mode" &&
    cat !== "questions" &&
    cat !== "todos" &&
    cat !== "next";
  /** Write 行执行中：保留 pencil 本体做「正在写」呼吸，不换成通用 spinner。 */
  const writeLive = showSpinner && cat === "write";
  /** 分隔点只在后面真有内容时出现：参数流式阶段的 Write 行只有 tag，没有 verb 也没有文件名。 */
  const hasTail =
    model.summaryPreview !== undefined ||
    Boolean(verb) ||
    Boolean(path) ||
    Boolean(name) ||
    Boolean(onNameClick) ||
    nameOverride !== undefined;

  return (
    <div
      className={`harness-stream-row${live ? " is-live" : " is-done"}${failed ? " failed" : ""}${linkLead === "side_result" ? " harness-stream-row--side-result" : ""}${className ? ` ${className}` : ""}`}
      data-cat={cat}
      onContextMenu={
        path && onPathContextMenu
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              onPathContextMenu(path, e.clientX, e.clientY);
            }
          : undefined
      }
    >
      <div className="harness-stream-icon" aria-hidden>
        {showSpinner && !writeLive ? (
          <span className="spinner" />
        ) : (
          <Icon
            name={icon}
            fluid
            className={`harness-stream-icon-svg${writeLive ? " harness-stream-icon-svg--write-live" : ""}`}
          />
        )}
      </div>
      <div className={`harness-stream-body${bodyClassName ? ` ${bodyClassName}` : ""}`}>
        {tagLabel ? (
          <span className={`harness-stream-tag harness-stream-tag--${cat} ${tagShimmer}`.trim()}>{tagLabel}</span>
        ) : null}
        {tagLabel && hasTail ? <span className="harness-stream-sep">·</span> : null}
        {model.summaryPreview !== undefined ? (
          <span className="harness-stream-tail-slot">
            <span
              className={`harness-stream-preview${live && cat === "explore" ? ` ${liveShimmerClass(true)}` : ""}`.trim()}
            >
              {model.summaryPreview}
            </span>
            {nameOverride !== undefined ? (
              <span className={`harness-stream-name ${nameShimmer}`.trim()}>{nameOverride}</span>
            ) : (
              <span className={`harness-stream-name ${nameShimmer}`.trim()} title={name || undefined}>
                {name}
              </span>
            )}
          </span>
        ) : null}
        {model.summaryPreview === undefined && verb ? (
          <span className="harness-stream-verb">{verb}</span>
        ) : null}
        {model.summaryPreview === undefined && path && onOpenPath ? (
          <HarnessStreamLinkButton
            linkLead={linkLead}
            className={`${pathLiveShimmer || nameShimmer}`.trim()}
            title={linkLead === "side_result" ? name : path}
            onClick={(e) => {
              e.stopPropagation();
              onOpenPath(path);
            }}
            onContextMenu={
              onPathContextMenu
                ? (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onPathContextMenu(path, e.clientX, e.clientY);
                  }
                : undefined
            }
          >
            {name}
          </HarnessStreamLinkButton>
        ) : model.summaryPreview === undefined && onNameClick ? (
          <HarnessStreamLinkButton
            linkLead={linkLead}
            className={`harness-stream-name-btn ${nameShimmer}`.trim()}
            title={name}
            onClick={(e) => {
              e.stopPropagation();
              onNameClick();
            }}
          >
            {name}
          </HarnessStreamLinkButton>
        ) : model.summaryPreview === undefined && nameOverride !== undefined ? (
          <span className={`harness-stream-name ${nameShimmer}`.trim()}>{nameOverride}</span>
        ) : model.summaryPreview === undefined ? (
          <span className={`harness-stream-name ${nameShimmer}`.trim()} title={name || undefined}>
            {name}
          </span>
        ) : null}
        {model.why ? (
          <span className="harness-stream-why" title={model.why}>
            {model.why}
          </span>
        ) : null}
        {meta ? (
          model.metaReasonClickable && model.metaTitle ? (
            <HarnessStreamMetaReason
              label={meta}
              metaClass={metaClass}
              detail={model.metaTitle}
              tone={
                model.metaTone === "denied" || model.metaTone === "cancelled" ? model.metaTone : undefined
              }
            />
          ) : (
            <span className={metaClass} title={model.metaTitle}>
              {meta}
            </span>
          )
        ) : null}
        {model.statAdded != null && model.statAdded > 0 ? (
          <span className="harness-stream-stat-add">+{model.statAdded}</span>
        ) : null}
        {model.statRemoved != null && model.statRemoved > 0 ? (
          <span className="harness-stream-stat-del">−{model.statRemoved}</span>
        ) : null}
        {trailing}
      </div>
    </div>
  );
}
