// 渠道编排：与企微/引擎的实现细节都解耦，方便离线测（test/smoke-adapter.mjs）。
//
//   handleFrame(frame) <- 企微来信帧
//   agent  <- { createRun, streamRun, approveTool, cancelRun }
//   conn   <- { replyMarkdown(headers, content) }
//
// 三条必须处理的分支：
//   1. 审批：Run 停在待审批时把问题回给用户，用户下一条消息（1 / 0）转成
//      ApproveTool，再用 after_event_seq 续上事件流，避免重复已发过的文本。
//   2. 多轮：同一会话的下一条消息带 parent_run_id，把上一轮作为上下文前缀。
//   3. 超长：回复按字数上限截断并标注总长（企微单条消息有上限）。

const TERMINAL = new Set(["RUN_STATUS_COMPLETED", "RUN_STATUS_FAILED", "RUN_STATUS_CANCELLED"]);
// 长任务的唯一可见性：Run 跑几分钟时企微端什么都看不到，日志必须能看出还在动。
const PROGRESS_LOG_MS = 15_000;
const ACK_TEXT = "已收到，正在处理…（这一轮可能要跑一两分钟，完了会直接发结果）";
const APPROVE_WORDS = new Set(["1", "同意", "批准", "y", "yes", "ok", "是"]);
const DENY_WORDS = new Set(["0", "2", "拒绝", "不同意", "n", "no", "否", "不"]);

/** 折叠成 markdown；超长保留头部（结论通常在前）。 */
export function composeReply(text, max) {
  const body = text.trim();
  if (!body) return "（本轮没有产生回复正文，可能被工具轮次占满；可以再问一次，或看桌面端会话记录。）";
  if (body.length <= max) return body;
  return `${body.slice(0, max)}\n\n…（已截断，全文 ${body.length} 字）`;
}

export function describeApproval(p) {
  const lines = ["**需要你确认才能继续**", "", `工具：\`${p.toolName}\``];
  if (p.reason) lines.push(`原因：${p.reason}`);
  if (p.risk) lines.push(`风险：${p.risk}`);
  if (p.preview) lines.push("", "```", p.preview.slice(0, 1200), "```");
  lines.push("", "回复 **1** 同意，**0** 拒绝。");
  return lines.join("\n");
}

export function createAdapter({ cfg, agent, conn, log }) {
  const sessions = new Map();

  function sessionOf(key) {
    let s = sessions.get(key);
    if (!s) {
      s = { runId: null, lastSeq: 0, pending: null, created: [] };
      sessions.set(key, s);
    }
    return s;
  }

  async function startRun(s, prompt) {
    const req = {
      workspace_root: cfg.workspace,
      user_prompt: prompt,
      mode: "RUN_MODE_AGENT",
      tool_surface: cfg.toolSurface,
      approval_mode: cfg.approvalMode,
    };
    if (s.runId) req.parent_run_id = s.runId;
    s.created.push(req);
    const res = await agent.createRun(req);
    s.runId = res.run_id;
    s.lastSeq = 0;
    s.pending = null;
    log.info(`创建 Run ${res.run_id}（${req.parent_run_id ? "续接上下文" : "新会话"}）`);
    return res.run_id;
  }

  /** 消费事件流直到终态 / 审批 / 出错。 */
  async function pump(s) {
    let text = "";
    let approval = null;
    let status = null;
    let error = null;
    const stream = agent.streamRun(s.runId, s.lastSeq);
    let events = 0;
    let tools = 0;
    let lastLogAt = Date.now();
    try {
      for await (const ev of stream) {
        events += 1;
        if (ev.tool_started) tools += 1;
        if (Date.now() - lastLogAt >= PROGRESS_LOG_MS) {
          lastLogAt = Date.now();
          log.info(`Run 进行中：事件 ${events}，工具 ${tools}，正文 ${text.length} 字`);
        }
        const seq = Number(ev.event_seq ?? 0);
        if (seq > s.lastSeq) s.lastSeq = seq;
        if (ev.assistant_delta && (ev.assistant_delta.kind ?? "DELTA_KIND_TEXT") === "DELTA_KIND_TEXT") {
          text += ev.assistant_delta.text_delta ?? "";
        }
        if (ev.approval_requested) {
          approval = {
            callId: ev.approval_requested.call_id,
            toolName: ev.approval_requested.tool_name,
            reason: ev.approval_requested.reason,
            preview: ev.approval_requested.preview,
            risk: ev.approval_requested.risk,
          };
          break;
        }
        if (ev.status_changed) {
          status = ev.status_changed.status;
          if (TERMINAL.has(status)) break;
        }
        if (ev.error) {
          error = `${ev.error.code ?? "ERROR"}: ${ev.error.message ?? ""}`;
          break;
        }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      try {
        stream.cancel();
      } catch {
        /* 已结束 */
      }
    }
    if (approval) s.pending = approval;
    return { text, approval, status, error };
  }

  async function reply(headers, text) {
    try {
      await conn.replyMarkdown(headers, composeReply(text, cfg.maxReplyChars));
    } catch (e) {
      log.error(`回复失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function handleText(frame, text) {
    const body = frame.body ?? {};
    const headers = frame.headers ?? {};
    const key = `${body.chattype ?? "single"}:${body.chatid || body.from?.userid || "unknown"}`;
    const s = sessionOf(key);

    if (text === "/new" || text === "新会话") {
      s.runId = null;
      s.pending = null;
      await reply(headers, "已开启新会话。");
      return;
    }
    if (text === "/cancel" || text === "取消") {
      if (s.runId) {
        try {
          await agent.cancelRun(s.runId);
        } catch (e) {
          log.warn(`取消失败: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      s.pending = null;
      s.runId = null;
      await reply(headers, "已取消。");
      return;
    }

    if (s.pending) {
      const pending = s.pending;
      const lower = text.toLowerCase();
      if (!APPROVE_WORDS.has(lower) && !DENY_WORDS.has(lower)) {
        await reply(headers, `还有一项待确认：\`${pending.toolName}\`。请先回复 1（同意）或 0（拒绝）。`);
        return;
      }
      const approved = APPROVE_WORDS.has(lower);
      s.pending = null;
      try {
        await agent.approveTool({ run_id: s.runId, call_id: pending.callId, approved });
      } catch (e) {
        await reply(headers, `审批提交失败：${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      const resumed = await pump(s);
      if (resumed.approval) await reply(headers, describeApproval(resumed.approval));
      else await reply(headers, resumed.text || (approved ? "已同意，本轮已结束。" : "已拒绝，本轮已结束。"));
      return;
    }

    try {
      await startRun(s, text);
      // 回执：Run 可能要跑一两分钟，端上先给个确定信号，别让人干等。
      if (cfg.ackFirst) await reply(headers, ACK_TEXT);
    } catch (e) {
      await reply(headers, `启动 Run 失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }

    const result = await pump(s);
    if (result.approval) {
      await reply(headers, describeApproval(result.approval));
      return;
    }
    if (result.error) {
      await reply(headers, `${result.text}\n\n**执行出错**：${result.error}`.trim());
      return;
    }
    await reply(headers, result.text);
  }

  async function handleFrame(frame) {
    const body = frame.body ?? {};
    if (frame.cmd === "aibot_event_callback") {
      log.info(`事件 ${body.event?.eventtype ?? "?"}（未处理）`);
      return;
    }
    if (body.msgtype !== "text") {
      await reply(frame.headers ?? {}, `目前只处理文本消息，收到的是 \`${body.msgtype}\`。`);
      return;
    }
    const text = (body.text?.content ?? "").trim();
    if (!text) return;
    log.info(`收到 ${body.from?.userid ?? "?"} 的消息：${text.slice(0, 60)}`);
    await handleText(frame, text);
  }

  return { handleFrame, sessions };
}
