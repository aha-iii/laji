import { createContext, useContext, type ReactNode } from "react";

import type { WorkbenchDesktopEvent } from "./types";

export interface WorkbenchHost {
  invoke(method: string, params: Record<string, unknown>): Promise<unknown>;
  onDesktopEvent(handler: (ev: WorkbenchDesktopEvent) => void): () => void;
  t(key: string, params?: Record<string, string | number>): string;
}

const WorkbenchHostContext = createContext<WorkbenchHost | null>(null);

export function WorkbenchHostProvider({ host, children }: { host: WorkbenchHost; children: ReactNode }) {
  return <WorkbenchHostContext.Provider value={host}>{children}</WorkbenchHostContext.Provider>;
}

export function useWorkbenchHost(): WorkbenchHost {
  const host = useContext(WorkbenchHostContext);
  if (!host) throw new Error("WorkbenchHostProvider missing");
  return host;
}
