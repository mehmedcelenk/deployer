#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  echo "Hata: Node.js (>=18) gerekli. https://nodejs.org" >&2
  exit 1
fi

npm install -g github:mehmedcelenk/deployer
echo ""
echo "✓ deployer kuruldu! Başlamak için: deployer login"
