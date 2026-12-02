// Agent deep links (`laji-agent://`). Legacy `laji://` still accepted by the parser.

import { AGENT_SCHEME } from "@laji/bridge-client/schemes";
import {
  agentDeepLinkFromArgv,
  buildAgentFocusUrl,
  buildAgentOpenUrl,
  buildAgentPluginUrl,
  parseAgentDeepLink,
} from "@laji/bridge-client/agent";

export type { AgentDeepLink as DeepLink } from "@laji/bridge-client/agent";

/** Registered scheme for this app (`electron-builder` protocols + setAsDefaultProtocolClient). */
export const DEEP_LINK_SCHEME = AGENT_SCHEME;

export const deepLinkFromArgv = agentDeepLinkFromArgv;
export const parseDeepLink = parseAgentDeepLink;

export {
  buildAgentFocusUrl,
  buildAgentOpenUrl,
  buildAgentPluginUrl,
};
