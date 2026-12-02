import type { UiMode } from "./model";

/** Map daemon `switch_mode` target strings onto Composer `UiMode`. */
export function uiModeFromSwitchTarget(mode: string): UiMode {
  switch (mode.trim().toLowerCase()) {
    case "plan":
      return "plan";
    case "ask":
      return "ask";
    case "readonly":
      return "readonly";
    case "debug":
      return "debug";
    default:
      return "auto";
  }
}
