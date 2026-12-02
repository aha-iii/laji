/** CSS class for in-progress timeline labels (Explore summary, planning next step, …). */
export function liveShimmerClass(live: boolean): string {
  return live ? "nv-live-shimmer-text" : "";
}
