package core

import (
	"fmt"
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
// stays committable).
func ensureAgentDir(workspace, slug string) (string, error) {
	dir := sessionsDirFor(workspace, slug)
	ignore := filepath.Join(workspace, ".coconut", ".gitignore")
	// Fail closed (#147): both write destinations must resolve inside the
	// resolved workspace — no symlinked ancestor — before anything is
	// created or written.
	if _, err := resolveContained(workspace, dir); err != nil {
		return "", err
	}
	if _, err := resolveContained(workspace, ignore); err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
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
// display name still changes, but the directory stays put.
func applyPendingRename(workspace, slug string, a *agentState) string {
	if a.PendingSlug == "" || a.PendingSlug == slug {
		a.PendingSlug = ""
		return slug
	}
	newSlug := a.PendingSlug
	a.PendingSlug = ""
	oldDir := agentDirFor(workspace, slug)
	newDir := agentDirFor(workspace, newSlug)
	// Fail closed (#147): both agent dirs must resolve inside the resolved
	// workspace with no symlinked ancestor. On any escape the move is
	// cancelled — same semantics as a collision: the directory stays put.
	if _, err := resolveContained(workspace, oldDir); err != nil {
		return slug
	}
	if _, err := resolveContained(workspace, newDir); err != nil {
		return slug
	}
	switch {
	case !dirExists(oldDir) && !dirExists(newDir):
		return newSlug // renamed before anything was written
	case dirExists(oldDir) && !dirExists(newDir):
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
// it open.
func adoptLegacySessionFile(workspace, slug string, a *agentState) {
	if a.LastSessionFile == "" || !fileExists(a.LastSessionFile) {
		return
	}
	root := filepath.Join(workspace, ".coconut", "agents") + string(filepath.Separator)
	if strings.HasPrefix(a.LastSessionFile, root) {
		return // already inside the workspace
	}
	base := filepath.Base(a.LastSessionFile)
	if base == "." || base == ".." {
		return // the source basename must never let the destination escape
	}
	dst := filepath.Join(sessionsDirFor(workspace, slug), base)
	// Fail closed (#147): the destination is the containment boundary — an
	// outside SOURCE is by design, but the destination must resolve inside
	// the resolved workspace or the move is cancelled and state untouched.
	if _, err := resolveContained(workspace, dst); err != nil {
		return
	}
	if fileExists(dst) {
		return // name clash: leave the original where it is
	}
	if err := os.Rename(a.LastSessionFile, dst); err == nil {
		a.LastSessionFile = dst
	}
}

// migrateLegacyLayout upgrades the pre-agents layout
// (.coconut/sessions/<slug>/*.jsonl) to .coconut/agents/<slug>/sessions/.
// Idempotent; collisions leave the legacy dir untouched.
//
// Fail closed (#147): .coconut, .coconut/sessions and .coconut/agents must
// all be real (non-symlink) directories inside the resolved workspace, or the
// WHOLE migration is skipped — no rename, no legacy-root removal — and the
// returned error lets the caller surface the skip to the user. Every entry's
// source and destination is additionally verified to resolve inside the
// resolved workspace; no entry is renamed if either end escapes.
func migrateLegacyLayout(workspace string) error {
	coconutDir := filepath.Join(workspace, ".coconut")
	legacyRoot := filepath.Join(coconutDir, "sessions")
	agentsRoot := filepath.Join(coconutDir, "agents")

	// Structural check: every migration component must Lstat as a real
	// directory. Missing .coconut / legacy root means there is nothing to
	// migrate (pre-fix semantics: a silent no-op); a missing agents root is
	// created by the migration itself, as before.
	for _, dir := range []struct {
		path     string
		optional bool // absent-on-disk is fine
	}{
		{coconutDir, false},
		{legacyRoot, false},
		{agentsRoot, true},
	} {
		fi, err := os.Lstat(dir.path)
		if os.IsNotExist(err) {
			if dir.optional {
				continue
			}
			return nil
		}
		if err != nil {
			return fmt.Errorf("migration: lstat %s: %w", dir.path, err)
		}
		if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
			return &ContainmentError{Path: dir.path, Reason: "symlinked or non-directory component"}
		}
	}

	entries, err := os.ReadDir(legacyRoot)
	if err != nil {
		return fmt.Errorf("migration: read legacy sessions: %w", err)
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		src := filepath.Join(legacyRoot, e.Name())
		dst := sessionsDirFor(workspace, e.Name())
		// Defense in depth (#147): both ends must resolve inside the resolved
		// workspace root; an escaping entry is never renamed.
		if _, err := resolveContained(workspace, src); err != nil {
			continue
		}
		if _, err := resolveContained(workspace, dst); err != nil {
			continue
		}
		if dirExists(dst) {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			continue
		}
		_ = os.Rename(src, dst)
	}
	// Remove the legacy root if fully migrated — only when it is still a
	// real directory contained in the workspace, never a symlink.
	if _, err := verifyContainedDir(workspace, legacyRoot); err == nil {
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
