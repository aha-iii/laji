// 冒烟测试：不经过企微，直接验证「外部进程 → 引擎 CreateRun/StreamRun」这段。
//
//   node test/smoke-agent.mjs
//
// 引擎必须在线（桌面端或 `laji daemon start`）。跑完打印事件类型序列与回复正文。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openAgent } from "../src/agent.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const WORKSPACE = path.join(REPO, ".laji", "scratch", `${new Date().toISOString().slice(0, 10)}-wecom-smoke`);

fs.mkdirSync(WORKSPACE, { recursive: true });
fs.writeFileSync(path.join(WORKSPACE, "README.md"), "# smoke\n\n这个目录只用于渠道适配器冒烟测试。\n");

const agent = openAgent();
console.log(`端点 ${agent.endpoint.kind} ${agent.endpoint.kind === "tcp" ? agent.endpoint.addr : agent.endpoint.path}`);
console.log(`工作区 ${WORKSPACE}`);

const created = await agent.createRun({
  workspace_root: WORKSPACE,
  user_prompt: "只回复两个字：收到。不要调用任何工具。",
  mode: "RUN_MODE_AGENT",
  tool_surface: "TOOL_SURFACE_CHAT",
  approval_mode: "APPROVAL_MODE_AUTO",
});
console.log(`run_id ${created.run_id} status ${created.status}`);

let text = "";
const kinds = [];
const stream = agent.streamRun(created.run_id, 0);
for await (const ev of stream) {
  const kind = Object.keys(ev).find((k) => k !== "event_seq" && k !== "created_at_ms" && k !== "run_id");
  if (kind) kinds.push(kind);
  if (ev.assistant_delta?.kind === "DELTA_KIND_TEXT" || ev.assistant_delta?.kind === "DELTA_KIND_UNSPECIFIED") {
    text += ev.assistant_delta.text_delta ?? "";
  }
  if (ev.status_changed) {
    const s = ev.status_changed.status;
    if (s === "RUN_STATUS_COMPLETED" || s === "RUN_STATUS_FAILED" || s === "RUN_STATUS_CANCELLED") {
      console.log(`终态 ${s}`);
      break;
    }
  }
  if (ev.error) console.log(`错误事件 ${JSON.stringify(ev.error)}`);
  if (ev.tool_started) console.log(`工具 ${ev.tool_started.tool_name}`);
}
stream.cancel();

console.log(`事件序列 ${[...new Set(kinds)].join(" → ")}`);
console.log(`回复正文 ${JSON.stringify(text.trim().slice(0, 200))}`);
agent.close();
