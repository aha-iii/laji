#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

if command -v ollama >/dev/null 2>&1 && ollama --version >/dev/null 2>&1; then
  echo "ollama already installed: $(ollama --version)"
  exit 0
fi

VER="$(curl -fsSL https://api.github.com/repos/ollama/ollama/releases/latest | sed -n 's/.*"tag_name": "\([^"]*\)".*/\1/p' | head -1)"
if [ -z "$VER" ]; then
  echo "failed to resolve latest ollama release" >&2
  exit 1
fi

echo "installing ollama ${VER}..."
curl -fL -o /tmp/ollama.tgz "https://github.com/ollama/ollama/releases/download/${VER}/ollama-linux-amd64.tgz"
sudo tar -xzf /tmp/ollama.tgz -C /usr/bin bin/ollama
ollama --version
