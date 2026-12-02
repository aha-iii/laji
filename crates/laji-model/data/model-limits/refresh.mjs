// 一键刷新内置表：下载 -> 抽取 -> 生成精选表与总览
// 用法: node refresh.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const RAW = path.join(here, 'litellm_raw.json');

// 多源回退：直连优先，被墙则走 jsdelivr CDN 镜像
const SOURCES = [
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
  'https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
  'https://gcore.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
  'https://fastly.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
];

async function download() {
  // 用 Node 内置 fetch，绕开 Windows 上 spawnSync(curl) 的 EBUSY
  for (const url of SOURCES) {
    try {
      const ctl = AbortSignal.timeout(90_000);
      const res = await fetch(url, { signal: ctl, redirect: 'follow' });
      if (!res.ok) { console.log(`✗ HTTP ${res.status}  <- ${url}`); continue; }
      const text = await res.text();
      if (text.length < 100_000) { console.log(`✗ 体积异常 ${text.length} B  <- ${url}`); continue; }
      JSON.parse(text);                       // 必须是合法 JSON 才落盘，避免写坏表
      fs.writeFileSync(RAW, text);
      console.log(`✓ fetched ${(text.length / 1048576).toFixed(2)} MB  <- ${url}`);
      return url;
    } catch (e) {
      console.log(`✗ ${String(e.message).split('\n')[0]}  <- ${url}`);
    }
  }
  throw new Error('所有数据源都不可达；保留现有表不覆盖。');
}

const src = await download();
const node = process.execPath;
execFileSync(node, [path.join(here, 'build-table.mjs'), RAW, path.join(here, 'model-output-limits.json')], { stdio: 'inherit', cwd: here });
execFileSync(node, [path.join(here, 'gen-artifacts.mjs')], { stdio: 'inherit', cwd: here });

// 记录本次刷新来源，便于审计
const t = JSON.parse(fs.readFileSync(path.join(here, 'model-output-limits.json'), 'utf8'));
t.meta.source_url = src;
fs.writeFileSync(path.join(here, 'model-output-limits.json'), JSON.stringify(t, null, 2));
console.log(`\n刷新完成 · ${t.meta.as_of} · ${t.meta.counts.providers} providers / ${t.meta.counts.models} models`);
