import type { DesktopSettings } from "../shared/settings";
import { applyTypographyVars } from "../shared/typography";

export function applyTypography(settings: DesktopSettings): void {
  applyTypographyVars(document.documentElement, settings);
}
