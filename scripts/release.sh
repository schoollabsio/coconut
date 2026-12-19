#!/usr/bin/env bash
# release.sh — manual, maintainer-run release entrypoint (issue #101).
#
# Produces a signed, versioned release artifact and publishes it via
# `gh release create`. The git tag is the single source of truth for the
# version: it stamps the binary (COCONUT_VERSION → ldflags -X main.version,
# see issue #100 / scripts/package.sh), names the artifacts, and names the
# GitHub release — so the released binary, the tag, and the release all agree
# on one version string.
#
# Usage:
#   scripts/release.sh <tag> [--notes-file <path>] [--draft]
#                       [--generate-key] [--branch <name>]
#
# Examples:
#   scripts/release.sh v0.3.0                       # annotated tag + auto notes
#   scripts/release.sh v0.3.0 --notes-file NOTES.md # curated notes
#   scripts/release.sh v0.3.0 --draft               # publish as draft for review
#
# Options:
#   <tag>              Release tag, shape vMAJOR.MINOR.PATCH (e.g. v0.3.0).
#                      No "v"-stripping: the tag verbatim is the version.
#   --notes-file <p>   Pass <p> to `gh release create --notes-file` instead of
#                      --generate-notes.
#   --draft            Create the GitHub release as a draft (opt-in; the
#                      default publishes as-is).
#   --generate-key     One-time, explicit minisign keypair generation. The
#                      script NEVER generates a key implicitly; without this
#                      flag a missing key is a hard error that prints the
#                      bootstrap command.
#   --branch <name>    Release-able branch override (default: main). HEAD must
#                      be on this branch, clean, when releasing.
#
# Minisign key handling (private key material lives OUTSIDE the repo —
# never commit it):
#   The private key is resolved from $MINISIGN_KEY, falling back to
#   ~/.config/minisign/coconut.key, and passed explicitly to minisign
#   (minisign has no standard env convention for the key path, so this
#   script enforces one). One-time bootstrap on a new signing machine:
#     minisign -G -p ~/.config/minisign/coconut.key
#   or `scripts/release.sh <tag> --generate-key` (same effect, opt-in).
#   After generation the script prints the public key from <key>.pub; the
#   maintainer pastes it into internal/update/public_key.go as
#   `const PublicKey = "..."` (a maintainer step — this script never creates
#   or modifies that file) and then re-runs the release. The script stops
#   right after generation, so a first release can never ship without the
#   public-key paste-in. See issues #101 and #102.
#
# Flow:
#   1. validate args, tag shape, clean tree, release-able branch
#   2. refuse if the GitHub release for <tag> already exists
#   3. resolve (or explicitly generate) the minisign key; never implicit
#   4. create/validate the annotated tag at the verified HEAD and ensure it
#      is pushed to origin (otherwise `gh release create --verify-tag` could
#      silently point the release at the wrong commit)
#   5. export COCONUT_VERSION=<tag> and run scripts/package.sh
#   6. ditto -c -k --keepParent bin/coconut.app dist/coconut-<tag>.zip
#   7. minisign -Sm dist/coconut-<tag>.zip (key via -p <path>) → .minisig
#   8. gh release create <tag> <zip> <minisig> --verify-tag ... (+ gh release view)
#
# Requires macOS with the wails3 package toolchain (bun, go, ditto, minisign,
# gh authenticated). This is deliberately manual: no GitHub Actions, no CI.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

RELEASE_BRANCH="main"
NOTES_FILE=""
DRAFT=0
GENERATE_KEY=0
TAG=""

die() {
  echo "release.sh: error: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
usage: scripts/release.sh <tag> [--notes-file <path>] [--draft] [--generate-key] [--branch <name>]

  <tag>              Release tag, shape vMAJOR.MINOR.PATCH (e.g. v0.3.0).
  --notes-file <p>   Use <p> as release notes instead of --generate-notes.
  --draft            Create the GitHub release as a draft (opt-in).
  --generate-key     One-time, explicit minisign keypair generation (never
                     implicit; a missing key is otherwise a hard error).
  --branch <name>    Release-able branch override (default: main).

The minisign private key lives OUTSIDE the repo: resolved from $MINISIGN_KEY,
falling back to ~/.config/minisign/coconut.key. Bootstrap once with:
  minisign -G -p ~/.config/minisign/coconut.key
See the header comment in this script for the full flow.
EOF
}

# ---------------------------------------------------------------------------
# 1. Argument parsing and tag shape
# ---------------------------------------------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    --notes-file)
      [ $# -ge 2 ] || die "--notes-file requires a path argument"
      NOTES_FILE="$2"
      shift 2
      ;;
    --draft)
      DRAFT=1
      shift
      ;;
    --generate-key)
      GENERATE_KEY=1
      shift
      ;;
    --branch)
      [ $# -ge 2 ] || die "--branch requires a branch-name argument"
      RELEASE_BRANCH="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --*)
      die "unknown option: $1 (see --help)"
      ;;
    *)
      [ -z "$TAG" ] || die "unexpected extra argument: $1 (only one <tag> is allowed)"
      TAG="$1"
      shift
      ;;
  esac
done

if [ -z "$TAG" ]; then
  echo "usage: scripts/release.sh <tag> [--notes-file <path>] [--draft] [--generate-key] [--branch <name>]" >&2
  echo "example: scripts/release.sh v0.3.0" >&2
  exit 2
fi

if ! printf '%s\n' "$TAG" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$'; then
  die "invalid tag shape: '$TAG' (expected vMAJOR.MINOR.PATCH, e.g. v0.3.0)"
fi

if [ -n "$NOTES_FILE" ] && [ ! -f "$NOTES_FILE" ]; then
  die "notes file not found: $NOTES_FILE"
fi

# ---------------------------------------------------------------------------
# 2. Clean tree + release-able branch
# ---------------------------------------------------------------------------
command -v git >/dev/null 2>&1 || die "git is required but not installed"
git rev-parse --git-dir >/dev/null 2>&1 || die "must be run from inside the coconut git repository"

if [ -n "$(git status --porcelain)" ]; then
  die "working tree is not clean — commit or stash your changes before releasing (git status --porcelain is non-empty)"
fi

CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$CURRENT_BRANCH" != "$RELEASE_BRANCH" ]; then
  die "HEAD is on branch '$CURRENT_BRANCH', not the release-able branch '$RELEASE_BRANCH' — check out '$RELEASE_BRANCH' (or pass --branch <name>)"
fi

# ---------------------------------------------------------------------------
# 3. Refuse to re-create an existing release (never overwrite)
# ---------------------------------------------------------------------------
command -v gh >/dev/null 2>&1 || die "gh CLI is required but not installed (and must be authenticated)"
if gh release view "$TAG" >/dev/null 2>&1; then
  die "GitHub release '$TAG' already exists — refusing to re-create it. If you really want to re-publish, delete it manually first: gh release delete $TAG --yes"
fi

# ---------------------------------------------------------------------------
# 4. Minisign key resolution (never implicit generation)
# ---------------------------------------------------------------------------
DEFAULT_KEY="$HOME/.config/minisign/coconut.key"
KEY_PATH="${MINISIGN_KEY:-$DEFAULT_KEY}"

if [ ! -f "$KEY_PATH" ]; then
  if [ "$GENERATE_KEY" -eq 1 ]; then
    mkdir -p "$(dirname "$KEY_PATH")"
    echo "generating a new minisign keypair at $KEY_PATH (opt-in via --generate-key)..."
    minisign -G -p "$KEY_PATH" || die "minisign key generation failed (is minisign installed?)"
    echo
    echo "keypair generated. PUBLIC KEY ($KEY_PATH.pub):"
    echo "---"
    cat "$KEY_PATH.pub"
    echo "---"
    echo
    echo "One-time maintainer step: paste the public key above into a new"
    echo "internal/update/public_key.go as an embedded Go constant:"
    echo "  const PublicKey = \"...\"   # paste the contents of $KEY_PATH.pub"
    echo "(This script intentionally does NOT create or modify that file.)"
    echo
    echo "Stopping here without releasing: complete the paste-in step above,"
    echo "then re-run this command to publish the release."
    exit 1
  else
    die "minisign private key not found at '$KEY_PATH'.
release.sh:   Generate it once with:
                minisign -G -p ~/.config/minisign/coconut.key
              (or re-run with --generate-key to let this script do it),
              or point MINISIGN_KEY at your key:
                MINISIGN_KEY=/path/to/key scripts/release.sh $TAG
              The private key lives OUTSIDE the repo — never commit it."
  fi
fi

command -v minisign >/dev/null 2>&1 || die "minisign is required but not installed (https://jedisct1.github.io/minisign/)"
[ -r "$KEY_PATH" ] || die "minisign private key is not readable: $KEY_PATH"

# ---------------------------------------------------------------------------
# 5. Tag: create at the verified HEAD or validate the existing one, and
#    make sure origin has it (gh release create --verify-tag requires the
#    tag to exist on the remote; otherwise it would auto-create it from the
#    default branch — potentially the wrong commit).
# ---------------------------------------------------------------------------
HEAD_COMMIT="$(git rev-parse HEAD)"

if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  TAG_COMMIT="$(git rev-parse "${TAG}^{commit}")"
  if [ "$TAG_COMMIT" != "$HEAD_COMMIT" ]; then
    die "tag '$TAG' already exists but points at $TAG_COMMIT, not HEAD ($HEAD_COMMIT) — refusing to release the wrong commit. Move or delete the tag, or release from the tagged commit."
  fi
  echo "tag '$TAG' already exists at HEAD ($HEAD_COMMIT)"
else
  git tag -a "$TAG" -m "coconut $TAG" || die "failed to create annotated tag '$TAG' at HEAD"
  echo "created annotated tag '$TAG' at HEAD ($HEAD_COMMIT)"
fi

# Ensure the tag is on origin (no-op if already pushed). Push before building
# so a long build cannot leave a locally-created tag unpushed.
REMOTE_TAG_REFS="$(git ls-remote --tags origin "refs/tags/$TAG" | grep -v '\^{}' || true)"
if [ -z "$REMOTE_TAG_REFS" ]; then
  git push origin "$TAG" || die "failed to push tag '$TAG' to origin — the release cannot be created with an unpushed tag"
  echo "pushed tag '$TAG' to origin"
else
  echo "tag '$TAG' already exists on origin"
fi

# ---------------------------------------------------------------------------
# 6. Build with the tag verbatim as the version stamp
# ---------------------------------------------------------------------------
export COCONUT_VERSION="$TAG"
echo "building with COCONUT_VERSION=$TAG ..."
bash "$ROOT/scripts/package.sh" || die "scripts/package.sh failed"

APP_BUNDLE="$ROOT/bin/coconut.app"
[ -d "$APP_BUNDLE" ] || die "expected app bundle not found after packaging: $APP_BUNDLE"

# ---------------------------------------------------------------------------
# 7. Zip (ditto keeps macOS metadata; --keepParent puts coconut.app at the
#    zip root so unzip yields coconut.app/) and sign
# ---------------------------------------------------------------------------
command -v ditto >/dev/null 2>&1 || die "ditto is required (macOS) but not installed"
mkdir -p "$ROOT/dist"
ZIP_PATH="$ROOT/dist/coconut-$TAG.zip"
rm -f "$ZIP_PATH" "$ZIP_PATH.minisig"
ditto -c -k --keepParent "$APP_BUNDLE" "$ZIP_PATH" || die "failed to create $ZIP_PATH"
echo "artifact: $ZIP_PATH"

# Sign with the private key path passed explicitly (-p): minisign has no
# standard env convention for it, so this script enforces $MINISIGN_KEY /
# ~/.config/minisign/coconut.key. NOTE: minisign's exact flags vary by
# version — verify the invocation below against your minisign --version at
# release time (issue #101 caveat).
minisign -Sm "$ZIP_PATH" -p "$KEY_PATH" || die "minisign signing failed for $ZIP_PATH"
[ -f "$ZIP_PATH.minisig" ] || die "expected signature file not produced: $ZIP_PATH.minisig"
echo "signature: $ZIP_PATH.minisig"

# ---------------------------------------------------------------------------
# 8. Publish via gh release create (never re-create an existing release;
#    guarded in step 3), then confirm with gh release view.
# ---------------------------------------------------------------------------
GH_ARGS=("$TAG" "$ZIP_PATH" "$ZIP_PATH.minisig" --verify-tag --title "$TAG")
if [ "$DRAFT" -eq 1 ]; then
  GH_ARGS+=(--draft)
fi
if [ -n "$NOTES_FILE" ]; then
  GH_ARGS+=(--notes-file "$NOTES_FILE")
else
  GH_ARGS+=(--generate-notes)
fi

gh release create "${GH_ARGS[@]}" || die "gh release create failed for '$TAG'"
echo "created GitHub release '$TAG'"

gh release view "$TAG" || die "gh release view failed for '$TAG' — release state unknown; check https://github.com/schoollabsio/coconut/releases"
echo
echo "release complete: $TAG"
echo "  zip:      dist/coconut-$TAG.zip"
echo "  minisig:  dist/coconut-$TAG.minisig"
echo "Reminder: the binary stamps version '$TAG' (app.version) and the"
echo "signature verifies against the public key embedded in internal/update/."