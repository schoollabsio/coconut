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

// ---------------------------------------------------------------------------
// Containment guard (#148)
//
// The content library lives at <workspace>/.coconut/agents/<slug>/content.
// Every read or write of the library goes through contentRootFor, which
// resolves the workspace root with EvalSymlinks once and then requires every
// component down to content/ (.coconut, agents/<slug>, content) to be a real
// directory — no symlink component, no escape. Missing directories are
// created one level at a time and re-verified. Library access then happens
// through the returned *os.Root handle: file creation and the atomic rename
// are all relative to the pinned directory descriptor (openat/renameat), so
// neither the PID-tmp file nor the final rename can be redirected by a
// symlink swap. Any containment escape fails closed: an error, nothing
// written (or read) outside the workspace.
// ---------------------------------------------------------------------------

// contentRootFor returns the agent's content dir as a containment-guarded
// *os.Root handle (caller closes it). Errors when any component between the
// resolved workspace root and content/ is a symlink or a non-directory, when
// the workspace root cannot be resolved, or when the resulting dir would
// escape the resolved workspace.
func contentRootFor(workspace, slug string) (*os.Root, error) {
	if workspace == "" || slug == "" {
		return nil, errors.New("no workspace or agent set")
	}
	// Slug is path-safe by construction (Slugify), but the guard never
	// trusts: a separator or dot-segment in the slug is rejected outright.
	if slug == "." || slug == ".." || strings.ContainsAny(slug, `/\`) {
		return nil, fmt.Errorf("invalid agent slug %q", slug)
	}
	root, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return nil, fmt.Errorf("cannot resolve workspace %q: %w", workspace, err)
	}
	dir := root
	for _, comp := range []string{".coconut", "agents", slug, "content"} {
		dir = filepath.Join(dir, comp)
		if err := ensureRealDir(dir); err != nil {
			return nil, err
		}
	}
	// Belt-and-braces containment check: the dir is built from the resolved
	// root, so a well-formed tree cannot escape it — but pin the guarantee
	// explicitly rather than by construction.
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, err
	}
	if resolved != root && !strings.HasPrefix(resolved, root+string(filepath.Separator)) {
		return nil, fmt.Errorf("content library %q escapes the workspace", dir)
	}
	handle, err := os.OpenRoot(dir)
	if err != nil {
		return nil, fmt.Errorf("cannot open content library: %w", err)
	}
	return handle, nil
}

// ensureRealDir makes dir a real directory, creating it when missing.
// Creation is one level at a time (never MkdirAll, which could adopt a
// pre-planted symlink parent) and every result is re-checked with Lstat: a
// symlink — including one swapped in concurrently with a create — or a
// non-directory is rejected, not followed.
func ensureRealDir(dir string) error {
	for {
		fi, err := os.Lstat(dir)
		switch {
		case err == nil:
			switch {
			case fi.Mode()&os.ModeSymlink != 0:
				return fmt.Errorf("refusing to write through symlink %s", dir)
			case !fi.IsDir():
				return fmt.Errorf("refusing to write through non-directory %s", dir)
			default:
				return nil
			}
		case os.IsNotExist(err):
			if err := os.Mkdir(dir, 0o755); err != nil {
				// Lost a create race: if the path exists now, the next
				// Lstat pass verifies it; otherwise this is a real error.
				if _, lerr := os.Lstat(dir); lerr != nil {
					return err
				}
			}
		default:
			return err
		}
	}
}

// writeContentEntry atomically writes one library entry through the pinned
// content-dir handle: PID-tmp + rename, both relative to the open directory
// descriptor (multiple windows share the dir). Even if the directory were
// swapped between the containment check and the open, the descriptor pins
// the directory that was checked — the write can never follow a replacement.
func writeContentEntry(root *os.Root, name, content string) error {
	tmp := fmt.Sprintf("%s.%d.tmp", name, os.Getpid())
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.WriteString(content); err != nil {
		_ = f.Close()
		_ = root.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = root.Remove(tmp)
		return err
	}
	if err := root.Rename(tmp, name); err != nil {
		_ = root.Remove(tmp)
		return err
	}
	return nil
}

// persistContentLocked writes one library entry into the containment-guarded
// content dir. Name is identity: an existing entry of the same name is
// overwritten, which also floats it to the top of the mtime-sorted list.
// Best-effort: failures (including a containment escape) notify but never
// block display. Actor-only.
func (e *Engine) persistContentLocked(name, content string) {
	root, err := contentRootFor(e.state.workspacePath, e.state.agentSlug)
	if err != nil {
		e.notify("error", "content library: "+err.Error())
		return
	}
	defer root.Close()
	if err := writeContentEntry(root, name, content); err != nil {
		e.notify("error", "content library: "+err.Error())
	}
}

// dedupeContentName picks a free name for a Mode B snapshot copy: the name
// itself when free (or holding identical bytes — re-showing the same file
// just bumps mtime), otherwise stem-2.ext, stem-3.ext, …. The scan reads
// through the containment-guarded root, so it never reads outside the
// library. Actor-only.
func dedupeContentName(root *os.Root, name string, data []byte) string {
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	for candidate, i := name, 2; ; i++ {
		existing, err := root.ReadFile(candidate)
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
