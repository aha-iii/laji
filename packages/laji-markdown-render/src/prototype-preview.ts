import { createContext } from "react";

/** Supplied by hosts that serve workspace HTML in an isolated frame. */
export const PrototypePreviewContext = createContext<((path: string) => Promise<string | null>) | null>(null);
