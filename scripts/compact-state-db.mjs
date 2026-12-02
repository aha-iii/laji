#!/usr/bin/env node
// 一次性维护：把 `state.db` 已经不用却仍占着磁盘的空间还回来。
//
// 为什么需要单独跑：`run_events` 是只增表，删行（保留期到点、用户删会话）不会缩小文件 ——
// SQLite 只把页标记成空闲，重写文件要靠 VACUUM。本机实测曾长到 10 GB / 2840 万行，
// 单次 `COUNT(*)` 31.7s、`GROUP BY run_id` 44.4s，主进程读写全被拖住 → 界面未响应。
//
// 只能在 **Laji 完全退出** 后跑：VACUUM 期间独占整个库（daemon 还活着会直接 database is locked）。
// 默认只体检、不动数据；真压缩要显式 `--vacuum`。
//
//   node scripts/compact-state-db.mjs                            # 体检：大小 + 各表占用
//   node scripts/compact-state-db.mjs --prune-days 30            # 试算：按保留期会删掉哪些会话
//   node scripts/compact-state-db.mjs --prune-days 30 --apply    # 真删（按会话整体删，和 daemon 一致）
//   node scripts/compact-state-db.mjs --prune-days 30 --apply --vacuum   # 删完立刻回收磁盘
//   node scripts/compact-state-db.mjs --vacuum --db D:\path\state.db
//
// 默认保留会话结论（等同于 `[daemon].summary_keep_days = 0`）；要连结论一起删加 `--drop-summaries`。
// 会话里还有未到终态的轮时整个会话跳过 —— 那可能是还在跑或卡在等审批的一轮。

import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const dbPath = value("--db", join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "laji", "state.db"));
const doVacuum = flag("--vacuum");
const skipBackup = flag("--no-backup");
// 保留期删除：试算要显式 `--prune-days N`，真删再加 `--apply`（和 `--vacuum` 同一套「先看再动」的手感）。
const pruneDays = Number(value("--prune-days", "0"));
const apply = flag("--apply");
// daemon 侧默认 `summary_keep_days = 0`（结论永久），脚本必须同口径 —— 否则跑一次
// `--prune-days 30 --apply` 就把迁移 23 专门保住的结论删了。
const keepSummaries = !flag("--drop-summaries");
// RunStatus: 1 Created / 2 Executing / 3 AwaitingApproval / 4 Completed / 5 Failed / 6 Cancelled。
const TERMINAL = new Set([4, 5, 6]);
if (!Number.isFinite(pruneDays) || pruneDays < 0) {
  console.error(`--prune-days 需要一个非负天数，收到 ${value("--prune-days", "")}`);
  process.exit(1);
}

if (!existsSync(dbPath)) {
  console.error(`state.db 不存在：${dbPath}`);
  process.exit(1);
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const gb = (n) => `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
const size = (p) => (existsSync(p) ? statSync(p).size : 0);

function report(label, db) {
  const total = size(dbPath);
  const wal = size(`${dbPath}-wal`);
  console.log(`\n== ${label} ==`);
  console.log(`文件：${total > 1024 ** 3 ? gb(total) : mb(total)}（-wal ${mb(wal)}）`);
  // freelist = 已经释放但还没还给操作系统的页；它是「删了行文件却没小」的直接度量，
  // 读它是瞬时的（不像 dbstat 要爬完 10 GB 的每一页）。
  const pageSize = Number(db.prepare("PRAGMA page_size").get().page_size);
  const pages = Number(db.prepare("PRAGMA page_count").get().page_count);
  const free = Number(db.prepare("PRAGMA freelist_count").get().freelist_count);
  console.log(`页：${pages} × ${pageSize} B，其中空闲 ${free} 页 = ${mb(free * pageSize)}（VACUUM 能还回来的部分）`);
  if (!flag("--dbstat")) return;
  const rows = db
    .prepare(
      `SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 8`,
    )
    .all();
  for (const r of rows) console.log(`  ${r.name.padEnd(34)} ${mb(Number(r.bytes))}`);
}

const db = new DatabaseSync(dbPath);
// 离线维护：Laji 已完全退出，没有并发写。关掉 FK 是为了不依赖删除语序——
// `agent_spawn_edges` / `usage` 等仍带 FK 指向 `runs`，只要有一张表漏在语序里，
// `--apply` 就会在中途整批失败（且已经删掉的子表回滚不回来）。删完用
// `PRAGMA foreign_key_check` 验证没留孤儿，比靠 FK 拦截更像维护脚本该做的事。
db.exec("PRAGMA foreign_keys=OFF");
try {
  // 会话归属：沿 parent 链走到根，复刻 `resolve_session_root_id`（crates/laji-store/src/lib.rs:1179）。
  // 按整个会话删是唯一干净的粒度：不把子代理轮收齐就会留下悬空的 parent 链。
  const resolveRoot = (runId, parentRunId, byId) => {
    if (!parentRunId) return runId;
    let id = parentRunId;
    const seen = new Set();
    while (!seen.has(id)) {
      seen.add(id);
      const row = byId.get(id);
      if (!row) return id;
      if (!row.parent_run_id) return row.run_id;
      id = row.parent_run_id;
    }
    return runId;
  };

  // 与 `delete_runs_cascade`（crates/laji-store/src/lib.rs:1214）同一顺序：先删引用 runs 的子表；
  // `agent_spawn_edges` 带 FK 必须先于 runs，否则含子代理的会话删不掉。
  const CASCADE = [
    "DELETE FROM checkpoint_files WHERE checkpoint_id IN (SELECT checkpoint_id FROM checkpoints WHERE run_id IN (%))",
    "DELETE FROM checkpoints WHERE run_id IN (%)",
    "DELETE FROM run_events WHERE run_id IN (%)",
    "DELETE FROM run_messages WHERE run_id IN (%)",
    "DELETE FROM usage WHERE run_id IN (%)",
    "DELETE FROM compaction_archives WHERE run_id IN (%)",
    "DELETE FROM pruned_tool_blobs WHERE run_id IN (%)",
    "DELETE FROM agent_spawn_edges WHERE child_run_id IN (%)",
  ];
  const CHUNK = 400;
  const deleteInChunks = (sql, ids) => {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      db.prepare(sql.replace("%", slice.map(() => "?").join(","))).run(...slice);
    }
  };

  // 保留期删除：和 daemon 启动时（crates/laji-host/src/boot.rs:167）同一个语义——
  // 会话的最后活动取「该会话所有轮里最新的 created_at_ms」，整会话一起删。
  const pruneByRetention = (days) => {
    const cutoff = Date.now() - days * 86_400_000;
    const runs = db.prepare("SELECT run_id, parent_run_id, created_at_ms, status FROM runs").all();
    const byId = new Map(runs.map((r) => [r.run_id, r]));
    const lastByRoot = new Map();
    const idsByRoot = new Map();
    for (const r of runs) {
      const root = resolveRoot(r.run_id, r.parent_run_id, byId);
      lastByRoot.set(root, Math.max(lastByRoot.get(root) ?? r.created_at_ms, r.created_at_ms));
      const list = idsByRoot.get(root) ?? [];
      list.push(r);
      idsByRoot.set(root, list);
    }
    let skippedActive = 0;
    const expired = [];
    for (const [root, last] of lastByRoot) {
      if (last >= cutoff) continue;
      // 未到终态的轮不能跟着会话消失：它可能还在跑，或卡在等审批（现场就有一批被 taskkill
      // 的半死轮次）。过期判定只看 created_at_ms，这一条是最后一道闸。
      if ((idsByRoot.get(root) ?? []).some((r) => !TERMINAL.has(r.status))) {
        skippedActive += 1;
        continue;
      }
      expired.push(root);
    }
    const doomed = expired.reduce((n, root) => n + (idsByRoot.get(root)?.length ?? 0), 0);
    console.log(`\n== 保留期 ${days} 天 ==`);
    console.log(
      `会话 ${lastByRoot.size} 个 / ${runs.length} 轮；最后活动早于 ${new Date(cutoff).toISOString().slice(0, 10)} 的 ${expired.length} 个（${doomed} 轮）`,
    );
    if (skippedActive > 0) {
      console.log(`跳过 ${skippedActive} 个：会话里还有未到终态的轮（在跑或等审批）`);
    }
    if (doomed === 0) {
      console.log("没有过期会话，不需要删。");
      return 0;
    }
    if (!apply) {
      console.log("试算完成（未改动）。确认后加 --apply 真删。");
      return 0;
    }
    let removed = 0;
    let kept = 0;
    for (const root of expired) {
      const ids = (idsByRoot.get(root) ?? []).map((r) => r.run_id);
      if (ids.length === 0) continue;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const sql of CASCADE) deleteInChunks(sql, ids);
        if (keepSummaries) {
          kept += 1;
        } else {
          db.prepare("DELETE FROM workspace_session_summaries WHERE session_root_run_id = ?").run(root);
        }
        deleteInChunks("DELETE FROM runs WHERE run_id IN (%)", ids);
        db.exec("COMMIT");
        removed += ids.length;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
    console.log(
      `已删除 ${expired.length} 个会话 / ${removed} 轮；保留结论 ${kept} 条（${keepSummaries ? "默认" : "--drop-summaries"}）。`,
    );
    const orphans = db.prepare("PRAGMA foreign_key_check").all();
    if (orphans.length > 0) {
      console.log(`警告：${orphans.length} 行失去了父行（外键检查），建议先备份再继续：`);
      for (const o of orphans.slice(0, 10)) console.log(`  ${o.table} ← ${o.parent}`);
    }
    console.log("文件还没变小：VACUUM 才还空间。");
    return removed;
  };

  report("压缩前", db);

  const writing = apply && pruneDays > 0;
  if (!writing && !doVacuum) {
    if (pruneDays > 0) pruneByRetention(pruneDays);
    console.log("\n（未改动。真删加 --apply；回收磁盘加 --vacuum；两者都要先完全退出 Laji，包括托盘）");
    process.exit(0);
  }

  // 先拿写锁确认没有别人在用：daemon 还开着时这一步就会失败，而不是把库改坏。
  db.exec("PRAGMA busy_timeout=3000");
  try {
    db.exec("BEGIN IMMEDIATE; COMMIT;");
  } catch (e) {
    console.error(`\n库被占用（Laji 还开着？）：${e.message}`);
    console.error("先完全退出 Laji（包括托盘）再跑一次。");
    process.exit(1);
  }

  if (writing) {
    pruneByRetention(pruneDays);
    report("删除后", db);
  }

  if (!doVacuum) {
    console.log("\n删除完成。空间还没还：加 --vacuum 再跑一次（会先备份）。");
    process.exit(0);
  }

  if (!skipBackup) {
    const backup = `${dbPath}.pre-vacuum-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    console.log(`\n备份到 ${backup} …`);
    copyFileSync(dbPath, backup);
    console.log(`备份完成：${gb(size(backup))}`);
  }

  console.log("\n检查点（把 -wal 并回主库）…");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  // 孤儿内容块先回收再 VACUUM：`checkpoint_blobs` 按 sha256 跨 checkpoint 共享，删会话只删
  // files / checkpoints，剩下的块没人引用却仍占着页 —— 不先删，VACUUM 就是白重写一遍整库。
  // 用 `NOT EXISTS` 而不是 `NOT IN`：`blob_sha` 可空（too_large 行），子查询里的 NULL 会让
  // `NOT IN` 整体变 NULL，一块都删不掉。
  const orphans = db
    .prepare(
      "DELETE FROM checkpoint_blobs WHERE NOT EXISTS (SELECT 1 FROM checkpoint_files f WHERE f.blob_sha = checkpoint_blobs.sha256)",
    )
    .run().changes;
  console.log(`回收无人引用的 checkpoint_blobs：${orphans} 块`);
  console.log("VACUUM（重写文件，10 GB 量级要几分钟）…");
  db.exec("VACUUM;");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

  report("压缩后", db);
} finally {
  db.close();
}
