import { describe, expect, it } from "vitest";

import { EMPTY_LEDGER, USAGE_MAX_ENTRIES, aggregateLedger, dayKey, parseLedger, recordUsage, serializeLedger } from "../src/shared/usage";
import type { UsageEntry } from "../src/shared/usage";

const day1 = new Date(2026, 8, 1, 10, 0, 0).getTime();
const day2 = new Date(2026, 8, 2, 9, 0, 0).getTime();

function entry(runId: string, tsMs: number, model: string, over: Partial<UsageEntry> = {}): UsageEntry {
  return { runId, workspaceRoot: "/ws/a", model, tsMs, inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, costUsdMicros: 1000, modelCalls: 2, ...over };
}

describe("usage ledger", () => {
  it("replaces an entry for the same run instead of double counting", () => {
    let ledger = recordUsage(EMPTY_LEDGER, entry("r1", day1, "a/m"));
    ledger = recordUsage(ledger, entry("r1", day1, "a/m", { inputTokens: 150 }));
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]!.inputTokens).toBe(150);
  });

  it("caps the number of entries, dropping the oldest", () => {
    let ledger = EMPTY_LEDGER;
    for (let i = 0; i < USAGE_MAX_ENTRIES + 5; i += 1) ledger = recordUsage(ledger, entry(`r${i}`, day1 + i, "a/m"));
    expect(ledger.entries).toHaveLength(USAGE_MAX_ENTRIES);
    expect(ledger.entries[0]!.runId).toBe("r5");
  });

  it("round-trips through JSON and tolerates garbage", () => {
    const ledger = recordUsage(EMPTY_LEDGER, entry("r1", day1, "a/m"));
    expect(parseLedger(serializeLedger(ledger))).toEqual(ledger);
    expect(parseLedger("not json").entries).toEqual([]);
    expect(parseLedger(JSON.stringify({ version: 99, entries: [{ runId: "x" }] })).entries).toEqual([]);
    expect(parseLedger(JSON.stringify({ version: 1, entries: [{ runId: "x", inputTokens: "no" }, 5, { runId: "" }] })).entries).toEqual([
      { runId: "x", workspaceRoot: "", model: "", tsMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsdMicros: 0, modelCalls: 0 },
    ]);
  });

  it("aggregates by local day and by model with totals and filters", () => {
    let ledger = EMPTY_LEDGER;
    ledger = recordUsage(ledger, entry("r1", day1, "a/m1"));
    ledger = recordUsage(ledger, entry("r2", day1 + 3_600_000, "a/m2", { costUsdMicros: 500 }));
    ledger = recordUsage(ledger, entry("r3", day2, "a/m1", { workspaceRoot: "C:\\ws\\b" }));

    const byDay = aggregateLedger(ledger, "day", { workspaceRoot: "", sinceMs: 0, untilMs: 0 });
    expect(byDay.source).toBe("local");
    expect(byDay.rows.map((r) => [r.key, r.runs, r.model])).toEqual([
      [dayKey(day1), 2, "a/m1, a/m2"],
      [dayKey(day2), 1, "a/m1"],
    ]);
    expect(byDay.totals).toMatchObject({ inputTokens: 300, outputTokens: 30, cacheReadTokens: 15, costUsdMicros: 2500, calls: 6, runs: 3, firstTsMs: day1, lastTsMs: day2 });

    const byModel = aggregateLedger(ledger, "model", { workspaceRoot: "", sinceMs: 0, untilMs: 0 });
    expect(byModel.rows.map((r) => [r.key, r.runs, r.costUsdMicros])).toEqual([
      ["a/m1", 2, 2000],
      ["a/m2", 1, 500],
    ]);

    const filtered = aggregateLedger(ledger, "model", { workspaceRoot: "c:/ws/b/", sinceMs: 0, untilMs: 0 });
    expect(filtered.rows.map((r) => r.key)).toEqual(["a/m1"]);
    expect(filtered.totals.runs).toBe(1);
    const window = aggregateLedger(ledger, "day", { workspaceRoot: "", sinceMs: day2, untilMs: 0 });
    expect(window.rows.map((r) => r.key)).toEqual([dayKey(day2)]);
  });
});
