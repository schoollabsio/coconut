package core

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

// ---------------------------------------------------------------------------
// state.json — app-owned bookkeeping (not user-editable)
// ---------------------------------------------------------------------------

// appState is persisted app bookkeeping: the last workspace plus, per
// workspace, the set of known agents and which one was last open.
type appState struct {
	WorkspacePath string                     `json:"workspacePath"`
	Workspaces    map[string]*workspaceState `json:"workspaces,omitempty"`

	// Legacy v1 flat fields (pre per-workspace tracking). Migrated into
	// Workspaces on load; never written back out.
	SessionName     string `json:"sessionName,omitempty"`
	LastSessionFile string `json:"lastSessionFile,omitempty"`
}

// workspaceState tracks one workspace's agents.
type workspaceState struct {
	LastAgent string                 `json:"lastAgent,omitempty"`
	Agents    map[string]*agentState `json:"agents,omitempty"`

	// Legacy v2 fields (single session per workspace, pre-agents).
	// Migrated into Agents on load.
	SessionName     string `json:"sessionName,omitempty"`
	SessionSlug     string `json:"sessionSlug,omitempty"`
	PendingSlug     string `json:"pendingSlug,omitempty"`
	LastSessionFile string `json:"lastSessionFile,omitempty"`
}

// agentState tracks one agent: display name, a deferred rename target, and
// the transcript to restore.
type agentState struct {
	Name            string `json:"name"`
	PendingSlug     string `json:"pendingSlug,omitempty"`     // deferred rename, applied at next launch
	LastSessionFile string `json:"lastSessionFile,omitempty"` // pi session transcript to restore
}

// ws returns the state entry for a workspace, creating one on first use.
// Returns a throwaway entry for an empty path.
func (a *appState) ws(path string) *workspaceState {
	if path == "" {
		return &workspaceState{}
	}
	if a.Workspaces == nil {
		a.Workspaces = map[string]*workspaceState{}
	}
	w := a.Workspaces[path]
	if w == nil {
		w = &workspaceState{}
		a.Workspaces[path] = w
	}
	return w
}

// agent returns the state entry for an agent slug, creating a defaulted
// entry on first use.
func (w *workspaceState) agent(slug string) *agentState {
	if w.Agents == nil {
		w.Agents = map[string]*agentState{}
	}
	a := w.Agents[slug]
	if a == nil {
		a = &agentState{Name: humanizeSlug(slug)}
		w.Agents[slug] = a
	}
	if a.Name == "" {
		a.Name = humanizeSlug(slug)
	}
	return a
}

func statePath(configDir string) string { return filepath.Join(configDir, "state.json") }

func loadState(configDir string) appState {
	var st appState
	b, err := os.ReadFile(statePath(configDir))
	if err != nil {
		return st
	}
	_ = json.Unmarshal(b, &st)
	// v1 → v2: fold the flat shape into the per-workspace map.
	if st.WorkspacePath != "" && (st.SessionName != "" || st.LastSessionFile != "") {
		name := st.SessionName
		if name == "" {
			name = "Primary"
		}
		st.Workspaces = map[string]*workspaceState{
			st.WorkspacePath: {
				SessionName:     name,
				SessionSlug:     Slugify(name),
				LastSessionFile: st.LastSessionFile,
			},
		}
	}
	st.SessionName = ""
	st.LastSessionFile = ""
	// v2 → v3: single session per workspace → agents map.
	for _, w := range st.Workspaces {
		if w.SessionName == "" && w.LastSessionFile == "" {
			continue
		}
		slug := w.SessionSlug
		if slug == "" {
			slug = Slugify(w.SessionName)
		}
		a := w.agent(slug)
		if w.SessionName != "" {
			a.Name = w.SessionName
		}
		a.PendingSlug = w.PendingSlug
		a.LastSessionFile = w.LastSessionFile
		if w.LastAgent == "" {
			w.LastAgent = slug
		}
		w.SessionName, w.SessionSlug, w.PendingSlug, w.LastSessionFile = "", "", "", ""
	}
	return st
}

func saveState(configDir string, st appState) error {
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	// Atomic write: multiple engines (windows) share this file; a torn
	// write would corrupt the other's view. PID-suffixed tmp avoids
	// cross-process collisions; rename is atomic on POSIX.
	tmp := fmt.Sprintf("%s.%d.tmp", statePath(configDir), os.Getpid())
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, statePath(configDir)); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
