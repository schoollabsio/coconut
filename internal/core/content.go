package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Content library
//
// Every show_content document is persisted under the agent's directory:
//
//	<workspace>/.coconut/agents/<slug>/content/<name>
//
// The directory IS the index: an entry's id is its file name and the sort
// order is mtime descending, so re-showing a document under the same name
// overwrites it and floats it to the top. The library is per-agent, not
// per-session — every session of an agent sees the same entries.
// ---------------------------------------------------------------------------

func contentDirFor(workspace, slug string) string {
	return filepath.Join(agentDirFor(workspace, slug), "content")
}

// resolveContainedContentDir is the content-library containment guard
// (issue #148): it verifies that every component of the library path below
// the workspace root — .coconut, agents, <slug>, content — is a real
// directory contained inside the resolved workspace, and returns the content
// dir path. Components that don't exist yet are fine (their ancestors were
// just verified as real dirs), but any component that exists as a symlink
// or a non-directory — or whose resolved location escapes the resolved
// workspace — is a hard error: callers must fail closed (notify the user,
// write nothing). The workspace root itself may be a symlink; it is resolved
// first and becomes the containment baseline.
//
// This guard is deliberately standalone so other workspace-derived write
// paths (#147) can adopt it.
func resolveContainedContentDir(workspace, slug string) (string, error) {
	if workspace == "" || slug == "" || slug == "." || slug == ".." || strings.ContainsAny(slug, `/\\`) {
		return "", errors.New("invalid agent directory layout")
	}
	wsReal, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return "", fmt.Errorf("workspace %s: %w", workspace, err)
	}
	wsReal = filepath.Clean(wsReal)
	cur := wsReal
	for _, comp := range []string{".coconut", "agents", slug, "content"} {
		cur = filepath.Join(cur, comp)
		fi, err := os.Lstat(cur)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue // not created yet; every ancestor is a verified real dir
			}
			return "", fmt.Errorf("%s: %w", cur, err)
		}
		// Lstat never resolves a symlink, so a symlinked component reports
		// as a symlink (and never as a dir) — reject it explicitly.
		if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
			return "", fmt.Errorf("%s: content library component is not a real directory", cur)
		}
		real, err := filepath.EvalSymlinks(cur)
		if err != nil {
			return "", fmt.Errorf("%s: %w", cur, err)
		}
		rel, relErr := filepath.Rel(wsReal, real)
		if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			return "", fmt.Errorf("%s: content library path escapes the workspace", cur)
		}
	}
	return cur, nil
}

// sanitizeContentName reduces an agent-supplied path to a safe flat file
// name inside the content dir: basename only, stray separators and NULs
// mapped to underscores, no dotfiles. "" when nothing usable remains.
func sanitizeContentName(p string) string {
	base := filepath.Base(strings.TrimSpace(p))
	base = strings.Map(func(r rune) rune {
		if r == '/' || r == '\\' || r == 0 {
			return '_'
		}
		return r
	}, base)
	base = strings.TrimLeft(base, ".") // no dotfiles; also defangs ".."
	if base == "" {
		return ""
	}
	return base
}

// contentEntryName resolves the library file name for a show_content call:
// the sanitized agent-chosen name ("content" when empty), with an .html
// suffix when the doc is HTML but the name doesn't say so — an entry's
// display format derives from its extension on later selections.
func contentEntryName(path, format string) string {
	name := sanitizeContentName(path)
	if name == "" {
		name = "content"
	}
	if format == "html" {
		if l := strings.ToLower(name); !strings.HasSuffix(l, ".html") && !strings.HasSuffix(l, ".htm") {
			name += ".html"
		}
	}
	return name
}

// contentFormatForName derives the display format from a library file name.
func contentFormatForName(name string) string {
	l := strings.ToLower(name)
	if strings.HasSuffix(l, ".html") || strings.HasSuffix(l, ".htm") {
		return "html"
	}
	return "markdown"
}

// scanContentLibraryLocked inventories the agent's content dir, newest
// first. Missing dir → nil. Actor-only.
func (e *Engine) scanContentLibraryLocked() []protocol.ContentEntry {
	if e.state.workspacePath == "" || e.state.agentSlug == "" {
		return nil
	}
	entries, err := os.ReadDir(contentDirFor(e.state.workspacePath, e.state.agentSlug))
	if err != nil {
		return nil
	}
	out := make([]protocol.ContentEntry, 0, len(entries))
	for _, ent := range entries {
		if ent.IsDir() || strings.HasPrefix(ent.Name(), ".") {
			continue
		}
		fi, err := ent.Info()
		if err != nil {
			continue
		}
		out = append(out, protocol.ContentEntry{
			Name:      ent.Name(),
			Format:    contentFormatForName(ent.Name()),
			SizeBytes: fi.Size(),
			UpdatedAt: fi.ModTime().UnixMilli(),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].UpdatedAt != out[j].UpdatedAt {
			return out[i].UpdatedAt > out[j].UpdatedAt
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// rescanContentLibraryLocked refreshes state.contentLibrary from disk and
// emits content.library.changed. Actor-only.
func (e *Engine) rescanContentLibraryLocked() {
	e.state.contentLibrary = e.scanContentLibraryLocked()
	e.emitEvent(protocol.EvContentLibraryChanged, protocol.ContentLibraryPayload{Entries: e.state.contentLibrary}, "")
}

// persistContentLocked writes one library entry atomically (PID-tmp +
// rename; multiple windows share the dir) after the containment guard
// (issue #148): resolveContainedContentDir fails closed if any component of
// the library path is a symlink or escapes the resolved workspace — nothing
// is written outside the workspace, and the error is surfaced. The write
// itself goes through writeLibraryEntry, which on linux/darwin pins every
// path component with O_NOFOLLOW directory descriptors so no symlink can be
// followed even in a race with the guard. Name is identity: an existing
// entry of the same name is overwritten, which also floats it to the top
// of the mtime-sorted list. Best-effort: failures notify but never block
// display. Actor-only.
func (e *Engine) persistContentLocked(name, content string) {
	if _, err := resolveContainedContentDir(e.state.workspacePath, e.state.agentSlug); err != nil {
		e.notify("error", "content library: "+err.Error())
		return
	}
	if err := writeLibraryEntry(e.state.workspacePath, e.state.agentSlug, name, []byte(content)); err != nil {
		e.notify("error", "content library: "+err.Error())
	}
}

// dedupeContentName picks a free name for a Mode B snapshot copy: the name
// itself when free (or holding identical bytes — re-showing the same file
// just bumps mtime), otherwise stem-2.ext, stem-3.ext, …
func dedupeContentName(dir, name string, data []byte) string {
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	for candidate, i := name, 2; ; i++ {
		existing, err := os.ReadFile(filepath.Join(dir, candidate))
		switch {
		case errors.Is(err, os.ErrNotExist):
			return candidate
		case err == nil && bytes.Equal(existing, data):
			return candidate
		}
		candidate = fmt.Sprintf("%s-%d%s", stem, i, ext)
	}
}

// loadContentEntryLocked reads a library entry into state.content. Returns
// false when missing/unreadable/oversize. Actor-only; emits nothing —
// callers decide between a snapshot (session restore) and content.updated
// (interactive select).
func (e *Engine) loadContentEntryLocked(name string) bool {
	path := filepath.Join(contentDirFor(e.state.workspacePath, e.state.agentSlug), name)
	data, err := os.ReadFile(path)
	if err != nil || len(data) > showContentMaxBytes {
		return false
	}
	doc := &protocol.ContentDoc{Path: name, Content: string(data), Format: contentFormatForName(name), UpdatedAt: nowMs()}
	if fi, err := os.Stat(path); err == nil {
		doc.UpdatedAt = fi.ModTime().UnixMilli()
	}
	e.state.content = doc
	return true
}

// reconcileContentSelectionLocked picks the panel content after a session
// (re)build: the transcript's last show_content (already restored from args
// by rebuildToolCallsLocked) wins; otherwise the library's newest entry.
// Actor-only; the result reaches the frontend via the snapshot.
func (e *Engine) reconcileContentSelectionLocked() {
	if e.state.content != nil || len(e.state.contentLibrary) == 0 {
		return
	}
	e.loadContentEntryLocked(e.state.contentLibrary[0].Name)
}

// cmdContentSelect displays a library entry in the content panel.
func (e *Engine) cmdContentSelect(cmd protocol.Command, respond chan []byte) {
	var p protocol.ContentSelectPayload
	if err := json.Unmarshal(cmd.Payload, &p); err != nil || p.Name == "" || sanitizeContentName(p.Name) != p.Name {
		respond <- respondErr(cmd, "bad_payload", "content.select needs a valid {name}")
		return
	}
	if e.state.workspacePath == "" || e.state.agentSlug == "" {
		respond <- respondErr(cmd, "no_workspace", "pick a workspace first")
		return
	}
	if !e.loadContentEntryLocked(p.Name) {
		respond <- respondErr(cmd, "not_found", "no readable content entry "+p.Name)
		return
	}
	e.emitEvent(protocol.EvContentUpdated, e.state.content, cmd.ID)
	respond <- respondOK(cmd, e.state.content)
}
