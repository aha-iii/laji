// Cross-component signal for git ref changes (checkout / merge / branch create or
// delete / rebase rewrite). The two surfaces that show refs — the Git tool window's
// tree+log and the topbar branch chip — live in different subtrees, so a window
// event keeps them in sync without threading state through App and the drawer.
//
// Dispatch only after a mutation actually succeeded, and never from a listener's
// own reload: that keeps the fan-out one hop deep (no ping-pong).

export const GIT_CHANGED_EVENT = "nd:git-changed";

/** Announce that refs may have moved; listeners reload their own view. */
export function notifyGitChanged(): void {
  window.dispatchEvent(new Event(GIT_CHANGED_EVENT));
}

/** Subscribe to ref changes. Returns the unsubscribe function. */
export function onGitChanged(handler: () => void): () => void {
  window.addEventListener(GIT_CHANGED_EVENT, handler);
  return () => window.removeEventListener(GIT_CHANGED_EVENT, handler);
}
