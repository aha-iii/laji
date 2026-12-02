import { RichContentRegistry } from "./registry";
import { builtinHandlers } from "./handlers";

/** Default registry with all built-in preview handlers registered. */
export function createDefaultRegistry(): RichContentRegistry {
  const registry = new RichContentRegistry();
  for (const handler of builtinHandlers) {
    registry.register(handler);
  }
  return registry;
}

export const defaultRichContentRegistry = createDefaultRegistry();
