#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Stable delivery-gate entrypoint for the existing end-to-end regression.
node e2e-blast-check.mjs
