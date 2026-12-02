import { describe, expect, it } from "vitest";

import { parseExpert, splitFrontMatter } from "../src/shared/expert-format";

describe("expert-format", () => {
  it("parses front matter and body", () => {
    const raw = `---
id: coach
name: Coach
description: Short answers
---

Be concise.`;
    const { front, body } = splitFrontMatter(raw);
    expect(front).toContain("id: coach");
    expect(body.trim()).toBe("Be concise.");
    const parsed = parseExpert(raw);
    expect(parsed.front.id).toBe("coach");
    expect(parsed.front.name).toBe("Coach");
    expect(parsed.front.description).toBe("Short answers");
    expect(parsed.body).toBe("Be concise.");
  });

  it("requires id in front matter", () => {
    expect(() => parseExpert("# no front matter")).toThrow(/id:/);
  });
});
