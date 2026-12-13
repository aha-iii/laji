import { describe, expect, it } from "vitest";

import { normalizeRunEvent, sideEvidenceFromProto } from "../src/shared/events";
import type { RunMeta } from "../src/shared/model";
import { applyRunEvent, createRunView } from "../src/shared/reducer";

const META: RunMeta = {
  runId: "run-1",
  prompt: "q",
  parentRunId: null,
  mode: null,
  modelId: null,
  explicitPaths: [],
  openFilesCount: 0,
  selection: null,
  createdAtMs: 0,
  replay: false,
};

describe("sideEvidenceFromProto", () => {
  it("maps origin_label", () => {
    expect(
      sideEvidenceFromProto({
        bundle_id: "c1",
        artifact_rel_path: ".laji/tool-results/s/c1.txt",
        total_bytes: 9000,
        origin_label: "案例",
      }),
    ).toEqual({
      bundleId: "c1",
      artifactRelPath: ".laji/tool-results/s/c1.txt",
      totalBytes: 9000,
      originLabel: "案例",
    });
  });
});

describe("normalizeRunEvent tool_finished", () => {
  it("carries side_evidence on toolFinished", () => {
    const ev = normalizeRunEvent({
      run_id: "r",
      event_seq: "1",
      timestamp_ms: "0",
      payload: "tool_finished",
      tool_finished: {
        call_id: "c2",
        ok: true,
        output: "ok",
        output_bytes: 2,
        duration_ms: 1,
        side_evidence: { origin_label: "da_list_objects", bundle_id: "c1" },
      },
    });
    expect(ev?.kind).toBe("toolFinished");
    if (ev?.kind === "toolFinished") {
      expect(ev.sideEvidence?.originLabel).toBe("da_list_objects");
    }
  });
});

describe("reducer finishTool", () => {
  it("stores sideEvidence on ToolItem", () => {
    let run = applyRunEvent(createRunView(META, "executing"), {
      seq: 1,
      timestampMs: 0,
      kind: "toolStarted",
      callId: "c1",
      toolName: "builtin:read_tool_artifact",
      argumentsJson: "{}",
      preview: "",
      intent: "",
    });
    run = applyRunEvent(run, {
      seq: 2,
      timestampMs: 1,
      kind: "toolFinished",
      callId: "c1",
      ok: true,
      output: "x",
      outputBytes: 1,
      durationMs: 1,
      sideEvidence: {
        bundleId: "spill",
        artifactRelPath: ".laji/tool-results/s/spill.txt",
        totalBytes: 0,
        originLabel: "案例",
      },
    });
    const tool = run.items.find((i) => i.kind === "tool");
    expect(tool?.kind === "tool" && tool.sideEvidence?.originLabel).toBe("案例");
  });
});
