#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

# Native deps for building Code OSS on Debian/Ubuntu WSL (see upstream wiki).

echo "==> installing VS Code build dependencies (requires sudo)"
sudo apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
  build-essential \
  g++ \
  python3 \
  libx11-dev \
  libxkbfile-dev \
  libsecret-1-dev \
  libkrb5-dev \
  libgbm-dev \
  libnss3-dev \
  libatk-bridge2.0-dev \
  libgtk-3-dev \
  libasound2-dev

echo "==> done"
