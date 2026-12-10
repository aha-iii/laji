import { describe, expect, it } from "vitest";

import type { ToolItem } from "../src/shared/model";
import type { StreamLineData } from "../../../packages/laji-ui/src/activity-stream-group";
import {
  exploreGroupTitle,
  exploreStepLabel,
  exploreStepOpenPath,
  exploreStepOpenTarget,
  exploreStepView,
  formatExploreStepDisplay,
  inlineShellCommand,
  parseGrepOutput,
  parseMcpResultPreview,
  readLineRange,
  shellPrimaryTool,
  shellToolBadge,
  skillNameFromSkillMdPath,
  skillPackInfoFromPath,
  splitLabelVerb,
} from "../../../packages/laji-ui/src/stream-tool-labels";

function readTool(partial: Partial<ToolItem> & Pick<ToolItem, "argumentsJson">): ToolItem {
  return {
    kind: "tool",
    id: "t1",
    callId: "c1",
    toolName: "builtin:read_file",
    argumentsJson: partial.argumentsJson,
    output: partial.output ?? "",
    state: partial.state ?? "ok",
    startedAtMs: 0,
    durationMs: 1,
    approval: partial.approval,
  };
}

describe("skillNameFromSkillMdPath", () => {
  it("recognizes workspace and global skill pack entry paths", () => {
    expect(skillNameFromSkillMdPath("/proj/.cursor/skills/re-java-dev-guide/SKILL.md")).toBe(
      "re-java-dev-guide",
    );
    expect(skillNameFromSkillMdPath("/proj/.agents/skills/re-apaas-java-backend-dev/SKILL.md")).toBe(
      "re-apaas-java-backend-dev",
    );
    expect(skillNameFromSkillMdPath("C:\\Users\\me\\AppData\\Local\\laji\\skills\\wsl-go\\SKILL.md")).toBe(
      "wsl-go",
    );
  });

  it("treats any {name}/SKILL.md entry as a skill pack (fallback), keeps pack file info", () => {
    expect(skillNameFromSkillMdPath("/proj/src/SKILL.md")).toBe("src");
    expect(skillPackInfoFromPath("/proj/.cursor/skills/re-java-dev-guide/references/job.md")).toEqual({
      skillName: "re-java-dev-guide",
      rel: "references/job.md",
      isEntry: false,
    });
  });
});

describe("readLineRange", () => {
  it("derives L start-end from offset/limit args", () => {
    expect(
      readLineRange(
        readTool({
          argumentsJson: JSON.stringify({ path: "src/a.ts", offset: 430, limit: 80 }),
        }),
      ),
    ).toBe("L430-509");
  });

  it("prefers LINE| prefixes from tool output", () => {
    expect(
      readLineRange(
        readTool({
          argumentsJson: JSON.stringify({ path: "src/a.ts", offset: 1, limit: 200 }),
          output: "430|line one\n431|line two\n509|line last",
        }),
      ),
    ).toBe("L430-509");
  });

  it("returns a single line when start equals end", () => {
    expect(
      readLineRange(
        readTool({
          argumentsJson: JSON.stringify({ path: "src/a.ts", offset: 12, limit: 1 }),
        }),
      ),
    ).toBe("L12");
  });
});

describe("parseGrepOutput", () => {
  it("parses path:line:text rows", () => {
    const hits = parseGrepOutput("src/a.ts:10:const x = 1\nsrc/b.rs:2:fn main()");
    expect(hits).toHaveLength(2);
    expect(hits[0]).toEqual({ path: "src/a.ts", line: 10, text: "const x = 1" });
  });
});

describe("splitLabelVerb", () => {
  it("keeps the leading verb and strips display backticks", () => {
    expect(splitLabelVerb("Grepped `UiMode` in Nerve-agent")).toEqual({
      verb: "Grepped",
      rest: "UiMode in Nerve-agent",
    });
    expect(splitLabelVerb("搜索 `auto` · packages")).toEqual({
      verb: "搜索",
      rest: "auto · packages",
    });
  });

  it("treats a single token as the whole verb", () => {
    expect(splitLabelVerb("Read")).toEqual({ verb: "Read", rest: "" });
  });
});

describe("inlineShellCommand", () => {
  const more = (n: number) => `…+${n} lines`;

  it("passes a single-line command through", () => {
    expect(inlineShellCommand("cargo test -p laji-tools", more)).toBe(
      "cargo test -p laji-tools",
    );
  });

  it("collapses a multi-line script to its first line plus a count", () => {
    const script = "cd /repo\nnpm test\nnpm run build";
    expect(inlineShellCommand(script, more)).toBe("cd /repo …+2 lines");
  });

  it("ignores blank lines when counting", () => {
    const script = "cd /repo\n\n\nnpm test\n";
    expect(inlineShellCommand(script, more)).toBe("cd /repo …+1 lines");
  });
});

describe("exploreStepView", () => {
  const t = (key: string, vars?: Record<string, string | number>): string => {
    switch (key) {
      case "stream.usedSkillLabel":
        return `Used skill ${vars?.name ?? ""}`;
      case "stream.usingSkillLabel":
        return `Using skill ${vars?.name ?? ""}`;
      case "stream.exploreReadVerb":
        return "Read";
      case "stream.exploreReadingVerb":
        return "Reading";
      case "stream.exploreReadRange":
        return `Read ${vars?.name ?? ""} ${vars?.range ?? ""}`;
      case "stream.exploreReadingRange":
        return `Reading ${vars?.name ?? ""} ${vars?.range ?? ""}`;
      case "stream.exploreGrepping":
        return `Grepping \`${vars?.pattern ?? ""}\``;
      case "stream.exploreGreppingIn":
        return `Grepping \`${vars?.pattern ?? ""}\` in ${vars?.scope ?? ""}`;
      case "stream.exploreGreppingVerb":
        return "Grepping";
      case "stream.exploreGreppedVerb":
        return "Grepped";
      case "stream.exploreGrepPatternTail":
        return `${vars?.pattern ?? ""}`;
      case "stream.exploreGrepScopeTail":
        return `${vars?.pattern ?? ""} in ${vars?.scope ?? ""}`;
      case "stream.exploreGlobVerb":
        return "Searched files";
      case "stream.exploreGlobbingVerb":
        return "Searching files";
      case "stream.exploreGlobPatternTail":
        return `${vars?.pattern ?? ""}`;
      case "stream.exploreGlobScopeTail":
        return `${vars?.pattern ?? ""} in ${vars?.scope ?? ""}`;
      case "stream.exploreGreppedIn":
        return `Grepped \`${vars?.pattern ?? ""}\` in ${vars?.scope ?? ""}`;
      case "stream.exploreGrepped":
        return `Grepped \`${vars?.pattern ?? ""}\``;
      case "stream.exploreSearchedGlob":
        return `Searched files ${vars?.pattern ?? ""}`;
      case "stream.exploreSearchingGlob":
        return `Searching files ${vars?.pattern ?? ""}`;
      default:
        return key;
    }
  };

  it("labels skill pack reads as Used {name}", () => {
    const line: StreamLineData = {
      key: "skill-read",
      kind: "tool-plain",
      label: "Read",
      path: "/proj/.cursor/skills/re-java-dev-guide/SKILL.md",
      tool: readTool({
        argumentsJson: JSON.stringify({
          path: "/proj/.cursor/skills/re-java-dev-guide/SKILL.md",
          offset: 1,
          limit: 64,
        }),
      }),
    };
    expect(exploreStepView(line, t)).toEqual({
      verb: "Used skill re-java-dev-guide",
      openPath: "/proj/.cursor/skills/re-java-dev-guide/SKILL.md",
      live: false,
    });
    expect(exploreStepLabel(line, t)).toBe("Used skill re-java-dev-guide");
  });

  it("exposes clickable file + line range for reads", () => {
    const line: StreamLineData = {
      key: "r1",
      kind: "tool-running",
      label: "Read",
      path: "/proj/src/FileChangeCard.tsx",
      tool: readTool({
        argumentsJson: JSON.stringify({ path: "/proj/src/FileChangeCard.tsx", offset: 1, limit: 185 }),
      }),
    };
    line.tool.state = "running";
    expect(exploreStepOpenPath(line)).toBe("/proj/src/FileChangeCard.tsx");
    expect(exploreStepView(line, t)).toEqual({
      verb: "Reading",
      openPath: "/proj/src/FileChangeCard.tsx",
      fileName: "FileChangeCard.tsx",
      tail: "L1-185",
      live: true,
    });
  });

  it("resolves Composer wire read alias to a clickable path", () => {
    const line: StreamLineData = {
      key: "r-wire",
      kind: "tool-plain",
      label: "Read",
      faded: true,
      failed: false,
      tool: {
        kind: "tool",
        id: "r-wire",
        callId: "r-wire",
        toolName: "read",
        argumentsJson: JSON.stringify({
          path: "webview/src/components/ActivityStreamFeed.tsx",
          offset: 1,
          limit: 120,
        }),
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 1,
      },
    };
    expect(exploreStepOpenPath(line)).toBe("webview/src/components/ActivityStreamFeed.tsx");
    expect(exploreStepView(line, t)).toMatchObject({
      verb: "Read",
      openPath: "webview/src/components/ActivityStreamFeed.tsx",
      fileName: "ActivityStreamFeed.tsx",
      tail: "L1-120",
    });
  });

  it("uses grepping verb without a file link for search", () => {
    const line: StreamLineData = {
      key: "g1",
      kind: "tool-running",
      label: "Grepped",
      tool: {
        kind: "tool",
        id: "g1",
        callId: "g1",
        toolName: "builtin:grep",
        argumentsJson: JSON.stringify({ pattern: "foo", path: "src" }),
        state: "running",
        output: "",
        outputBytes: 0,
        durationMs: 0,
      },
    };
    expect(exploreStepView(line, t)).toMatchObject({
      verb: "Grepping",
      tail: "foo in src",
      live: true,
    });
    expect(exploreStepView(line, t).openPath).toBeUndefined();
  });

  it("links grep scope when it is a file path", () => {
    const line: StreamLineData = {
      key: "g2",
      kind: "tool-plain",
      label: "Grepped",
      faded: true,
      failed: false,
      tool: {
        kind: "tool",
        id: "g2",
        callId: "g2",
        toolName: "builtin:grep",
        argumentsJson: JSON.stringify({ pattern: "toolTargetPath", path: "src/args.ts" }),
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 1,
      },
    };
    expect(exploreStepView(line, t)).toMatchObject({
      verb: "Grepped",
      openPath: "src/args.ts",
      fileName: "args.ts",
      tail: "toolTargetPath",
    });
  });

  it("does not duplicate scope when grep hits are listed below", () => {
    const line: StreamLineData = {
      key: "g3",
      kind: "tool-plain",
      label: "Grepped",
      faded: true,
      failed: false,
      tool: {
        kind: "tool",
        id: "g3",
        callId: "g3",
        toolName: "builtin:grep",
        argumentsJson: JSON.stringify({
          pattern: '"scripts"|"test"|"vitest"|"name"',
          path: "package.json",
        }),
        state: "ok",
        output: "package.json:2:  \"name\": \"laji-vscode\",\npackage.json:49:  \"scripts\": {",
        outputBytes: 0,
        durationMs: 1,
      },
    };
    expect(exploreStepView(line, t)).toEqual({
      verb: "Grepped",
      tail: '"scripts"|"test"|"vitest"|"name" in package.json',
      live: false,
    });
    expect(exploreStepView(line, t).fileName).toBeUndefined();
  });

  it("shows basename and links glob when pattern is a file path", () => {
    const line: StreamLineData = {
      key: "glob1",
      kind: "tool-plain",
      label: "Searched",
      faded: true,
      failed: false,
      tool: {
        kind: "tool",
        id: "glob1",
        callId: "glob1",
        toolName: "builtin:glob",
        argumentsJson: JSON.stringify({
          glob: "Nerve-agent/apps/vscode-extension/webview/src/ui-styles.css",
        }),
        state: "ok",
        output: "",
        outputBytes: 0,
        durationMs: 1,
      },
    };
    expect(exploreStepLabel(line, t)).toBe("Searched files ui-styles.css");
    const view = exploreStepView(line, t);
    expect(view).toMatchObject({
      verb: "Searched files",
      openPath: "Nerve-agent/apps/vscode-extension/webview/src/ui-styles.css",
      fileName: "ui-styles.css",
    });
    expect(formatExploreStepDisplay(view)).toBe("Searched files ui-styles.css");
  });

  it("opens first glob result path when pattern is not a direct file", () => {
    const line: StreamLineData = {
      key: "glob2",
      kind: "tool-plain",
      label: "Searched",
      faded: true,
      failed: false,
      tool: {
        kind: "tool",
        id: "glob2",
        callId: "glob2",
        toolName: "builtin:glob",
        argumentsJson: JSON.stringify({ glob: "vitest.config.*" }),
        state: "ok",
        output: "Nerve-agent/apps/vscode-extension/vitest.config.ts\n",
        outputBytes: 0,
        durationMs: 1,
      },
    };
    expect(exploreStepOpenTarget(line)).toEqual({
      path: "Nerve-agent/apps/vscode-extension/vitest.config.ts",
    });
    expect(exploreStepView(line, t)).toMatchObject({
      verb: "Searched files",
      tail: "vitest.config.*",
    });
    expect(exploreStepView(line, t).fileName).toBeUndefined();
  });

});

describe("exploreGroupTitle", () => {
  const t = (key: string) => (key === "stream.exploredPrefix" ? "Explored" : key);
  const tn = (key: string, n: number) => `${key}:${n}`;

  it("prefixes search-only batches like Cursor", () => {
    expect(
      exploreGroupTitle({
        readCount: 0,
        searchCount: 3,
        pathCount: 0,
        stepCount: 3,
        hasWrite: false,
        hasRead: false,
        t,
        tn,
      }),
    ).toBe("Explored stream.exploreSearchesOnly:3");
  });

  it("joins files and searches with a middle dot", () => {
    expect(
      exploreGroupTitle({
        readCount: 2,
        searchCount: 3,
        pathCount: 2,
        stepCount: 5,
        hasWrite: false,
        hasRead: true,
        t,
        tn,
      }),
    ).toBe("Explored stream.exploreFilesOnly:2 · stream.exploreSearchesOnly:3");
  });
});

describe("parseMcpResultPreview", () => {
  it("extracts entity rows from CRM-style envelope", () => {
    const json = JSON.stringify({
      success: true,
      result: {
        logicalName: "da_entitylist",
        Data: {
          Entities: [
            { name: "Account", logicalName: "account", objectId: "a1" },
            { name: "Contact", logicalName: "contact", objectId: "c1" },
          ],
          TotalRecordCount: 42,
        },
      },
    });
    const preview = parseMcpResultPreview(json);
    expect(preview?.ok).toBe(true);
    expect(preview?.count).toBe(2);
    expect(preview?.total).toBe(42);
    expect(preview?.rows[0]?.primary).toBe("Account");
  });
});

describe("shellToolBadge", () => {
  it("shows cmdlet and line count for multi-line PowerShell", () => {
    const cmd = `$ErrorActionPreference='SilentlyContinue'\nGet-ChildItem $env:USERPROFILE\\Downloads\nSort-Object Length -Descending\nSelect-Object -First 12 Name, @{n='SizeGB';e={[math]::Round($_.Length/1GB,2)}}`;
    expect(shellPrimaryTool("Get-ChildItem $env:USERPROFILE\\Downloads")).toBe("Get-ChildItem");
    expect(shellToolBadge(cmd)).toBe("Get-ChildItem, 4+");
  });

  it("shows single binary for one-liner", () => {
    expect(shellToolBadge("npm test")).toBe("npm");
  });
});
