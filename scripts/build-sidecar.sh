#!/usr/bin/env bash
# build-sidecar.sh — compile pi into a single executable and stage its
# runtime assets into build/sidecar/. Also compiles the coconut-login
# helper (auth flows) next to the sidecar binary.
#
# PINNED VERSION: @earendil-works/pi-coding-agent 1.12.0 (exact, no range).
# The pin lives in the committed pi-pkg/package.json, and pi-pkg/package-lock.json
# locks that package's whole tree. That makes the bundled sidecar version a
# property of the repo rather than of the build machine: there is deliberately
# NO global-install fallback here, and no step that trusts a node_modules tree
# already on disk, so nothing can silently substitute a different version that
# happens to be lying around on the machine running this script. To move to
# another version, edit pi-pkg/package.json and re-run `npm install` in pi-pkg/
# to refresh the lockfile.
#
# Validated recipe (validated against pi 1.12.0; the reasoning below dates
# back to the 0.84.2 spike and still holds):
#   1. materialize the locked tree — `npm ci` in pi-pkg/ on EVERY default
#      build (an existing node_modules tree is never reused, stale or not),
#      then check the installed version against the committed lockfile — then
#      bun build --compile <pi-package-dir>/dist/bun/cli.js
#                            ← the BUN entry, not dist/cli.js
#
# Why the bun entry: pi lazy-loads its OAuth flow modules (auth/oauth/load.js)
# via runtime import() so bundlers don't follow them. In a compiled binary
# that import only resolves if the flows were registered first — which
# dist/bun/cli.js does (registerBunOAuthFlows). Compiling the node entry
# (dist/cli.js) instead leaves OAuth credentials in auth.json unusable in
# the binary (env-var API keys still work). Verified 2026-09: Copilot
# device-code login + authenticated request succeed only with the bun entry.
#   2. stage theme/, export-html/, assets/, package.json, README.md,
#      CHANGELOG.md next to the binary (pi resolves them via getPackageDir()
#      when running as a Bun binary)
#   3. compile the login helper: pi-login/helper.ts imports
#      @earendil-works/pi-coding-agent by name (self-reference), which only
#      resolves when the entry file sits INSIDE the package dir — so we copy
#      the whole source set in, compile, and clean up. The helper ALSO calls
#      registerBunOAuthFlows() (pi-ai /bun-oauth) — required in a compiled
#      binary so the lazy-loaded OAuth flows are embedded instead of
#      runtime-imported (helper.ts header has the full story).
#
# Usage:
#   scripts/build-sidecar.sh                   ← pinned 1.12.0 from pi-pkg/
#   scripts/build-sidecar.sh <pi-package-dir>  ← explicit override, for testing
#                                                a different version
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$ROOT/build/sidecar"
PI_PKG_DIR="$ROOT/pi-pkg"   # committed manifest + lockfile = the version pin
PI_NAME="@earendil-works/pi-coding-agent"

# Where to read pi from. A positional argument is an explicit override (use it
# to test a version other than the pinned one) and is used exactly as given.
# Otherwise pi-pkg/node_modules is the only source, and the tree is ALWAYS
# re-materialized from the committed lockfile: an existing node_modules tree is
# never trusted on its own, because it can hold any version — a tree left behind
# by a lockfile update, or one populated by some other tool. `npm ci` removes
# the tree and installs exactly what pi-pkg/package-lock.json names, and the
# version that lands is then checked against that lockfile.
if [[ -n "${1:-}" ]]; then
  PI_PKG="$1"
else
  echo "pi-pkg — installing the locked tree (npm ci in pi-pkg/)"
  (cd "$PI_PKG_DIR" && npm ci --no-audit --no-fund)
  PI_PKG="$PI_PKG_DIR/node_modules/$PI_NAME"
fi

if [[ ! -f "$PI_PKG/package.json" ]]; then
  echo "error: pi package has no manifest at $PI_PKG/package.json" >&2
  exit 1
fi
VERSION="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$PI_PKG/package.json")"

if [[ -z "${1:-}" ]]; then
  # Belt and braces: never bundle a tree that disagrees with the committed
  # lockfile. Catches a node_modules/ that npm ci did not (re)build from the
  # pin — a tree copied in by hand, a partial install, a manifest/lockfile
  # mismatch — instead of silently bundling some other pi version.
  LOCK_FILE="$PI_PKG_DIR/package-lock.json"
  if [[ ! -f "$LOCK_FILE" ]]; then
    echo "error: $LOCK_FILE is missing — the sidecar version is not pinned" >&2
    exit 1
  fi
  LOCKED_VERSION="$(python3 -c '
import json, sys
try:
    packages = json.load(open(sys.argv[1])).get("packages", {})
except Exception:
    packages = {}
print(packages.get("node_modules/" + sys.argv[2], {}).get("version", ""))
' "$LOCK_FILE" "$PI_NAME")"
  if [[ -z "$LOCKED_VERSION" || "$VERSION" != "$LOCKED_VERSION" ]]; then
    echo "error: pi-pkg/node_modules holds pi $VERSION, but" >&2
    echo "error: pi-pkg/package-lock.json pins ${LOCKED_VERSION:-<nothing>}" >&2
    echo "error: refusing to bundle an unpinned sidecar" >&2
    exit 1
  fi
fi

if [[ ! -f "$PI_PKG/dist/bun/cli.js" ]]; then
  echo "error: pi package not found at $PI_PKG" >&2
  exit 1
fi

echo "bundling pi $VERSION from $PI_PKG"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

bun build --compile "$PI_PKG/dist/bun/cli.js" --outfile "$OUT_DIR/coconut-pi"

# Runtime assets expected next to the binary (pi getPackageDir() convention).
cp -r "$PI_PKG/dist/modes/interactive/theme" "$OUT_DIR/theme"
[[ -d "$PI_PKG/dist/core/export-html" ]] && cp -r "$PI_PKG/dist/core/export-html" "$OUT_DIR/export-html"
[[ -d "$PI_PKG/dist/modes/interactive/assets" ]] && cp -r "$PI_PKG/dist/modes/interactive/assets" "$OUT_DIR/assets"
cp "$PI_PKG/package.json" "$OUT_DIR/package.json"
[[ -f "$PI_PKG/README.md" ]] && cp "$PI_PKG/README.md" "$OUT_DIR/README.md"
[[ -f "$PI_PKG/CHANGELOG.md" ]] && cp "$PI_PKG/CHANGELOG.md" "$OUT_DIR/CHANGELOG.md"

# Our extension travels with the sidecar. coconut.ts imports sibling modules
# (hashline.ts, bash-gating.ts, …) and pi loads the entry through jiti, which
# resolves relative imports — so EVERY sibling module must land next to the
# entry. Copy all of them (minus test/golden files); a missed import makes pi
# fail to load the extension and exit at launch (sidecar crash loop).
for f in "$ROOT"/pi-extension/*.ts; do
  name=$(basename "$f")
  [[ "$name" == *.test.ts || "$name" == hashline-golden.ts ]] && continue
  [[ "$name" == coconut.ts ]] && name=coconut-extension.ts
  cp "$f" "$OUT_DIR/$name"
done

# Login helper (coconut-login): headless driver for pi's auth flows.
# helper.ts imports its sibling modules (protocol.ts) by relative path and
# imports @earendil-works/pi-coding-agent by name (self-reference), which only
# resolves while the files sit INSIDE the pi package. Stage the whole set there,
# compile, and clean up on the way out — a missing sibling makes the compiled
# helper fail to load at launch, exactly like a missed pi-extension import.
HELPER_DIR="$PI_PKG/.coconut-login"
trap 'rm -rf "$HELPER_DIR"' EXIT
mkdir -p "$HELPER_DIR"
for f in "$ROOT"/pi-login/*.ts; do
  name=$(basename "$f")
  [[ "$name" == *.test.ts ]] && continue
  cp "$f" "$HELPER_DIR/$name"
done
bun build --compile "$HELPER_DIR/helper.ts" --outfile "$OUT_DIR/coconut-login"

echo "sidecar staged at $OUT_DIR"
ls -la "$OUT_DIR"
