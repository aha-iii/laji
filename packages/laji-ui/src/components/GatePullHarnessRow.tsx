import { Fragment, useState } from "react";

import type { ToolItem } from "@laji/client-core/shared/model";

import { buildGatePullView } from "../gate-pull-display";
import type { HarnessStreamModel } from "../harness-stream-kind";
import { useI18n } from "../i18n";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { Icon } from "./Icon";

interface Props {
  tool: ToolItem;
  live: boolean;
  failed: boolean;
  onOpenFile?: (path: string) => void;
}

/**
 * 上下文「取回」工具行（`builtin:read_cleared_result`）。
 *
 * 清闸会移除历史 `tool_result` 的正文、但保留那条 `tool_use` 调用记录，模型因此仍
 * 知道 `call_id`；本工具就是拿 `call_id` 把原文要回来。行形状对齐 `wait_subagent`
 * 行（本仓「工具行 + 折叠体」范例）：折叠箭头塞进已有的 `.stream-row-lead` 占位列
 * （**不新开列**，否则 icon 被右推 17px），展开体走 `.activity-stream-wait-body`。
 *
 * 行上能展示的东西（`call_id`、取回字符数）全部只在工具的入参与返回体里，通用兜底
 * 行拿不到，故渲染侧自解析（见 `gate-pull-display.ts`）。
 */
export function GatePullHarnessRow({ tool, live, failed, onOpenFile }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const view = buildGatePullView(tool, t);
  const hasBody = view.groups.length > 0;

  const model: HarnessStreamModel = {
    cat: "tool",
    // tag 位是「类型徽标」，全仓惯例硬编码英文术语（见 `tagLabelFor()`：Think/Tool/Shell/…），
    // 不走 i18n —— 中文界面下与其他行保持一致。
    tagLabel: "Recall",
    icon: "enter",
    verb: view.verb,
    name: view.name,
    meta: view.meta,
    live,
    executing: live,
  };

  const row = (
    <>
      {hasBody ? null : <span className="stream-row-lead mode-harness-lead" aria-hidden />}
      <HarnessStreamRow model={model} failed={failed} shimmerName={false} />
      {hasBody ? <Icon name="chevron" size={12} className="chev stream-row-lead" /> : null}
    </>
  );

  if (!hasBody) {
    return (
      <div className="activity-stream-control-single">
        <div className="activity-stream-action-line activity-stream-action-line--harness">{row}</div>
      </div>
    );
  }

  return (
    <details
      className={`activity-stream-reasoning activity-stream-wait${live ? " live" : ""}${failed ? " failed" : ""}`}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>{row}</summary>
      <div className={`activity-stream-wait-body${failed ? " is-fail" : ""}`}>
        {view.groups.map((group, gi) => (
          <Fragment key={`${group.title}-${gi}`}>
            <p className="gp-grp">{group.title}</p>
            {group.items.map((item, i) => (
              <p className="gp-item" key={`${group.title}-${i}`}>
                <span className="wait-v">{item.value}</span>
              </p>
            ))}
          </Fragment>
        ))}
      </div>
    </details>
  );
}
