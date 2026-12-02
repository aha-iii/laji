import { describe, expect, it } from "vitest";

import {
  blankJobComposerPick,
  normalizeJobPick,
  scheduledJobPrompt,
  scheduledJobSendOptions,
} from "../src/shared/scheduled-job-run";

describe("normalizeJobPick", () => {
  it("fills the new fields on a legacy row that has neither", () => {
    const pick = normalizeJobPick({
      mode: "plan",
      skills: ["a"],
      connectors: [],
      expertIds: ["e1"],
      modelId: "m-1",
      sandboxScope: "read_only",
    });
    expect(pick).toEqual({
      mode: "plan",
      skills: ["a"],
      connectors: [],
      expertIds: ["e1"],
      modelId: "m-1",
      sandboxScope: "read_only",
      attachmentPaths: [],
      memoryPolicy: "inherit",
    });
  });

  it("keeps a valid memoryPolicy and drops junk values", () => {
    expect(normalizeJobPick({ memoryPolicy: "off" }).memoryPolicy).toBe("off");
    expect(normalizeJobPick({ memoryPolicy: "write_only" }).memoryPolicy).toBe("write_only");
    expect(normalizeJobPick({ memoryPolicy: "nope" }).memoryPolicy).toBe("inherit");
    expect(normalizeJobPick({ memoryPolicy: 7 }).memoryPolicy).toBe("inherit");
  });

  it("keeps non-empty attachment paths and drops empty ones", () => {
    expect(normalizeJobPick({ attachmentPaths: ["a.png", "  ", "b.ts"] }).attachmentPaths).toEqual(["a.png", "b.ts"]);
    expect(normalizeJobPick({ attachmentPaths: "a.png" }).attachmentPaths).toEqual([]);
    expect(normalizeJobPick(null).attachmentPaths).toEqual([]);
  });

  it("blank picks stay in sync with the schema", () => {
    expect(blankJobComposerPick()).toMatchObject({ attachmentPaths: [], memoryPolicy: "inherit" });
  });
});

describe("scheduledJobPrompt", () => {
  it("appends @path only for non-image attachments", () => {
    const pick = { ...blankJobComposerPick(), attachmentPaths: ["docs/spec.md", "shots/a.png"] };
    expect(scheduledJobPrompt("run it", pick)).toBe("run it\n\n@docs/spec.md");
  });

  it("returns the trimmed body when there are no file attachments", () => {
    const pick = { ...blankJobComposerPick(), attachmentPaths: ["shots/a.png"] };
    expect(scheduledJobPrompt("  run it  ", pick)).toBe("run it");
  });
});

describe("scheduledJobSendOptions", () => {
  it("forwards images as mediaPaths and never leaks memoryPolicy into SendOptions", () => {
    const pick = {
      ...blankJobComposerPick(),
      skills: ["s1"],
      connectors: ["c1"],
      expertIds: ["e1"],
      attachmentPaths: ["shots/a.png", "docs/spec.md", "shots/b.jpg"],
      memoryPolicy: "off" as const,
    };
    const options = scheduledJobSendOptions(pick, "job-1", "fire-1");
    expect(options).toMatchObject({
      attachActiveFile: false,
      attachSelection: false,
      scheduleJobId: "job-1",
      scheduleFireId: "fire-1",
      skills: ["s1"],
      connectors: ["c1"],
      experts: ["e1"],
      mediaPaths: ["shots/a.png", "shots/b.jpg"],
    });
    expect("memoryPolicy" in options).toBe(false);
  });

  it("omits mediaPaths when the job has no image attachments", () => {
    const options = scheduledJobSendOptions(blankJobComposerPick(), "job-1");
    expect("mediaPaths" in options).toBe(false);
    expect(options.experts).toEqual([]);
  });
});
