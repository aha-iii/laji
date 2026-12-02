#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -uo pipefail

# Runs the unit suites touched by the session/timeline state work.
# Reports each package separately so a pre-existing failure in one package is
# not mistaken for a regression in another.

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
status=0

for pkg in packages/laji-client-core apps/desktop apps/vscode-extension; do
  echo "===== ${pkg}"
  (cd "${root}/${pkg}" && npx vitest run 2>&1 | grep -E 'FAIL|Test Files|Tests ')
  rc=${PIPESTATUS[0]:-0}
  [ "${rc}" -ne 0 ] && status=1
done

exit "${status}"
