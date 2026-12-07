// Shape of `window.nerve` exposed by the preload script. Kept in a separate
// module so the renderer's TypeScript project can import the type without
// pulling in the `electron` module.

import type {
  DesktopEvent,
  InvokeMethod,
  InvokeParams,
  InvokeResult,
  PlatformName,
} from "../shared/desktop-messages";

export interface NerveBridge {
  invoke<M extends InvokeMethod>(method: M, params: InvokeParams<M>): Promise<InvokeResult<M>>;
  onDesktopEvent(handler: (ev: DesktopEvent) => void): () => void;
  platform: PlatformName;
}

declare global {
  interface Window {
    nerve: NerveBridge;
  }
}
