#!/usr/bin/env bash
set -euo pipefail

: "${FLYWAY_URL:?Missing FLYWAY_URL}" "${FLYWAY_USER:?Missing FLYWAY_USER}" "${FLYWAY_PASSWORD:?Missing FLYWAY_PASSWORD}"

# Flyway OSS 13.9.0, Linux amd64. Mount only migration inputs.
docker run --rm --network host \
  -e FLYWAY_URL -e FLYWAY_USER -e FLYWAY_PASSWORD \
  -v "$PWD/db/migrations:/workspace/db/migrations:ro" \
  -v "$PWD/flyway.toml:/workspace/flyway.toml:ro" \
  -w /workspace \
  flyway/flyway@sha256:6ceae4e1b3558a95209b1ec31a0c6f7dc26e91d84075945d2279a44c3701c056 \
  -configFiles=/workspace/flyway.toml migrate validate
