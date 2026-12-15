#!/usr/bin/env bash
# Write SearXNG's settings.yml for the web_search tool: JSON output on, rate
# limiter off (it listens on 127.0.0.1 only), a fresh secret key made here.
# Never prints the key. Leaves an existing settings.yml alone unless --force.
# Adapted from Fraymus Ultimate install/searxng/setup_searxng.sh (Apache-2.0,
# Copyright 2026 Vaughn Scott; derived from Project NOMAD).
set -euo pipefail
DIR="${OMNI_SEARXNG_DIR:-$(dirname "$0")/../data/searxng}"
FILE="$DIR/settings.yml"
if [[ -f "$FILE" && "${1:-}" != "--force" ]]; then
  echo "settings.yml already exists at $FILE (use --force to replace it)"
  exit 0
fi
mkdir -p "$DIR"
umask 077
KEY="$(openssl rand -hex 32)"
cat > "$FILE.tmp" <<YAML
use_default_settings: true
general:
  instance_name: "Omni Fraymus search"
  enable_metrics: false
server:
  secret_key: "$KEY"
  limiter: false
  public_instance: false
  image_proxy: false
search:
  safe_search: 1
  formats:
    - html
    - json
outgoing:
  request_timeout: 4.0
  max_request_timeout: 8.0
YAML
unset KEY
mv "$FILE.tmp" "$FILE"
# SearXNG runs as uid 977 inside its image
chown 977:977 "$DIR" "$FILE" 2>/dev/null || true
chmod 700 "$DIR"
chmod 600 "$FILE"
echo "wrote $FILE (secret key generated locally, not shown)"
