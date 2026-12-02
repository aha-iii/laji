import { expertIconLetter, expertIconName } from "../subagent-expert-mark";
import { Icon } from "./Icon";

/**
 * Expert monogram slot: role glyph when the pack id has a mapping
 * (`EXPERT_GLYPHS` in subagent-expert-mark.ts), letter monogram otherwise.
 * The parent span keeps the hue background — only the inner mark swaps.
 */
export function ExpertMarkGlyph({ id, size = 11 }: { id: string; size?: number }) {
  const glyph = expertIconName(id);
  return glyph ? <Icon name={glyph} size={size} /> : <>{expertIconLetter(id)}</>;
}
