#!/usr/bin/env node
// 把形象包素材拉到 docs/prototypes/pet-assets/<pack>/ 下。
// 用法：node scripts/fetch-pet-assets.mjs
// 只在有外网的环境里跑；跑完把 pet-assets 一起提交（vendor），运行时不联网。
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const LIST = resolve(ROOT, 'docs/prototypes/pet-assets/packs.json');

const download = async (url) => {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} · ${url}`);
  return Buffer.from(await res.arrayBuffer());
};

let packs = [];
try {
  packs = JSON.parse(await readFile(LIST, 'utf8')).packs ?? [];
} catch (e) {
  console.error(`读不到 ${LIST}：${e.message}`);
  process.exit(1);
}

if (packs.length === 0) {
  console.log('packs.json 里还没有条目。先按 docs/pet-assets.md 填上 url / dest / sha256。');
  process.exit(0);
}

let failed = 0;
for (const pack of packs) {
  const dest = resolve(ROOT, pack.dest);
  if (!dest.startsWith(resolve(ROOT, 'docs/prototypes/pet-assets'))) {
    console.error(`✗ ${pack.id}：dest 必须落在 docs/prototypes/pet-assets 下，已跳过`);
    failed++;
    continue;
  }
  try {
    const buf = await download(pack.url);
    const sha = createHash('sha256').update(buf).digest('hex');
    if (pack.sha256 && pack.sha256 !== sha) {
      console.error(`✗ ${pack.id}：sha256 不匹配\n  期望 ${pack.sha256}\n  实际 ${sha}`);
      failed++;
      continue;
    }
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, buf);
    console.log(`✓ ${pack.id} → ${pack.dest}  ${(buf.length / 1024).toFixed(1)} KB  sha256=${sha.slice(0, 12)}…`);
  } catch (e) {
    console.error(`✗ ${pack.id}：${e.message}`);
    failed++;
  }
}

console.log(failed ? `\n${failed} 个包失败` : '\n全部完成');
process.exit(failed ? 1 : 0);
