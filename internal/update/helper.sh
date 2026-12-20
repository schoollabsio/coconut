#!/bin/bash
# coconut update helper — issue #102's pinned delivery: this file is
# go:embedded in internal/update, extracted into the staging dir at
# install time, and spawned detached (own session) as the very last step
# of update.install. argv: <pid> <target.app> <staged.app> <configDir>.
#
# It is the ONLY post-quit writer of the bundle:
#   - waits (bounded, <= 120 s) for the app PID to exit; if the PID is
#     still alive when the wait expires it exits NON-ZERO without
#     touching anything (a reused PID or a hung quit must never lead to
#     deleting a live bundle);
#   - refuses to rm/copy unverified paths;
#   - backs the target up (mv -> .bak), swaps, and RESTORES the backup
#     if the swap fails;
#   - owns and removes the whole staging dir (zip, signature, extracted
#     bundle, this script) post-quit.
set -u

PID="${1:?pid required}"
TARGET_APP="${2:?target app required}"
STAGED_BUNDLE="${3:?staged bundle required}"
CONFIG_DIR="${4:?config dir required}"

LOG_FILE="$CONFIG_DIR/update-helper.log"
log() { printf 'helper: %s\n' "$*" >>"$LOG_FILE" 2>/dev/null || true; }

# Refuse to touch unverified paths.
case "$TARGET_APP" in
  *.app) ;;
  *) log "refusing non-.app target: $TARGET_APP"; exit 1 ;;
esac
case "$STAGED_BUNDLE" in
  */coconut.app) ;;
  *) log "refusing unexpected staged bundle: $STAGED_BUNDLE"; exit 1 ;;
esac
if [ ! -x "$STAGED_BUNDLE/Contents/MacOS/coconut" ]; then
  log "staged bundle is incomplete"; exit 1
fi

# Bounded wait for the app to exit. If the PID is still alive when the
# bound expires (hung quit, or PID reuse after an abnormal exit) the
# helper aborts WITHOUT touching the bundle.
waited=0
while kill -0 "$PID" 2>/dev/null; do
  waited=$((waited + 1))
  if [ "$waited" -ge 120 ]; then
    log "app (pid $PID) still alive after ${waited}s; aborting — bundle untouched"
    exit 1
  fi
  sleep 1
done
sleep 1 # let the quit finish tearing down

STAGING_DIR=$(dirname "$STAGED_BUNDLE")
BACKUP_APP="$TARGET_APP.bak"

# Back the target up, then swap. A failed swap restores the backup so
# the user is never left with no bundle.
rm -rf "$BACKUP_APP"
if ! mv "$TARGET_APP" "$BACKUP_APP"; then
  log "cannot move target aside; aborting — bundle untouched"
  rm -rf "$STAGING_DIR"
  exit 1
fi
if ditto "$STAGED_BUNDLE" "$TARGET_APP" 2>/dev/null || cp -R "$STAGED_BUNDLE" "$TARGET_APP"; then
  rm -rf "$BACKUP_APP"
  open "$TARGET_APP" || log "relaunch failed"
  log "update complete $(date -u +%FT%TZ)"
else
  log "swap failed; restoring backup"
  rm -rf "$TARGET_APP"
  mv "$BACKUP_APP" "$TARGET_APP" || log "RESTORE FAILED — previous bundle is at $BACKUP_APP"
fi

# The helper owns the staging dir (downloaded zip, signature, extracted
# bundle, and this script) and removes it whole.
rm -rf "$STAGING_DIR"
