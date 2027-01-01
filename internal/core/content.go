package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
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
//
// Listing goes through the verified content-dir descriptor (#286), and the
// filter decides on each entry's OWN type as the descriptor sees it: a
// symlinked entry is never offered to the panel, whether the link points
// inside the workspace or outside it. A DirEntry describes the link itself
// (its Type never resolves to the target's), and the load path applies the
// same type test, so the listing can never advertise an entry that load
// cannot open. Missing or unreadable dir → nil, as before.
func (e *Engine) scanContentLibraryLocked() []protocol.ContentEntry {
	if e.state.workspacePath == "" || e.state.agentSlug == "" {
		return nil
	}
	root, err := e.openContentLibraryRootForReadLocked()
	if err != nil {
		return nil
	}
	defer root.Close()
	dir, err := root.Open(".")
	if err != nil {
		return nil
	}
	defer dir.Close()
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return nil
	}
	out := make([]protocol.ContentEntry, 0, len(entries))
	for _, ent := range entries {
		// Regular files only: a directory, a symlink (to a file OR to a
		// directory), or a special file is not a library entry.
		if typ := ent.Type(); !typ.IsRegular() {
			continue
		}
		if strings.HasPrefix(ent.Name(), ".") {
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

// openContentLibraryRootLocked resolves and verifies the agent's content
// directory, returning it as an *os.Root anchored on a directory file
// descriptor (#148). Every component from the resolved workspace root down
// to content/ (.coconut, agents, <slug>, content) must be a real directory —
// a symlinked component at any depth fails closed with an error instead of
// being followed. All library writes go through the returned descriptor, so
// a path swapped after verification cannot redirect them (no TOCTOU window).
// The caller owns the Root and must Close it.
func (e *Engine) openContentLibraryRootLocked() (*os.Root, error) {
	return openContainedSubdir(e.state.workspacePath, ".coconut", "agents", e.state.agentSlug, "content")
}

// openContentLibraryRootForReadLocked is the read-side counterpart of
// openContentLibraryRootLocked: the same Lstat-walk verification of every
// component (.coconut, agents, <slug>, content), but non-creating, so a
// passive read never mutates the workspace. A symlinked component — inside OR
// outside the workspace — or a missing one is an error, never a redirect and
// never a create. The caller owns the Root and must Close it.
func (e *Engine) openContentLibraryRootForReadLocked() (*os.Root, error) {
	return openContainedDirForRead(e.state.workspacePath, ".coconut", "agents", e.state.agentSlug, "content")
}

// persistContentLocked writes one library entry atomically (PID-tmp +
// rename; multiple windows share the dir). Name is identity: an existing
// entry of the same name is overwritten, which also floats it to the top
// of the mtime-sorted list. Best-effort: failures notify but never block
// display. Actor-only.
//
// Containment (#148): the write goes through the verified content-dir file
// descriptor (openContainedSubdir), never through the raw path — a
// symlinked library component (or any ancestor) is a notified error and
// nothing is written outside the workspace.
func (e *Engine) persistContentLocked(name, content string) {
	root, err := e.openContentLibraryRootLocked()
	if err != nil {
		e.notify("error", "content library: "+err.Error())
		return
	}
	defer root.Close()
	if err := writeContentEntryLocked(root, name, content); err != nil {
		e.notify("error", "content library: "+err.Error())
	}
}

// writeContentEntryLocked writes one entry through an already-verified
// content-dir descriptor: PID-tmp file (0600) + atomic rename, both resolved
// against the descriptor — never through the filesystem path — so the write
// cannot land outside the verified directory even if the path is swapped
// mid-flight. Actor-only.
func writeContentEntryLocked(root *os.Root, name, content string) error {
	tmp := fmt.Sprintf("%s.%d.tmp", name, os.Getpid())
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.WriteString(content); err != nil {
		f.Close()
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

// dedupeContentName picks a free name for a Mode B snapshot copy: the name
// itself when free (or holding identical bytes — re-showing the same file
// just bumps mtime), otherwise stem-2.ext, stem-3.ext, …
//
// Both library reads go through the verified content-dir descriptor: the
// dedupe candidate scan here and the library scan behind the panel list
// (#148, #286). Neither can be redirected outside the workspace by a
// symlinked library component — the open guards refuse a symlink component at
// any depth, and an entry-level link cannot leave the verified directory
// (os.Root refuses a link escaping the root, and the listing and load paths
// reject a link by type). Name-selection semantics are unchanged.
//
// Note: the loop terminates as soon as a candidate is absent (ErrNotExist)
// or holds identical bytes. If every candidate persistently returned some
// other error (e.g. a name occupied by a directory → EISDIR on ReadAll is
// tolerated here, but OpenFile itself erroring would not), the loop would
// keep incrementing; this mirrors the structure of the pre-existing
// os.ReadFile-based path and is acceptable because candidates are distinct
// generated names inside a verified descriptor.
func dedupeContentName(root *os.Root, name string, data []byte) string {
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	for candidate, i := name, 2; ; i++ {
		f, err := root.OpenFile(candidate, os.O_RDONLY, 0)
		switch {
		case errors.Is(err, fs.ErrNotExist):
			return candidate
		case err == nil:
			existing, rerr := io.ReadAll(f)
			f.Close()
			if rerr == nil && bytes.Equal(existing, data) {
				return candidate
			}
		}
		candidate = fmt.Sprintf("%s-%d%s", stem, i, ext)
	}
}

// loadContentEntryLocked reads a library entry into state.content. Returns
// false when missing/unreadable/oversize. Actor-only; emits nothing —
// callers decide between a snapshot (session restore) and content.updated
// (interactive select).
//
// The read goes through the verified content-dir descriptor (#286), never
// through the raw joined path, and the size cap is checked BEFORE the bytes
// are pulled in: an oversized file is refused by its reported size, and the
// read is bounded by a LimitReader anyway so a file that grew past the cap
// mid-read is refused too rather than silently truncated. A symlinked entry is
// refused by the same type test the listing applies, so the panel list can
// never advertise an entry this returns false for.
func (e *Engine) loadContentEntryLocked(name string) bool {
	if e.state.workspacePath == "" || e.state.agentSlug == "" {
		return false
	}
	root, err := e.openContentLibraryRootForReadLocked()
	if err != nil {
		return false
	}
	defer root.Close()
	// Lstat (never Stat): the type and the size must describe the entry itself,
	// not a link target — a link is not a library entry.
	fi, err := root.Lstat(name)
	if err != nil {
		return false
	}
	if !fi.Mode().Type().IsRegular() || fi.Size() > showContentMaxBytes {
		return false
	}
	f, err := root.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, showContentMaxBytes+1))
	if err != nil || len(data) > showContentMaxBytes {
		return false
	}
	doc := &protocol.ContentDoc{Path: name, Content: string(data), Format: contentFormatForName(name), UpdatedAt: fi.ModTime().UnixMilli()}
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

// showContentMaxBytes caps file-mode renders (the panel displays the whole
// document; the extension enforces the same limit).
const showContentMaxBytes = 4 << 20

// promoteShowContent turns a completed show_content call into the panel's
// content doc and persists it into the agent's content library. Actor-only.
//
// Mode A (path+content): the composed document comes from the tool args.
// Mode B (file): the backend reads the file off disk itself, so the file's
// contents never pass through the model's context; a snapshot copy lands in
// the library (deduped by name). Relative paths resolve against the
// workspace (pi's session cwd).
//
// Display is ungated by design and stays best-effort: even when the library
// write is refused (the containment guard), the document still renders.
// The guard is what the library is NOT allowed to lose: the dedupe read, the
// library scan, and the persist write all go through the verified content-dir
// descriptor, so with a symlinked content dir (or any ancestor component, or a
// symlinked entry) nothing is written or read outside the workspace, and the
// refusal is surfaced as an error.
func (e *Engine) promoteShowContent(info toolStartInfo) {
	format := contentFormat(info.Format)
	if info.File != "" {
		path := info.File
		if !filepath.IsAbs(path) {
			path = filepath.Join(e.state.workspacePath, path)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			e.notify("error", "show_content: cannot read "+info.File)
			return
		}
		if len(data) > showContentMaxBytes {
			e.notify("error", "show_content: "+info.File+" is too large to display")
			return
		}
		// Containment guard (#148, #286) BEFORE any library filesystem access:
		// the dedupe read, the rescan, and the snapshot write all read and
		// write through the verified content-dir descriptor, so neither can
		// touch a symlink target outside the workspace.
		root, err := e.openContentLibraryRootLocked()
		name := contentEntryName(info.File, format)
		if err != nil {
			e.notify("error", "content library: "+err.Error())
			// Rescan too, for consistency with the write-error path below:
			// the panel list should reflect disk state on either failure.
			e.rescanContentLibraryLocked()
			e.renderShowContentDoc(name, string(data), contentFormatForName(name), info.File)
			return
		}
		name = dedupeContentName(root, name, data)
		if err := writeContentEntryLocked(root, name, string(data)); err != nil {
			e.notify("error", "content library: "+err.Error())
		}
		root.Close()
		e.rescanContentLibraryLocked()
		e.renderShowContentDoc(name, string(data), contentFormatForName(name), info.File)
		return
	}
	if info.Path != "" {
		name := contentEntryName(info.Path, format)
		e.persistContentLocked(name, info.Content)
		e.rescanContentLibraryLocked()
		e.renderShowContentDoc(name, info.Content, format, "")
	}
}

// renderShowContentDoc stores the in-memory content doc and emits
// content.updated. Best-effort display tail of promoteShowContent: runs
// whether or not the library write succeeded (the write is best-effort by
// design; the display is the channel's whole point). Actor-only.
func (e *Engine) renderShowContentDoc(name, content, format, sourcePath string) {
	doc := &protocol.ContentDoc{Path: name, Content: content, Format: format, UpdatedAt: nowMs()}
	if sourcePath != "" {
		doc.SourcePath = sourcePath
	}
	e.state.content = doc
	e.emitEvent(protocol.EvContentUpdated, doc, "")
}

// contentFormat returns the display format, defaulting to "markdown"
// when the agent didn't specify one.
func contentFormat(f string) string {
	if f == "html" {
		return "html"
	}
	return "markdown"
}
