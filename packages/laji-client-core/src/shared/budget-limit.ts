/** Parse daemon tool output when a call was skipped due to budget exhaustion. */
export function parseBudgetLimitFromToolOutput(
  output: string,
): { used: number; max: number; limitKind: "tool" | "turn" | "wall" } | null {
  const tool = output.match(/tool call budget of (\d+) reached/);
  if (tool) {
    const max = Number(tool[1]);
    return { used: max, max, limitKind: "tool" };
  }
  const turn = output.match(/turn budget of (\d+) reached/);
  if (turn) {
    const max = Number(turn[1]);
    return { used: max, max, limitKind: "turn" };
  }
  const wall = output.match(/wall clock budget of (\d+)s reached/);
  if (wall) {
    const max = Number(wall[1]);
    return { used: max, max, limitKind: "wall" };
  }
  return null;
}
