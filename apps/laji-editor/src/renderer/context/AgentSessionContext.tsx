import { createContext, useContext, type ReactNode } from "react";

import { useAgentSession, type UseAgentSessionOptions } from "../hooks/useAgentSession";

export type AgentSessionContextValue = ReturnType<typeof useAgentSession>;

const AgentSessionContext = createContext<AgentSessionContextValue | null>(null);

export function AgentSessionProvider(props: UseAgentSessionOptions & { children: ReactNode }) {
  const { children, ...opts } = props;
  const session = useAgentSession(opts);
  return <AgentSessionContext.Provider value={session}>{children}</AgentSessionContext.Provider>;
}

export function useAgentSessionContext(): AgentSessionContextValue {
  const ctx = useContext(AgentSessionContext);
  if (!ctx) throw new Error("useAgentSessionContext must be used within AgentSessionProvider");
  return ctx;
}
