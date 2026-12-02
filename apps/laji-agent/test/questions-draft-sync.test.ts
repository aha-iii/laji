import { describe, expect, it, vi } from "vitest";

import {
  EMPTY_PAGE_DRAFT,
  forgetQuestionsDraft,
  patchQuestionsDraft,
  questionsDraftKey,
  readQuestionsDraft,
  subscribeQuestionsDraft,
} from "@laji/ui/components/questions-draft";

/**
 * 同一道提问会同时挂在时间线和右下角卡片上，两张卡订阅同一份草稿。
 * 这里按住键、翻页、写答案三类操作，验证另一边看到的是同一份内容。
 */
describe("questions draft sync", () => {
  it("两张卡订阅同一 callId 时互相看到选择、页码与已答页", () => {
    const key = questionsDraftKey("run-dock", "call-1");
    const timeline = vi.fn();
    const dock = vi.fn();
    const offTimeline = subscribeQuestionsDraft(key, timeline);
    const offDock = subscribeQuestionsDraft(key, dock);

    patchQuestionsDraft(key, (prev) => ({
      ...prev,
      selections: [{ ...EMPTY_PAGE_DRAFT, selectedIds: ["b"] }],
    }));
    expect(readQuestionsDraft(key).selections[0]?.selectedIds).toEqual(["b"]);

    // 和 submitPage 的顺序一致：先记答案再翻页。
    patchQuestionsDraft(key, (prev) => ({ ...prev, page: prev.page + 1, answers: ["B"] }));

    expect(readQuestionsDraft(key)).toMatchObject({ page: 1, answers: ["B"] });
    expect(timeline).toHaveBeenCalledTimes(2);
    expect(dock).toHaveBeenCalledTimes(2);
    offTimeline();
    offDock();
  });

  it("不同会话的同名 callId 不串草稿", () => {
    const a = questionsDraftKey("run-a", "call-x");
    const b = questionsDraftKey("run-b", "call-x");
    patchQuestionsDraft(a, (prev) => ({ ...prev, page: 2 }));
    expect(readQuestionsDraft(a).page).toBe(2);
    expect(readQuestionsDraft(b).page).toBe(0);
  });

  it("无变化时不通知，避免两张卡互相触发重渲染", () => {
    const key = questionsDraftKey("run-noop", "call-noop");
    const listener = vi.fn();
    const off = subscribeQuestionsDraft(key, listener);
    patchQuestionsDraft(key, (prev) => prev);
    patchQuestionsDraft(key, () => null);
    expect(listener).not.toHaveBeenCalled();
    off();
  });

  it("裁决后清掉草稿，同一 callId 再挂卡不会带旧选择", () => {
    const key = questionsDraftKey("run-done", "call-done");
    patchQuestionsDraft(key, (prev) => ({ ...prev, page: 3 }));
    forgetQuestionsDraft(key);
    expect(readQuestionsDraft(key).page).toBe(0);
  });
});
