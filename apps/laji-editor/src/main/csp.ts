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
  const connect = ["'self'"];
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
