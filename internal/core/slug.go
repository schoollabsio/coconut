package core

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/jschool/coconut/internal/bundled"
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
// stays committable). Fail closed (issue #147): the resolved sessions dir
// and .gitignore must both resolve inside the resolved workspace, or the
// call returns an error and writes nothing outside.
func ensureAgentDir(workspace, slug string) (string, error) {
	w, err := resolveWorkspaceRoot(workspace)
	if err != nil {
		return "", err
	}
	dir := sessionsDirFor(workspace, slug)
	ignore := filepath.Join(workspace, ".coconut", ".gitignore")
	if _, err := w.resolveContained(dir); err != nil {
		return "", err
	}
	if _, err := w.resolveContained(ignore); err != nil {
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
// Fail closed (issue #147): both agent dirs must resolve inside the resolved
// workspace; on any escape the move is cancelled, state is left untouched,
// and a typed containment error is returned.
func applyPendingRename(workspace, slug string, a *agentState) (string, error) {
	if a.PendingSlug == "" || a.PendingSlug == slug {
		a.PendingSlug = ""
		return slug, nil
	}
	newSlug := a.PendingSlug
	oldDir := agentDirFor(workspace, slug)
	newDir := agentDirFor(workspace, newSlug)
	w, err := resolveWorkspaceRoot(workspace)
	if err != nil {
		return slug, err // containment unresolved: cancel, state untouched
	}
	if _, err := w.resolveContained(oldDir); err != nil {
		return slug, err // escape: cancel the move, state untouched
	}
	if _, err := w.resolveContained(newDir); err != nil {
		return slug, err
	}
	a.PendingSlug = ""
	switch {
	case !dirExists(oldDir) && !dirExists(newDir):
		return newSlug, nil // renamed before anything was written
	case dirExists(oldDir) && !dirExists(newDir):
		if err := os.Rename(oldDir, newDir); err != nil {
			return slug, err
		}
		if a.LastSessionFile != "" {
			a.LastSessionFile = filepath.Join(newDir, "sessions", filepath.Base(a.LastSessionFile))
		}
		return newSlug, nil
	}
	return slug, nil // collision or failed move: keep the old directory
}

// adoptLegacySessionFile moves a transcript that lives OUTSIDE the
// workspace's .coconut/agents tree (e.g. in the pre-workspace-storage global
// sessions dir) into the agent's sessions dir at launch time, before pi has
// it open. The OUTSIDE source is by design; the destination is the
// containment boundary: fail closed (issue #147), the resolved destination
// dir must be a real directory inside the resolved workspace, or the move is
// cancelled and state is left untouched.
func adoptLegacySessionFile(workspace, slug string, a *agentState) error {
	if a.LastSessionFile == "" || !bundled.RegularFile(a.LastSessionFile) {
		return nil
	}
	root := filepath.Join(workspace, ".coconut", "agents") + string(filepath.Separator)
	if strings.HasPrefix(a.LastSessionFile, root) {
		return nil // already inside the workspace
	}
	w, err := resolveWorkspaceRoot(workspace)
	if err != nil {
		return err // containment unresolved: cancel, state untouched
	}
	dst := filepath.Join(sessionsDirFor(workspace, slug), filepath.Base(a.LastSessionFile))
	if _, err := w.verifyContainedDir(filepath.Dir(dst)); err != nil {
		return err // escape: cancel the move, state untouched
	}
	if bundled.RegularFile(dst) {
		return nil // name clash: leave the original where it is
	}
	if err := os.Rename(a.LastSessionFile, dst); err != nil {
		return err
	}
	a.LastSessionFile = dst
	return nil
}

// ensureWorkspaceLayoutLocked applies one-shot workspace-layout maintenance
// at an explicit lifecycle point (workspace open/bootstrap, before an
// inventory scan). Today that is only the legacy-layout migration below.
// It fails closed (issue #147): on any containment escape nothing is moved
// and the skip is surfaced to the user as a warning notification.
func (e *Engine) ensureWorkspaceLayoutLocked() {
	if e.state.workspacePath == "" {
		return
	}
	if err := migrateLegacyLayout(e.state.workspacePath); err != nil {
		e.notify("warning", "legacy session migration skipped: "+err.Error())
	}
}

// migrateLegacyLayout upgrades the pre-agents layout
// (.coconut/sessions/<slug>/*.jsonl) to .coconut/agents/<slug>/sessions/.
// Idempotent; collisions leave the legacy dir untouched.
//
// Fail closed (issue #147): .coconut, .coconut/sessions and
// .coconut/agents must each be real (non-symlink) directories, and every
// entry's source and destination must resolve inside the resolved workspace.
// Verification is whole-path and up front, so the migration is
// all-or-nothing: on any escape NOTHING is renamed and nothing is removed.
// The caller (ensureWorkspaceLayoutLocked) surfaces a returned error to the
// user.
// Absent .coconut or .coconut/sessions means there is no legacy layout to
// migrate — a silent no-op, as before.
func migrateLegacyLayout(workspace string) error {
	w, err := resolveWorkspaceRoot(workspace)
	if err != nil {
		return fmt.Errorf("legacy migration: %w", err)
	}

	// .coconut must be a real directory (or not exist at all).
	coconutRoot := filepath.Join(workspace, ".coconut")
	if _, err := os.Lstat(coconutRoot); err == nil {
		if _, err := w.verifyContainedDir(coconutRoot); err != nil {
			return err
		}
	} else if os.IsNotExist(err) {
		return nil // no .coconut: nothing to migrate
	} else {
		return fmt.Errorf("legacy migration: %s: %w", coconutRoot, err)
	}

	// .coconut/sessions (the legacy root) must be a real directory (or not
	// exist at all); a symlinked legacy root is never migrated or removed.
	legacyRoot := filepath.Join(workspace, ".coconut", "sessions")
	if _, err := os.Lstat(legacyRoot); err == nil {
		if _, err := w.verifyContainedDir(legacyRoot); err != nil {
			return err
		}
	} else if os.IsNotExist(err) {
		return nil // no legacy layout: nothing to migrate
	} else {
		return fmt.Errorf("legacy migration: %s: %w", legacyRoot, err)
	}

	// .coconut/agents, when present, must be a real contained directory.
	agentsRoot := filepath.Join(workspace, ".coconut", "agents")
	if _, err := os.Lstat(agentsRoot); err == nil {
		if _, err := w.verifyContainedDir(agentsRoot); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("legacy migration: %s: %w", agentsRoot, err)
	}

	entries, err := os.ReadDir(legacyRoot)
	if err != nil {
		return fmt.Errorf("legacy migration: read %s: %w", legacyRoot, err)
	}
	// Verify EVERY entry's source and destination before moving anything
	// (all-or-nothing): no entry is renamed if its source or destination
	// escapes the resolved workspace.
	type pendingMove struct{ src, dst string }
	var moves []pendingMove
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		src := filepath.Join(legacyRoot, e.Name())
		if _, err := w.verifyContainedDir(src); err != nil {
			return err
		}
		dst := sessionsDirFor(workspace, e.Name())
		if _, err := w.resolveContained(dst); err != nil {
			return err
		}
		moves = append(moves, pendingMove{src: src, dst: dst})
	}
	for _, m := range moves {
		if dirExists(m.dst) {
			continue // collision: leave the legacy dir untouched
		}
		if err := os.MkdirAll(filepath.Dir(m.dst), 0o755); err != nil {
			return fmt.Errorf("legacy migration: mkdir %s: %w", filepath.Dir(m.dst), err)
		}
		if err := os.Rename(m.src, m.dst); err != nil {
			return fmt.Errorf("legacy migration: rename %s: %w", m.src, err)
		}
	}

	// Remove the legacy root if fully migrated. Never a symlink: the Lstat
	// verification above proved it was a real directory, and the re-check
	// below keeps that guarantee at removal time.
	if info, err := os.Lstat(legacyRoot); err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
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
