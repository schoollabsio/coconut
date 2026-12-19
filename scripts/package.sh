#!/usr/bin/env bash
# package.sh — produce a self-contained macOS coconut.app via wails3 package.
# wails3 package handles: sidecar build, frontend build, go build,
# app bundle creation, sidecar copy, and ad-hoc codesign.
#
# Version stamping (issue #100, docs/plans/update-feature-plan.md §4):
#   VERSION = git describe --tags --always --dirty, computed at package time
#   and passed to the go build via COCONUT_VERSION → ldflags
#   -X main.version=<VERSION> (build/darwin/Taskfile.yml). Formats:
#     - on a tag:          the tag itself, e.g. "v0.2.0"
#     - untagged (dev):    "<hash>[-dirty]-dev", e.g. "6e88d6b-dev" — the
#                          -dev marker marks it as NOT a tagged release
#     - git unavailable:   "dev-unknown" (never empty)
#
#   Release builds (issue #101): scripts/release.sh exports
#   COCONUT_VERSION=<tag> before invoking this script; when it is already
#   set, the tag verbatim is honored (no git-describe derivation, no -dev
#   suffix) so the release binary, tag, and GitHub release agree on one
#   version string.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/go/bin:$PATH"

cd "$ROOT"

# Compute the stamped version. Graceful fallbacks — never empty:
# no git repo / no git binary → "dev-unknown"; HEAD not exactly on a tag →
# append "-dev" so untagged builds are unmistakable as dev builds (the repo
# has no tags yet, so `git describe` currently prints a bare hash).
# A pre-set COCONUT_VERSION (release builds, see scripts/release.sh) is
# honored verbatim — skip the derivation entirely.
if [ -n "${COCONUT_VERSION:-}" ]; then
  VERSION="$COCONUT_VERSION"
else
  VERSION="$(git describe --tags --always --dirty 2>/dev/null || true)"
  if [ -z "$VERSION" ]; then
    VERSION="dev-unknown"
  elif ! git describe --tags --exact-match >/dev/null 2>&1; then
    VERSION="${VERSION}-dev"
  fi
fi

export COCONUT_VERSION="$VERSION"
echo "stamping version: $VERSION"

wails3 package

echo "packaged: $ROOT/bin/coconut.app (sidecar embedded, version $COCONUT_VERSION)"