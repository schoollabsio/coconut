package core

import (
	"os"
	"path/filepath"
	"strings"
)

// ---------------------------------------------------------------------------
// Agent naming → on-disk layout
//
// Agents are persistent, workspace-scoped identities; each owns a run of pi
// sessions:
//
//	<workspace>/.coconut/agents/<agent-slug>/sessions/<pi-timestamp>_<uuid>.jsonl
//
// The slug derives from the user-entered agent name ("Frontend Agent" →
// "frontend-agent"). Renames update the live session immediately (via pi's
// set_session_name), but the physical directory move is DEFERRED to the next
// sidecar launch: pi caches the session file's absolute path and may rewrite
// it during compaction, so moving it mid-session could split the transcript.
// ---------------------------------------------------------------------------

// Slugify maps a display name to a directory-safe slug: lowercase ASCII
// alphanumerics, everything else collapses to single dashes. Empty results
// fall back to "agent".
func Slugify(name string) string {
	name = strings.ToLower(strings.TrimSpace(name))
	var b strings.Builder
	lastDash := true // suppresses leading dashes
	for _, r := range name {
		switch {
		case r >= 'a' && r <= 'z' || r >= '0' && r <= '9':
			b.WriteRune(r)
			lastDash = false
		case !lastDash:
			b.WriteByte('-')
			lastDash = true
		}
	}
	s := strings.TrimSuffix(b.String(), "-")
	if s == "" {
		return "agent"
	}
	return s
}

// humanizeSlug renders a slug as a display name ("frontend-agent" →
// "Frontend Agent") for agents discovered on disk with no recorded name.
func humanizeSlug(slug string) string {
	parts := strings.Split(slug, "-")
	for i, p := range parts {
		if p != "" {
			parts[i] = strings.ToUpper(p[:1]) + p[1:]
		}
	}
	return strings.Join(parts, " ")
}

// agentDirFor returns the agent's root dir; sessionsDirFor its --session-dir.
func agentDirFor(workspace, slug string) string {
	return filepath.Join(workspace, ".coconut", "agents", slug)
}

func sessionsDirFor(workspace, slug string) string {
	return filepath.Join(agentDirFor(workspace, slug), "sessions")
}

// ensureAgentDir creates the agent's sessions dir and a .coconut/.gitignore
// that keeps transcripts out of accidental commits (the ignore file itself
// stays committable). Fail closed (issue #147): both the sessions dir and
// the .gitignore must resolve inside the resolved workspace, or the call
// returns a containment error and writes nothing outside it.
func ensureAgentDir(workspace, slug string) (string, error) {
	dir := sessionsDirFor(workspace, slug)
	ignore := filepath.Join(workspace, ".coconut", ".gitignore")
	if _, err := resolveContained(workspace, filepath.Dir(dir), false); err != nil {
		return "", err
	}
	if _, err := resolveContained(workspace, ignore, false); err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	// Post-create verification: the sessions dir that exists now must be a
	// real directory contained in the resolved workspace.
	if _, err := resolveContained(workspace, dir, true); err != nil {
		return "", err
	}
	if _, err := os.Stat(ignore); os.IsNotExist(err) {
		if err := os.WriteFile(ignore, []byte("*\n!.gitignore\n"), 0o644); err != nil {
			return "", err
		}
	}
	return dir, nil
}

// applyPendingRename performs a deferred agent-dir move at launch time
// (before pi starts, so no process holds the old path) and returns the
// agent's effective slug — the caller re-keys its map entry when it changes.
// LastSessionFile is rewritten to the new location. If the target dir
// already exists (another agent owns that slug) the move is cancelled: the
// display name still changes, but the directory stays put. Fail closed
// (issue #147): both agent dirs must resolve inside the resolved workspace
// and, when present, be real (non-symlink) directories — on any containment
// violation the move is cancelled and disk state is left untouched.
func applyPendingRename(workspace, slug string, a *agentState) string {
	if a.PendingSlug == "" || a.PendingSlug == slug {
		a.PendingSlug = ""
		return slug
	}
	newSlug := a.PendingSlug
	a.PendingSlug = ""
	oldDir := agentDirFor(workspace, slug)
	newDir := agentDirFor(workspace, newSlug)
	if _, err := resolveContained(workspace, oldDir, false); err != nil {
		return slug // containment violation: keep the old directory
	}
	if _, err := resolveContained(workspace, newDir, false); err != nil {
		return slug
	}
	oldIsRealDir := realDirAt(oldDir)
	newExists := pathExistsAt(newDir)
	switch {
	case !oldIsRealDir && !newExists:
		return newSlug // renamed before anything was written
	case oldIsRealDir && !newExists:
		if err := os.Rename(oldDir, newDir); err == nil {
			if a.LastSessionFile != "" {
				a.LastSessionFile = filepath.Join(newDir, "sessions", filepath.Base(a.LastSessionFile))
			}
			return newSlug
		}
	}
	return slug // collision or failed move: keep the old directory
}

// adoptLegacySessionFile moves a transcript that lives OUTSIDE the
// workspace's .coconut/agents tree (e.g. in the pre-workspace-storage global
// sessions dir) into the agent's sessions dir at launch time, before pi has
// it open. The source is intentionally outside the workspace (that is the
// point of adoption); the DESTINATION is the containment boundary
// (issue #147): the resolved destination parent must be a real directory
// inside the resolved workspace, and the source basename must never escape
// it. On any violation the move is cancelled and state is untouched.
func adoptLegacySessionFile(workspace, slug string, a *agentState) {
	if a.LastSessionFile == "" || !fileExists(a.LastSessionFile) {
		return
	}
	root := filepath.Join(workspace, ".coconut", "agents") + string(filepath.Separator)
	if strings.HasPrefix(a.LastSessionFile, root) {
		return // already inside the workspace
	}
	dst := filepath.Join(sessionsDirFor(workspace, slug), filepath.Base(a.LastSessionFile))
	if fileExists(dst) {
		return // name clash: leave the original where it is
	}
	if _, err := resolveContained(workspace, filepath.Dir(dst), true); err != nil {
		return // destination not contained: cancel the move
	}
	if err := os.Rename(a.LastSessionFile, dst); err == nil {
		a.LastSessionFile = dst
	}
}

// migrateLegacyLayout upgrades the pre-agents layout
// (.coconut/sessions/<slug>/*.jsonl) to .coconut/agents/<slug>/sessions/.
// Idempotent; collisions leave the legacy dir untouched.
//
// Fail closed (issue #147): the workspace root is resolved with
// EvalSymlinks, and .coconut, .coconut/sessions and .coconut/agents are
// Lstat'd — if any of them exists but is not a real directory (symlink,
// non-directory), migration is skipped ENTIRELY (no rename, no legacy-root
// removal) and the reason is returned as a typed ErrContainment error for
// the caller to surface to the user. Every source/destination is verified
// to resolve inside the resolved workspace before anything moves; legacy-root
// removal is preserved exactly as designed (only when genuinely empty after
// a fully-contained migration) and is never applied to a symlinked root.
func migrateLegacyLayout(workspace string) error {
	if workspace == "" {
		return nil
	}
	if _, err := os.Lstat(workspace); err != nil {
		return nil // workspace itself absent: nothing to migrate, silently
	}
	if _, err := resolveWorkspaceRoot(workspace); err != nil {
		return err
	}

	// Lstat the layout components: symlinks and non-directories block the
	// whole migration (a symlinked root is a breakage of the ownership
	// model, not a migration).
	coconutDir := filepath.Join(workspace, ".coconut")
	if info, err := os.Lstat(coconutDir); err == nil && !realDirInfo(info) {
		return containmentf(coconutDir, ".coconut exists but is not a real directory — refusing to migrate through it")
	}
	legacyRoot := filepath.Join(workspace, ".coconut", "sessions")
	info, err := os.Lstat(legacyRoot)
	if err != nil {
		return nil // no legacy layout: nothing to migrate, silently
	}
	if !realDirInfo(info) {
		return containmentf(legacyRoot, ".coconut/sessions exists but is not a real directory — refusing to migrate through it")
	}
	agentsDir := filepath.Join(workspace, ".coconut", "agents")
	if info, err := os.Lstat(agentsDir); err == nil && !realDirInfo(info) {
		return containmentf(agentsDir, ".coconut/agents exists but is not a real directory — refusing to migrate through it")
	}

	entries, err := os.ReadDir(legacyRoot)
	if err != nil {
		return nil // unreadable legacy root: nothing established, nothing moves
	}

	// Phase 1 — verify every planned move before touching anything: source
	// and destination must resolve inside the resolved workspace. A
	// destination that already exists as a real directory is a slug collision
	// (existing semantics: that entry stays put); a destination that exists
	// as anything else aborts the whole migration.
	type plannedMove struct{ src, dst string }
	var moves []plannedMove
	for _, e := range entries {
		if !e.IsDir() {
			continue // DirEntry.IsDir reports the entry's own type
		}
		src := filepath.Join(legacyRoot, e.Name())
		dst := sessionsDirFor(workspace, e.Name())
		if info, err := os.Lstat(dst); err == nil {
			if realDirInfo(info) {
				continue // collision: the legacy dir stays untouched
			}
			return containmentf(dst, "migration destination exists but is not a real directory")
		}
		if _, err := resolveContained(workspace, src, true); err != nil {
			return err
		}
		if _, err := resolveContained(workspace, dst, false); err != nil {
			return err
		}
		moves = append(moves, plannedMove{src: src, dst: dst})
	}

	// Phase 2 — perform the fully verified moves.
	for _, m := range moves {
		if err := os.MkdirAll(filepath.Dir(m.dst), 0o755); err != nil {
			return err
		}
		if err := os.Rename(m.src, m.dst); err != nil {
			return err
		}
	}

	// Remove the legacy root if fully migrated — never through a symlink.
	if info, err := os.Lstat(legacyRoot); err == nil && realDirInfo(info) {
		if rest, err := os.ReadDir(legacyRoot); err == nil && len(rest) == 0 {
			_ = os.Remove(legacyRoot)
		}
	}
	return nil
}

func dirExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}

// realDirInfo reports whether an Lstat result is a real (non-symlink)
// directory.
func realDirInfo(info os.FileInfo) bool {
	return info.IsDir() && info.Mode()&os.ModeSymlink == 0
}

// realDirAt reports whether p is a real (non-symlink) directory (Lstat —
// symlinks are NOT followed, unlike dirExists).
func realDirAt(p string) bool {
	info, err := os.Lstat(p)
	return err == nil && realDirInfo(info)
}

// pathExistsAt reports whether any filesystem entry exists at p
// (Lstat — a symlink counts as existing, so callers treat it as a collision).
func pathExistsAt(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}
