/** Dev diagnostic JSONL written by daemon `LoggingModelClient` (not on the event stream). */

/** Mirrors `model-interactions/<session>.jsonl` lines from `LoggingModelClient`. */
export interface ModelInteractionRecord {
  ts_ms: number;
  seq: number;
  session_root: string;
  run_id: string;
  request: ModelInteractionRequest;
  response?: {
    latency_ms: number;
    chunks: unknown[];
  };
}

export interface ModelInteractionRequest {
  model: Record<string, unknown>;
  messages: ModelInteractionMessage[];
  tools: ModelInteractionTool[];
}

export interface ModelInteractionMessage {
  role: string;
  content: string;
  parts?: ModelInteractionContentPart[];
  tool_calls?: Array<{ id: string; name: string; arguments_json?: string }>;
  tool_call_id?: string;
}

export interface ModelInteractionContentPart {
  type: string;
  text?: string;
  mime_type?: string;
  source?: string;
  path?: string;
  data?: string;
}

export interface ModelInteractionTool {
  name: string;
  description?: string;
  parameters_schema?: unknown;
  kind?: string;
}

export interface ModelInteractionsLoadResult {
  available: boolean;
  path: string | null;
  records: ModelInteractionRecord[];
}

/** Same sanitization as Rust `session_log_path`. */
export function sessionModelLogBasename(sessionRoot: string): string {
  const safe = sessionRoot
    .split("")
    .map((c) => (/[a-zA-Z0-9_-]/.test(c) ? c : "_"))
    .join("");
  return `${safe || "_orphan"}.jsonl`;
}

export function parseModelInteractionJsonl(text: string): ModelInteractionRecord[] {
  const out: ModelInteractionRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as ModelInteractionRecord;
      if (
        typeof row.seq === "number" &&
        typeof row.run_id === "string" &&
        row.request &&
        Array.isArray(row.request.messages)
      ) {
        out.push(row);
      }
    } catch {
      /* skip malformed lines */
    }
  }
  return out;
}

const DYNAMIC_CONTEXT_PREFIX = "[Context]\n";

/** 从 dynamic `[Context]` 正文里拆出的记忆相关块（供 Session Inspector 单独展示）。 */
export type DynamicContextMemoryKind = "semantic_memory" | "session_memory";

export interface SplitDynamicContextMemory {
  /** mens0 recall / `# Memory` 结构化长期事实 */
  semanticRecall: string | null;
  /** `# Recent workspace sessions` 跨 chat 摘要 */
  sessionSummaries: string | null;
  /** repo map、附件、环境等非记忆段（合并） */
  otherDynamic: string | null;
}

function isDynamicContextMessage(msg: ModelInteractionMessage): boolean {
  return msg.role === "user" && msg.content.startsWith(DYNAMIC_CONTEXT_PREFIX);
}

function stripDynamicContextBody(content: string): string {
  return content.startsWith(DYNAMIC_CONTEXT_PREFIX)
    ? content.slice(DYNAMIC_CONTEXT_PREFIX.length)
    : content;
}

function classifyMemorySectionHeading(line: string): DynamicContextMemoryKind | "other" {
  const t = line.trim();
  if (/^#\s+Recent workspace sessions\b/i.test(t)) {
    return "session_memory";
  }
  if (/^#\s+mens0\b/i.test(t)) {
    return "semantic_memory";
  }
  if (/^#\s+Memory\b/i.test(t)) {
    return "semantic_memory";
  }
  return "other";
}

/**
 * 按 markdown H1（`# …`）切分 dynamic context，识别记忆段与余下上下文。
 */
export function splitMemoryFromDynamicContextText(body: string): SplitDynamicContextMemory {
  const text = body.trim();
  if (!text) {
    return { semanticRecall: null, sessionSummaries: null, otherDynamic: null };
  }

  const lines = text.split("\n");
  const blocks: Array<{ kind: DynamicContextMemoryKind | "other"; lines: string[] }> = [];
  let current: { kind: DynamicContextMemoryKind | "other"; lines: string[] } | null = null;

  const pushCurrent = () => {
    if (current && current.lines.some((l) => l.trim().length > 0)) {
      blocks.push(current);
    }
    current = null;
  };

  for (const line of lines) {
    if (line.startsWith("# ")) {
      pushCurrent();
      current = {
        kind: classifyMemorySectionHeading(line),
        lines: [line],
      };
    } else if (current) {
      current.lines.push(line);
    } else {
      current = { kind: "other", lines: [line] };
    }
  }
  pushCurrent();

  if (blocks.length === 0) {
    return { semanticRecall: null, sessionSummaries: null, otherDynamic: text };
  }

  const join = (kind: DynamicContextMemoryKind | "other") =>
    blocks
      .filter((b) => b.kind === kind)
      .map((b) => b.lines.join("\n").trim())
      .filter(Boolean)
      .join("\n\n---\n\n") || null;

  return {
    semanticRecall: join("semantic_memory"),
    sessionSummaries: join("session_memory"),
    otherDynamic: join("other"),
  };
}

export function splitMemoryFromDynamicContextMessages(
  messages: ModelInteractionMessage[],
): SplitDynamicContextMemory {
  const bodies = messages.map((m) => stripDynamicContextBody(m.content));
  const merged = bodies.join("\n\n").trim();
  return splitMemoryFromDynamicContextText(merged);
}

export function classifyModelRequestMessages(messages: ModelInteractionMessage[]): {
  staticSystem: ModelInteractionMessage[];
  dynamicContext: ModelInteractionMessage[];
  history: ModelInteractionMessage[];
  media: Array<{ role: string; part: ModelInteractionContentPart }>;
} {
  const staticSystem: ModelInteractionMessage[] = [];
  const dynamicContext: ModelInteractionMessage[] = [];
  const history: ModelInteractionMessage[] = [];
  const media: Array<{ role: string; part: ModelInteractionContentPart }> = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      staticSystem.push(msg);
    } else if (isDynamicContextMessage(msg)) {
      dynamicContext.push(msg);
    } else {
      history.push(msg);
    }
    for (const part of msg.parts ?? []) {
      if (part.type === "image") {
        media.push({ role: msg.role, part });
      }
    }
  }

  return { staticSystem, dynamicContext, history, media };
}
