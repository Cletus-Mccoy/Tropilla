#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Builds the container image and scans it for known vulnerabilities (Trivy; HIGH and CRITICAL fail the run).
# Without Docker or Trivy it says so and exits 0, unless REQUIRE_SCAN=1 (CI on a runner that must have them).
set -eu
cd "$(dirname "$0")/.."
skip() { echo "scan: SKIPPED: $1"; [ "${REQUIRE_SCAN:-0}" = "1" ] && exit 1; exit 0; }
command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 || skip "Docker is not available"
docker build -q -t tropilla:scan .
if command -v trivy >/dev/null 2>&1; then
  trivy image --exit-code 1 --severity HIGH,CRITICAL --ignore-unfixed --no-progress tropilla:scan
else
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy:0.76.2@sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb image --exit-code 1 --severity HIGH,CRITICAL --ignore-unfixed --no-progress tropilla:scan || {
    rc=$?; [ "$rc" = "1" ] && exit 1; skip "Trivy could not run (exit $rc)"; }
fi
echo "scan: ok"
