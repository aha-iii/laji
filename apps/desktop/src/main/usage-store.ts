// `userData/usage.json`: the local usage ledger fed by `RunMetrics` events. It
// is a cache for the Usage page when the daemon has no `GetUsage` RPC (or is
// down); the daemon's `usage` table stays the authoritative record. Writes are
// atomic (temp + rename) and debounced like state.json.

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { UsageEntry, UsageFilter, UsageGroupBy, UsageLedger, UsageReport } from "../shared/usage";
import { aggregateLedger, parseLedger, recordUsage, serializeLedger } from "../shared/usage";

const SAVE_DEBOUNCE_MS = 500;

export class UsageStore {
  private ledger: UsageLedger;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly file: string,
    private readonly log: Logger,
  ) {
    this.ledger = parseLedger(readIfExists(file, log));
  }

  get size(): number {
    return this.ledger.entries.length;
  }

  record(entry: UsageEntry): void {
    this.ledger = recordUsage(this.ledger, entry);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.write();
    }, SAVE_DEBOUNCE_MS);
  }

  report(groupBy: UsageGroupBy, filter: UsageFilter): UsageReport {
    return aggregateLedger(this.ledger, groupBy, filter);
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.write();
    }
  }

  private write(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, serializeLedger(this.ledger), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.log.error(`usage.json write failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

function readIfExists(file: string, log: Logger): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.warn(`usage.json unreadable (${e instanceof Error ? e.message : String(e)}); starting empty`);
    return null;
  }
}
