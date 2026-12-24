package update

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Cache (<configDir>/update-cache.json)
// ---------------------------------------------------------------------------

// cacheEntry is the on-disk cache. The result is the exact
// UpdateCheckResult schema; CheckedAt drives the 24h TTL and
// CurrentVersion guards against serving a stale verdict to an upgraded
// build.
type cacheEntry struct {
	CheckedAt      int64                      `json:"checkedAt"` // unix seconds
	CurrentVersion string                     `json:"currentVersion"`
	Result         protocol.UpdateCheckResult `json:"result"`
}

func cachePath(configDir string) string {
	return filepath.Join(configDir, CacheFileName)
}

// loadCache reads + decodes the cache file. A missing or corrupt file is
// an error; callers treat any error as "no cache".
func loadCache(configDir string) (*cacheEntry, error) {
	raw, err := os.ReadFile(cachePath(configDir))
	if err != nil {
		return nil, err
	}
	var e cacheEntry
	if err := json.Unmarshal(raw, &e); err != nil {
		return nil, fmt.Errorf("corrupt update cache: %w", err)
	}
	if e.CheckedAt == 0 {
		return nil, errors.New("corrupt update cache: missing checkedAt")
	}
	return &e, nil
}

// cacheFresh reports whether the entry may be served for the given
// version at the given wall-clock time.
func (e *cacheEntry) cacheFresh(now time.Time, currentVersion string) bool {
	if e.CurrentVersion != currentVersion {
		return false
	}
	age := now.Sub(time.Unix(e.CheckedAt, 0))
	return age >= 0 && age < CacheTTL
}

// saveCache writes atomically (tmp + rename, PID-suffixed tmp like
// core.saveState) with an explicit 0o600 mode (pinned: same pattern as
// saveState).
func saveCache(configDir string, e cacheEntry) error {
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		return err
	}
	tmp := filepath.Join(configDir, fmt.Sprintf(".%s.%d.tmp", CacheFileName, os.Getpid()))
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	b, err := json.Marshal(e)
	if err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Chmod(0o600); err != nil { // explicit, umask-proof
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, cachePath(configDir))
}

// CachedResult is the shared cache-read path (pinned: "snapshot() and
// the check use the same cache-read path"). It returns the cached verdict
// iff the cache is valid — fresh (< 24 h) AND current-version-matched;
// ok is false for a missing, corrupt, stale, or version-mismatched cache.
// NewEngine seeds domainState.update through this.
func CachedResult(configDir, currentVersion string) (result protocol.UpdateCheckResult, ok bool) {
	entry, err := loadCache(configDir)
	if err != nil || !entry.cacheFresh(time.Now(), currentVersion) {
		return protocol.UpdateCheckResult{}, false
	}
	return entry.Result, true
}
