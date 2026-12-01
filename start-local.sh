#!/usr/bin/env bash
# Run Print Hub locally. Data is stored in ./data (separate from your Render data).
# Optional: put settings in a .env file (see .env.example) to test email alerts.
cd "$(dirname "$0")"
[ -f .env ] && set -a && . ./.env && set +a
ADMIN_PASSWORD="${ADMIN_PASSWORD:-localdev}" PORT="${PORT:-8080}" node server.js
