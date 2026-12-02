/**
 * Per-session composer text drafts — module store, same pattern as
 * composer-queue.ts. The Composer unmounts when the user switches session
 * tabs (sidebar session loads); this map keeps each session's in-progress
 * text so switching back restores it instead of losing the draft.
 */

/** Upper bound per draft (well past any realistic prompt; guards memory). */
const MAX_DRAFT_CHARS = 100_000;

const drafts = new Map<string, string>();

/** Fallback key for a not-yet-created session (new-tab draft). */
const NEW_SESSION_KEY = "__new-session__";

function composerDraftKey(sessionId: string | null): string {
  return sessionId && sessionId !== "" ? sessionId : NEW_SESSION_KEY;
}

/**
 * 空草稿（还没有 session）的暂存作用域：文本与附件的桶名。
 *
 * 空草稿没有 session id，但它一定属于某个工作区。宿主把工作区根交进来当作用域，
 * 一个 composer 服务的多个工作区就不会串台 —— 否则在 B 工作区贴的图会连同文本一起
 * 出现在 A 工作区的空草稿里，而附件存的是**工作区相对路径**（主进程按当前工作区解析），
 * 换了工作区必然读不到文件。
 *
 * 只做分隔符与盘符大小写的规范化（Windows 大小写不敏感），不解析符号链接；
 * 宿主传各自工作区存储里的那个根即可，它也是主进程解析文件用的同一个字符串。
 */
export function workspaceDraftScope(workspaceRoot: string): string {
  const trimmed = workspaceRoot.trim();
  if (trimmed === "") return NEW_SESSION_KEY;
  const slashed = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const canonical = /^[a-zA-Z]:/.test(slashed) ? slashed[0]!.toLowerCase() + slashed.slice(1) : slashed;
  return `workspace:${canonical}`;
}

/** Draft text previously typed for this session ("" when none). */
export function readComposerDraft(sessionId: string | null): string {
  return drafts.get(composerDraftKey(sessionId)) ?? "";
}

/** Store/replace the draft for this session; empty text clears the entry. */
export function writeComposerDraft(sessionId: string | null, text: string): void {
  const key = composerDraftKey(sessionId);
  if (text === "") {
    drafts.delete(key);
    return;
  }
  if (text.length <= MAX_DRAFT_CHARS) drafts.set(key, text);
}

/**
 * Per-session composer attachment paths — same module-store pattern as the
 * text drafts. The Composer unmounts on session/menu switches; without this
 * the staged attachment chips (images, file paths) are lost while the text
 * survives, which reads as "attachments disappeared"。
 */
const attachments = new Map<string, string[]>();

/** Attachment paths previously staged for this session ([] when none). */
export function readComposerAttachments(sessionId: string | null): string[] {
  return attachments.get(composerDraftKey(sessionId)) ?? [];
}

/** Store/replace staged attachments for this session; empty list clears the entry. */
export function writeComposerAttachments(sessionId: string | null, paths: readonly string[]): void {
  const key = composerDraftKey(sessionId);
  if (paths.length === 0) {
    attachments.delete(key);
    return;
  }
  attachments.set(key, [...paths]);
}

/**
 * 「点击文件去附加」是一次性事件：所有者只把这个选中位放进一个全局的 `pickedFile`，
 * 谁先看到谁消费。去重必须是**模块级**的——放在组件 ref 里的话，切换会话 / 新开任务
 * 引起的重新挂载会让新实例把它再消费一次，于是同一个文件长出在每个会话的附件栏里。
 */
let appliedPickId = 0;

/** 领取这次选中：true = 本 Composer 是第一个消费者（应当附加），false = 已被别的 Composer 领走。 */
export function claimPickedFile(id: number): boolean {
  if (id <= appliedPickId) return false;
  appliedPickId = id;
  return true;
}

/**
 * 外部预填（桌宠右键「AI 对话」递进来的问题）同样是单次事件：切换会话会重新挂载
 * Composer，实例级的 ref 记不住，输入框就会在多个会话里重复出现同一段话。
 */
let appliedPrefillId = 0;

/** 领取这次预填：true = 第一个消费者（应当填入输入框），false = 已被领走。 */
export function claimPrefillPrompt(id: number): boolean {
  if (id <= appliedPrefillId) return false;
  appliedPrefillId = id;
  return true;
}
