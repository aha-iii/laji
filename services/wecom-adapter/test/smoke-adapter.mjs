// 编排离线测试：假 agent + 假 conn，覆盖普通回复、审批往返、多轮续接、非文本消息。
//
//   node test/smoke-adapter.mjs

import { createAdapter } from "../src/adapter.mjs";

const log = { info() {}, warn() {}, error() {} };

function fakeStream(events) {
  const iter = (async function* gen() {
    for (const e of events) yield e;
  })();
  iter.cancel = () => {};
  return iter;
}

class FakeAgent {
  constructor(scripts = []) {
    this.scripts = scripts;
    this.calls = [];
    this.runSeq = 0;
  }
  async createRun(req) {
    this.calls.push(["createRun", req]);
    this.runSeq += 1;
    return { run_id: `run-${this.runSeq}` };
  }
  async approveTool(req) {
    this.calls.push(["approveTool", req]);
    return { status: "RUN_STATUS_EXECUTING" };
  }
  async cancelRun(id) {
    this.calls.push(["cancelRun", id]);
  }
  streamRun(runId, afterSeq) {
    this.calls.push(["streamRun", runId, afterSeq]);
    return fakeStream(this.scripts.shift() ?? []);
  }
}

class FakeConn {
  constructor() {
    this.replies = [];
  }
  replyMarkdown(headers, content) {
    this.replies.push({ reqId: headers.req_id, content });
  }
}

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function frame(text, userId = "zhangsan", reqId = "req-1") {
  return {
    cmd: "aibot_msg_callback",
    headers: { req_id: reqId },
    body: {
      msgtype: "text",
      chattype: "single",
      chatid: `chat-${userId}`,
      from: { userid: userId },
      text: { content: text },
    },
  };
}

const cfg = {
  workspace: "D:\\ws",
  approvalMode: "APPROVAL_MODE_ASK",
  toolSurface: "TOOL_SURFACE_AUTO",
  maxReplyChars: 60,
};

// ---- 场景 1：一次问答 -------------------------------------------------------
{
  console.log("场景 1：普通问答");
  const agent = new FakeAgent([
    [
      { event_seq: 1, status_changed: { status: "RUN_STATUS_EXECUTING" } },
      { event_seq: 2, assistant_delta: { kind: "DELTA_KIND_TEXT", text_delta: "你好，" } },
      { event_seq: 3, assistant_delta: { kind: "DELTA_KIND_TEXT", text_delta: "我是 laji。" } },
      { event_seq: 4, status_changed: { status: "RUN_STATUS_COMPLETED" } },
    ],
  ]);
  const conn = new FakeConn();
  const adapter = createAdapter({ cfg, agent, conn, log });

  await adapter.handleFrame(frame("你好"));
  const create = agent.calls.find((c) => c[0] === "createRun");
  check("按配置建 Run", create[1].approval_mode === "APPROVAL_MODE_ASK" && create[1].tool_surface === "TOOL_SURFACE_AUTO");
  check("首轮不带 parent_run_id", create[1].parent_run_id === undefined);
  check("回复拼接完整", conn.replies[0]?.content === "你好，我是 laji。", conn.replies[0]?.content);
  check("回包带上来信 req_id", conn.replies[0]?.reqId === "req-1");
}

// ---- 场景 2：审批往返 -------------------------------------------------------
{
  console.log("场景 2：审批往返");
  const agent = new FakeAgent([
    [
      { event_seq: 1, assistant_delta: { kind: "DELTA_KIND_TEXT", text_delta: "准备改文件。" } },
      {
        event_seq: 2,
        approval_requested: {
          call_id: "call-9",
          tool_name: "apply_patch",
          reason: "写文件需要确认",
          preview: "--- a/x\n+++ b/x",
        },
      },
    ],
    [
      { event_seq: 3, assistant_delta: { kind: "DELTA_KIND_TEXT", text_delta: "改好了。" } },
      { event_seq: 4, status_changed: { status: "RUN_STATUS_COMPLETED" } },
    ],
  ]);
  const conn = new FakeConn();
  const adapter = createAdapter({ cfg, agent, conn, log });

  await adapter.handleFrame(frame("改一下 x", "lisi", "req-a"));
  check("第一条回复是审批请求", /需要你确认/.test(conn.replies[0]?.content ?? "") && /apply_patch/.test(conn.replies[0]?.content ?? ""));

  await adapter.handleFrame(frame("1", "lisi", "req-b"));
  const approve = agent.calls.find((c) => c[0] === "approveTool");
  check("审批被转成 ApproveTool(approved=true)", approve?.[1]?.call_id === "call-9" && approve?.[1]?.approved === true);
  const resume = agent.calls.filter((c) => c[0] === "streamRun")[1];
  check("续流从上次 seq 之后开始", resume?.[2] === 2, `after_event_seq=${resume?.[2]}`);
  check("恢复后回复最终正文", conn.replies[1]?.content === "改好了。", conn.replies[1]?.content);
}

// ---- 场景 3：多轮上下文 -----------------------------------------------------
{
  console.log("场景 3：多轮续接");
  const agent = new FakeAgent([
    [{ event_seq: 1, assistant_delta: { kind: "DELTA_KIND_TEXT", text_delta: "第一轮" } }, { event_seq: 2, status_changed: { status: "RUN_STATUS_COMPLETED" } }],
    [{ event_seq: 3, assistant_delta: { kind: "DELTA_KIND_TEXT", text_delta: "第二轮" } }, { event_seq: 4, status_changed: { status: "RUN_STATUS_COMPLETED" } }],
  ]);
  const conn = new FakeConn();
  const adapter = createAdapter({ cfg, agent, conn, log });

  await adapter.handleFrame(frame("第一问", "wangwu", "r1"));
  await adapter.handleFrame(frame("第二问", "wangwu", "r2"));
  const creates = agent.calls.filter((c) => c[0] === "createRun");
  check("第二条消息带上 parent_run_id", creates[1]?.[1]?.parent_run_id === "run-1", String(creates[1]?.[1]?.parent_run_id));
  check("不同会话互不影响", conn.replies.length === 2 && conn.replies[1].content === "第二轮");
}

// ---- 场景 4：非文本 ---------------------------------------------------------
{
  console.log("场景 4：非文本消息");
  const agent = new FakeAgent();
  const conn = new FakeConn();
  const adapter = createAdapter({ cfg, agent, conn, log });

  await adapter.handleFrame({ cmd: "aibot_msg_callback", headers: { req_id: "r-img" }, body: { msgtype: "image", image: {} } });
  check("不入引擎，直接提示只支持文本", agent.calls.length === 0 && /只处理文本/.test(conn.replies[0]?.content ?? ""));
}

// ---- 场景 5：超长截断 -------------------------------------------------------
{
  console.log("场景 5：超长回复截断");
  const long = "字".repeat(200);
  const agent = new FakeAgent([
    [{ event_seq: 1, assistant_delta: { kind: "DELTA_KIND_TEXT", text_delta: long } }, { event_seq: 2, status_changed: { status: "RUN_STATUS_COMPLETED" } }],
  ]);
  const conn = new FakeConn();
  const adapter = createAdapter({ cfg, agent, conn, log });
  await adapter.handleFrame(frame("长一点", "zhaoliu", "r-long"));
  const out = conn.replies[0]?.content ?? "";
  check("截断到上限并标注总长", out.startsWith("字".repeat(60)) && /已截断，全文 200 字/.test(out));
}

console.log(failures === 0 ? "\n全部通过" : `\n${failures} 处失败`);
process.exit(failures === 0 ? 0 : 1);
