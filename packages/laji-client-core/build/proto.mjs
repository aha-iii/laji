// Shared build step for every client: copy the gRPC contract (`Nerve-agent/proto`)
// into a consumer's output directory. The clients load `.proto` files at runtime
// with `@grpc/proto-loader` (see src/daemon/client.ts), so each packaged artifact
// (.vsix, asar) must carry its own copy and never read the repository.
//
// Used as a module (`import { copyProtoTo } from "@laji/client-core/build/proto"`)
// by the consumers' build scripts, or standalone:
//   node build/proto.mjs <destination directory>

import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** Contract source of truth: `Nerve-agent/proto` (packages/laji-client-core/build → up three levels). */
export const PROTO_SOURCE_DIR = resolve(here, "../../../proto");

/**
 * Replace `destDir` with a copy of the contract. Rust sources and build output
 * that may sit next to the `.proto` files are excluded so the copy contains the
 * contract only. Throws when the source directory is missing (a build must fail
 * loudly rather than ship an app that cannot reach the daemon).
 */
export function copyProtoTo(destDir) {
  if (!existsSync(PROTO_SOURCE_DIR)) {
    throw new Error(`proto directory not found: ${PROTO_SOURCE_DIR}`);
  }
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  cpSync(PROTO_SOURCE_DIR, destDir, {
    recursive: true,
    filter: (src) => !src.endsWith(".rs") && !/[/\\]target[/\\]/.test(src),
  });
  return destDir;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(here, "proto.mjs")) {
  const dest = process.argv[2];
  if (!dest) {
    process.stderr.write("usage: node build/proto.mjs <destination directory>\n");
    process.exit(2);
  }
  copyProtoTo(resolve(dest));
  process.stdout.write(`copied ${PROTO_SOURCE_DIR} -> ${resolve(dest)}\n`);
}
