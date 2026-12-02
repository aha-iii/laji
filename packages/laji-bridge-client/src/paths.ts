// Absolute path validation for deep-link query parameters.

const ABSOLUTE_PATH = /^(\/[^\0]*|[a-zA-Z]:[\\/][^\0]*|\\\\[^\\][^\0]*)$/;

/** True for POSIX, Windows drive, or UNC paths. */
export function isAbsolutePath(p: string): boolean {
  const trimmed = p.trim();
  return trimmed !== "" && ABSOLUTE_PATH.test(trimmed);
}
