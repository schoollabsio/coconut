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
#   script enforces one). One-time bootstrap on a new signing machine
#   (verified against Homebrew minisign 2.0.1: -G takes -s for the secret
#   and -p for the public key; -W skips the interactive password prompt):
#     minisign -G -s ~/.config/minisign/coconut.key -p ~/.config/minisign/coconut.key.pub -W
#     chmod 600 ~/.config/minisign/coconut.key
#     chmod 644 ~/.config/minisign/coconut.key.pub
#   This produces the layout the script resolves: secret coconut.key (0600),
#   public coconut.key.pub (0644). Omitting -s would silently write the
#   secret to the default ~/.minisign/minisign2.key instead — the wrong
#   layout. Or run `scripts/release.sh <tag> --generate-key` (same effect,
#   opt-in).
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
#      is on origin AND points at the same commit (otherwise `gh release
#      create --verify-tag` could silently point the release at the wrong
#      commit — --verify-tag checks existence, not identity)
#   5. export COCONUT_VERSION=<tag> and run scripts/package.sh
#   6. ditto -c -k --keepParent bin/coconut.app dist/coconut-<tag>.zip
#   7. minisign -S -m dist/coconut-<tag>.zip -s <seckey> -W -x
#      dist/coconut-<tag>.minisig → dist/coconut-<tag>.minisig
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
  minisign -G -s ~/.config/minisign/coconut.key -p ~/.config/minisign/coconut.key.pub -W
  chmod 600 ~/.config/minisign/coconut.key
  chmod 644 ~/.config/minisign/coconut.key.pub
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
# Fail closed up front: an unauthenticated gh would otherwise look like
# "release does not exist" below and the script would mutate state before
# `gh release create` fails.
gh auth status >/dev/null 2>&1 || die "gh is not authenticated — run 'gh auth login' before releasing (the re-release guard needs an authenticated gh to work)"
# Distinguish "release does not exist" (proceed) from other gh failures
# (network error, repo access problem, ...): anything not clearly a
# not-found is a hard error, so the guard fails closed.
if RELEASE_VIEW_OUT="$(gh release view "$TAG" 2>&1)"; then
  die "GitHub release '$TAG' already exists — refusing to re-create it. If you really want to re-publish, delete it manually first: gh release delete $TAG --yes"
elif ! printf '%s\n' "$RELEASE_VIEW_OUT" | grep -Eiq 'release not found|HTTP 404'; then
  die "'gh release view $TAG' failed unexpectedly — cannot confirm whether a release already exists; refusing to proceed. gh said: $RELEASE_VIEW_OUT"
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
    # -G takes -s for the SECRET key and -p for the PUBLIC key; -W skips the
    # password prompt (the key is generated password-less). Without -s the
    # secret would land at the default ~/.minisign/minisign2.key — the wrong
    # layout for this script.
    minisign -G -s "$KEY_PATH" -p "$KEY_PATH.pub" -W || die "minisign key generation failed (is minisign installed?)"
    chmod 600 "$KEY_PATH"
    chmod 644 "$KEY_PATH.pub"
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
                minisign -G -s ~/.config/minisign/coconut.key -p ~/.config/minisign/coconut.key.pub -W
              (or re-run with --generate-key to let this script do it),
              or point MINISIGN_KEY at your key:
                MINISIGN_KEY=/path/to/key scripts/release.sh $TAG
              The private key lives OUTSIDE the repo — never commit it."
  fi
fi

command -v minisign >/dev/null 2>&1 || die "minisign is required but not installed (https://jedisct1.github.io/minisign/)"
[ -r "$KEY_PATH" ] || die "minisign private key is not readable: $KEY_PATH"

# ---------------------------------------------------------------------------
# 5. Tag: create at the verified HEAD or validate the existing one, and make
#    sure origin has it at the verified HEAD (gh release create --verify-tag
#    requires the tag to exist on the remote — but it only checks EXISTENCE,
#    not identity — and would otherwise auto-create it from the default
#    branch at the wrong commit).
# ---------------------------------------------------------------------------
HEAD_COMMIT="$(git rev-parse HEAD)"

# Resolve a remote tag to its commit: prefer the peeled (^{}) line for
# annotated tags (that is the commit the tag object points at); fall back to
# the raw ref (lightweight tags have no peeled line). Note the trailing "*"
# in the pattern: ls-remote with an EXACT ref pattern omits the peeled ^{}
# line, while a wildcard pattern includes it. The awk filter below still
# matches only the exact refs (raw and peeled) for $TAG.
resolve_remote_tag_sha() {
  git ls-remote --tags origin "refs/tags/$TAG*" 2>/dev/null | awk -v t="$TAG" '
    $2 == "refs/tags/" t "^{}" { peeled = $1 }
    $2 == "refs/tags/" t      { raw = $1 }
    END { print (peeled != "" ? peeled : raw) }' || true
}

# 5a. Divergence guard, BEFORE any local mutation: if origin already has
#     the tag, it must point at the verified HEAD exactly. A diverged remote
#     tag would make `gh release create --verify-tag` publish a release at
#     the remote tag's commit while the artifacts are built from local HEAD —
#     breaking the binary/tag/release agreement invariant.
REMOTE_TAG_SHA="$(resolve_remote_tag_sha)"
if [ -n "$REMOTE_TAG_SHA" ] && [ "$REMOTE_TAG_SHA" != "$HEAD_COMMIT" ]; then
  die "tag '$TAG' already exists on origin but points at $REMOTE_TAG_SHA, not HEAD ($HEAD_COMMIT) — refusing to release: the GitHub release would point at the remote tag's commit while the artifacts are built from HEAD. Resolve the divergence first (release from the remote-tagged commit, or delete/move the remote tag if you own it: git push origin :refs/tags/$TAG)."
fi

# 5b. Local tag: create at the verified HEAD, or validate the existing one.
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  TAG_COMMIT="$(git rev-parse "${TAG}^{commit}")"
  if [ "$TAG_COMMIT" != "$HEAD_COMMIT" ]; then
    die "tag '$TAG' already exists but points at $TAG_COMMIT, not HEAD ($HEAD_COMMIT) — refusing to release the wrong commit. Move or delete the tag, or release from the tagged commit."
  fi
  echo "tag '$TAG' already exists locally at HEAD ($HEAD_COMMIT)"
else
  git tag -a "$TAG" -m "coconut $TAG" || die "failed to create annotated tag '$TAG' at HEAD"
  echo "created annotated tag '$TAG' at HEAD ($HEAD_COMMIT)"
fi

# 5c. Ensure origin has the tag at the verified HEAD. Push before building so
#     a long build cannot leave a locally-created tag unpushed; re-resolve
#     after the push to confirm it landed on the right commit.
if [ -z "$REMOTE_TAG_SHA" ]; then
  git push origin "$TAG" || die "failed to push tag '$TAG' to origin — the release cannot be created with an unpushed tag"
  echo "pushed tag '$TAG' to origin"
  REMOTE_TAG_SHA="$(resolve_remote_tag_sha)"
fi
if [ "$REMOTE_TAG_SHA" != "$HEAD_COMMIT" ]; then
  die "tag '$TAG' on origin points at '${REMOTE_TAG_SHA:-<unresolvable>}', not HEAD ($HEAD_COMMIT) — refusing to release against a diverged remote tag"
fi
echo "tag '$TAG' confirmed on origin at HEAD ($HEAD_COMMIT)"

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

# Sign with the secret key path passed explicitly (-s): minisign has no
# standard env convention for it, so this script enforces $MINISIGN_KEY /
# ~/.config/minisign/coconut.key. The invocation is pinned against the
# installed CLI (Homebrew minisign 2.0.1): -S sign, -m message, -s secret
# key, -W no password prompt (the key is generated password-less), -x the
# explicit signature path. The -x flag pins the signature filename to
# <zip>.minisig (the installed CLI would otherwise default to <zip>.minisig2);
# the updater (internal/update/update.go selectAssets) accepts either name,
# but this script keeps the contract uniform on .minisig. See issue #156.
minisign -S -m "$ZIP_PATH" -s "$KEY_PATH" -W -x "$ZIP_PATH.minisig" || die "minisign signing failed for $ZIP_PATH"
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
