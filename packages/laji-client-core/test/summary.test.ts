import { describe, expect, it } from "vitest";

import { renderIndexView } from "../src/shared/indexView";
import type { IndexStatusResponseProto } from "../src/shared/protocol";
import { isSubagentKind, modeFromProto, modelIdFromProto, modelLabelFromProto } from "../src/shared/summary";

describe("RunSummary metadata mapping", () => {
  it("maps approval_mode names and numbers, null for unspecified / absent", () => {
    expect(modeFromProto("APPROVAL_MODE_ASK")).toBe("ask");
    expect(modeFromProto("APPROVAL_MODE_AUTO")).toBe("auto");
    expect(modeFromProto("APPROVAL_MODE_READ_ONLY")).toBe("readonly");
    expect(modeFromProto(3)).toBe("readonly");
    expect(modeFromProto("APPROVAL_MODE_PLAN")).toBe("plan");
    expect(modeFromProto(4)).toBe("plan");
    expect(modeFromProto("APPROVAL_MODE_UNSPECIFIED")).toBeNull();
    expect(modeFromProto(undefined)).toBeNull();
  });

  it("recognises sub-agent runs and treats absent kind as root", () => {
    expect(isSubagentKind("RUN_KIND_SUBAGENT")).toBe(true);
    expect(isSubagentKind(1)).toBe(true);
    expect(isSubagentKind("RUN_KIND_ROOT")).toBe(false);
    expect(isSubagentKind(undefined)).toBe(false);
  });

  it("labels the model as provider/model_id and tolerates older daemons", () => {
    expect(modelLabelFromProto({ provider: "anthropic", model_id: "claude-sonnet-4-5", base_url: "" })).toBe("anthropic/claude-sonnet-4-5");
    expect(modelLabelFromProto({ provider: "", model_id: "gpt-4o-mini", base_url: "" })).toBe("gpt-4o-mini");
    expect(modelLabelFromProto({ provider: "openai_compatible", model_id: "", base_url: "" })).toBeNull();
    expect(modelLabelFromProto(null)).toBeNull();
    expect(modelLabelFromProto(undefined)).toBeNull();
  });

  it("maps the recorded profile back to a composer picker id", () => {
    expect(modelIdFromProto({ provider: "openai_compatible", model_id: "deepseek-v4.1-flash", base_url: "", profile: "ds-flash" })).toBe("profile:ds-flash");
    expect(modelIdFromProto({ provider: "", model_id: "", base_url: "", profile: "auto" })).toBe("auto");
    // Runs recorded before daemons echoed `profile` keep the display label (callers normalize it).
    expect(modelIdFromProto({ provider: "openai_compatible", model_id: "deepseek-v4.1-flash", base_url: "" })).toBe("openai_compatible/deepseek-v4.1-flash");
    expect(modelIdFromProto(null)).toBeNull();
  });
});

describe("index status bar rendering", () => {
  const base: IndexStatusResponseProto = {
    workspace_root: "/w",
    enabled: true,
    indexed: true,
    indexing: false,
    progress_done: 0,
    progress_total: 0,
    file_count: 1234,
    chunk_count: 5000,
    symbol_count: 987,
    embedding_count: 0,
    last_indexed_ms: "0",
    last_duration_ms: 1500,
    truncated: false,
  };

  it("shows counts when ready and flags truncation", () => {
    const ready = renderIndexView({ kind: "status", status: base });
    expect(ready.text).toBe("$(database) 1.2kf 987s");
    expect(ready.tooltip).toContain("1.2k files · 987 symbols · 5.0k chunks");
    const truncated = renderIndexView({ kind: "status", status: { ...base, truncated: true } });
    expect(truncated.text).toContain("⚠");
    expect(truncated.tooltip).toContain("max_files");
  });

  it("shows progress while indexing and a pending state before the first build", () => {
    const busy = renderIndexView({ kind: "status", status: { ...base, indexing: true, progress_done: 40, progress_total: 100 } });
    expect(busy.text).toBe("$(sync~spin) index 40/100");
    const pending = renderIndexView({ kind: "status", status: { ...base, indexed: false } });
    expect(pending.text).toBe("$(database) index pending");
  });

  it("renders disabled / unsupported / error states", () => {
    expect(renderIndexView({ kind: "disabled" }).text).toBe("$(database) index off");
    expect(renderIndexView({ kind: "unsupported" }).text).toBe("$(database) index n/a");
    const err = renderIndexView({ kind: "error", detail: "deadline exceeded" });
    expect(err.text).toBe("$(database) index ?");
    expect(err.tooltip).toContain("deadline exceeded");
  });
});
