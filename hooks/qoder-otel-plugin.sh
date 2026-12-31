#!/usr/bin/env bash
# Legacy probe entry point. Never persist raw stdin or the host environment.
set -u
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node "$script_dir/../src/qoder-hook-wrapper.js" --timing-only || true
