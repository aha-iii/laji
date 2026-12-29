import { readFile, writeFile } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";

/**
 * 计划即终点：Plan Run 交付计划后就 Completed，执行由客户端另起一个 Run。
 *
 * 这段 user prompt 与 runtime `crates/laji-runtime/src/plan.rs::continuation_prompt` 同构；
 * 唯一差别是不再预置 `plan-0..` todo（那部分随「同 Run 续跑」一起删掉了），改由模型自己建。
 */
export function planBuildPrompt(planMarkdown: string, edited: boolean): string {
  const source = edited
    ? "The user edited and approved the following plan."
    : "The user approved the following plan.";
  return `${source} Execute it now step by step, verifying as you go; report deviations from the plan explicitly.\nFirst call \`builtin:update_todos\` with the full list of steps (ids \`plan-0\`, \`plan-1\`, …), mark exactly one \`in_progress\`, then update statuses until every step is completed or cancelled.\n\n${planMarkdown.trim()}`;
}

/**
 * 读计划 md 的正文（front-matter 之后的部分）。Build 与计划卡都应以落盘文件为准。
 * 文件缺失 / 路径非法返回空串，调用方回退到会话内存里的正文。
 */
export async function readPlanMarkdown(workspaceRoot: string, planPath: string): Promise<string> {
  if (planPath === "" || isAbsolute(planPath)) return "";
  const rel = relative(workspaceRoot, join(workspaceRoot, planPath));
  if (rel.startsWith("..") || isAbsolute(rel)) return "";
  try {
    const text = await readFile(join(workspaceRoot, planPath), "utf8");
    return planFileBody(text);
  } catch {
    return "";
  }
}

/** 去掉 front-matter，只留正文（无 front-matter 则原文返回）。 */
export function planFileBody(text: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return (m ? text.slice(m[0].length) : text).trim();
}

/**
 * 把编辑后的计划正文写回 md 文件（保留 front-matter，front-matter 不存在则补一段带 status 的）。
 * 写失败只影响留档，不影响 Build。
 */
export async function writePlanMarkdown(
  workspaceRoot: string,
  planPath: string,
  status: "approved" | "rejected",
  body: string,
): Promise<boolean> {
  if (planPath === "" || isAbsolute(planPath)) return false;
  const rel = relative(workspaceRoot, join(workspaceRoot, planPath));
  if (rel.startsWith("..") || isAbsolute(rel)) return false;
  const abs = join(workspaceRoot, planPath);
  let text: string;
  try {
    text = await readFile(abs, "utf8");
  } catch {
    text = `---\nstatus: ${status}\n---\n\n`;
  }
  const m = /^(---\r?\n[\s\S]*?\r?\n---)\r?\n?([\s\S]*)$/.exec(text);
  const front = m?.[1] ? m[1].replace(/^status:.*$/m, `status: ${status}`) + "\n\n" : `---\nstatus: ${status}\n---\n\n`;
  await writeFile(abs, `${front}${body.trim()}\n`, "utf8");
  return true;
}

/**
 * 把计划文件的 front-matter `status:` 改成终态（`approved` / `rejected`)。
 *
 * 计划留档原本由 runtime 在收到决议时改写；现在 Run 在交付时就收尾、没有决议可等，
 * 改由客户端在 Build / 拒绝那一刻落这一行。写失败不影响主流程（只是留档不准）。
 */
export async function markPlanFileStatus(
  workspaceRoot: string,
  planPath: string,
  status: "approved" | "rejected",
): Promise<boolean> {
  if (planPath === "" || isAbsolute(planPath)) return false;
  const rel = relative(workspaceRoot, join(workspaceRoot, planPath));
  if (rel.startsWith("..") || isAbsolute(rel)) return false;
  const abs = join(workspaceRoot, planPath);
  const text = await readFile(abs, "utf8");
  const next = /^status:.*$/m.test(text)
    ? text.replace(/^status:.*$/m, `status: ${status}`)
    : text;
  if (next === text) return false;
  await writeFile(abs, next, "utf8");
  return true;
}
