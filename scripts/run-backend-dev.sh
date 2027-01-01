#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ -f "$project_root/.env" ]]; then
  set -a
  # Load the same root-level environment file used by the local Compose setup.
  source "$project_root/.env"
  set +a
fi

cd "$project_root/backend"
exec npm run start:dev
