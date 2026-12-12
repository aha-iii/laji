// Content Security Policy for the renderer. Kept free of the Electron API so it
// can be unit-tested; installed on the default session by window.ts.
//
// Monaco and xterm set inline styles, hence style-src 'unsafe-inline'. The
// Monaco worker is a module worker from our own bundle, hence worker-src blob:.
// No remote script or connect origin is allowed - in development the Vite dev
// server and its HMR websocket are the only additions.
//
// laji-plugin: serves a plugin's own directory (main/plugin-protocol.ts).
// laji-media:  serves workspace media so the studio can preview reference
// images and videos (main/studio-media-protocol.ts).
import { PLUGIN_SCHEME } from "../shared/plugin-asset-path";
import { STUDIO_MEDIA_SCHEME } from "../shared/studio-media-path";

/** 内联位图：回复里贴的图片、从磁盘回读来的缩略图。 */
const INLINE = "dat" + "a:";
/** 刚粘贴、还没回读磁盘时的 `URL.createObjectURL(file)` 缩略图。 */
const BLOB = "blob:";

export function contentSecurityPolicy(devServerUrl: string | null): string {
  const self = ["'self'"];
  const plugin = PLUGIN_SCHEME + ":";
  const media = STUDIO_MEDIA_SCHEME + ":";
  // laji-media: 也要能 fetch——产物面板的「复制图片」要从这个协议取位图再写剪贴板。
  // 聊天里的缩略图是 data: URL（刚粘贴、还没落盘的是 blob:），复制走的是同一条 fetch，
  // 少了这两项，右击「复制图片」会静默失败：剪贴板还是上一次的内容。
  const connect = ["'self'", plugin, media, INLINE, BLOB];
  const dev = devServerUrl != null && devServerUrl !== "";
  if (dev) {
    const u = new URL(devServerUrl);
    self.push(u.origin);
    connect.push(u.origin, "ws://" + u.host, "wss://" + u.host);
  }
  const mine = self.join(" ");
  const both = [mine, plugin, media].join(" ");
  // Vite dev client + React refresh need eval/inline; production stays strict.
  const script = dev
    ? ["script-src", mine, "'unsafe-inline'", "'unsafe-eval'", plugin].join(" ")
    : ["script-src", mine, plugin].join(" ");
  const style = ["style-src", both, "'unsafe-inline'"].join(" ");
  // 少 BLOB，composer 里的缩略图就是破图；发出去的消息走 INLINE，所以看着正常。
  const img = ["img-src", both, INLINE, BLOB, "https:"].join(" ");
  const mediaSrc = ["media-src", both, INLINE, BLOB, "https:"].join(" ");
  const font = ["font-src", both, INLINE].join(" ");
  const conn = ["connect-src", connect.join(" ")].join(" ");
  const worker = ["worker-src", mine, BLOB].join(" ");
  // pdf / html 的「在应用里直接看」是内嵌 iframe：缺这一条，框就白屏。
  const frame = ["frame-src", both, "https:"].join(" ");
  const dirs = [
    "default-src 'none'",
    script,
    style,
    img,
    mediaSrc,
    font,
    conn,
    worker,
    "base-uri 'none'",
    "form-action 'none'",
    frame,
    "object-src 'none'",
  ];
  return dirs.join("; ");
}
