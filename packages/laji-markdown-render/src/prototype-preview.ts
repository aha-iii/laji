import { createContext } from "react";

/** Supplied by hosts that serve workspace HTML in an isolated frame. */
export const PrototypePreviewContext = createContext<((path: string) => Promise<string | null>) | null>(null);

export interface PrototypeActionPayload {
  path: string;
  prompt?: string;
  event?: string;
  payload?: unknown;
}

/** Optional host handler for interactive `laji:prototype-action` messages posted by prototype iframes. */
export const PrototypeActionContext = createContext<((action: PrototypeActionPayload) => void) | null>(null);
