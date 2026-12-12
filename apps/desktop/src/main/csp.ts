// Content Security Policy for the renderer. Kept free of the Electron API so it
// can be unit-tested; installed on the default session by window.ts.
//
// Monaco and xterm set inline styles, hence `style-src 'unsafe-inline'`; the
// Monaco editor worker is a module worker from our own bundle, hence
// `worker-src 'self' blob:`. No remote script or connect origin is allowed —
// in development the Vite dev server and its HMR websocket are the only
// additions.

export function contentSecurityPolicy(devServerUrl: string | null): string {
  const self = ["'self'"];
  // 聊天缩略图是 data: URL，刚粘贴的是 blob:；「复制图片」在渲染层 fetch 它再写剪贴板。
  // connect-src 不放开这两项，fetch 被策略拦成 Failed to fetch，剪贴板停在旧内容上。
  const connect = ["'self'", "data:", "blob:"];
  const dev = devServerUrl != null && devServerUrl !== "";
  if (dev) {
    const u = new URL(devServerUrl);
    self.push(u.origin);
    connect.push(u.origin, `ws://${u.host}`, `wss://${u.host}`);
  }
  // Vite dev client + React refresh need eval/inline; production stays strict.
  const scriptSrc = dev
    ? [`script-src ${self.join(" ")} 'unsafe-inline' 'unsafe-eval'`]
    : [`script-src ${self.join(" ")}`];
  return [
    "default-src 'none'",
    ...scriptSrc,
    `style-src ${self.join(" ")} 'unsafe-inline'`,
    `img-src ${self.join(" ")} data: blob: https:`,
    `media-src ${self.join(" ")} data: blob: https:`,
    `font-src ${self.join(" ")} data:`,
    `connect-src ${connect.join(" ")}`,
    `worker-src ${self.join(" ")} blob:`,
    "base-uri 'none'",
    "form-action 'none'",
    `frame-src ${self.join(" ")} https:`,
    "object-src 'none'",
  ].join("; ");
}
