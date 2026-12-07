// ffmpeg 的公共执行入口。
//
// 出片（raw 帧封装）、续拍（抽末帧、拼段）都要跑 ffmpeg，所以把「找 bin」和
// 「跑一次，失败把 stderr 带回来」这两件事单独放这里，别再各写一份。

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** 找 ffmpeg：显式配置 → 本机 MLX-Serve 自带的那一份 → PATH。 */
export function resolveFfmpeg(env: NodeJS.ProcessEnv): string | null {
  const explicit = (env.LAJI_FFMPEG ?? env.FFMPEG ?? "").trim();
  if (explicit !== "") return explicit;
  const bundled = path.join(homedir(), ".mlx-serve", "bin", "ffmpeg");
  if (existsSync(bundled)) return bundled;
  return "ffmpeg";
}

/**
 * 跑一次 ffmpeg：成功回 null，失败回 stderr（截到 4000 字）。
 *
 * 自带的那份 ffmpeg 把动态库放在自己旁边，得临时指回去，否则 dyld 直接报错。
 */
export function runFfmpeg(bin: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      env: bin.includes("/")
        ? { ...process.env, DYLD_LIBRARY_PATH: path.dirname(bin), LD_LIBRARY_PATH: path.dirname(bin) }
        : process.env,
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });
    child.on("error", (e) => resolve(e.message));
    child.on("close", (code) => resolve(code === 0 ? null : stderr.trim() || `ffmpeg 退出码 ${code}`));
  });
}
