package update

import (
	"os/exec"
	"strings"
)

// ---------------------------------------------------------------------------
// Open-release fallback (D9 — the universal escape hatch)
// ---------------------------------------------------------------------------

// Open-release fallback — opens the release page in the user's browser.
//
// Pinned acceptance-criteria reading (issue #102): "update.open_release
// opens the cached release page; a missing/corrupt cache responds with an
// in-envelope error (and the page is never opened)." NOTE: the issue body
// is internally contradictory here — the D10 fallback text ("the user
// never lands on a dead end", universal hard-coded releases page) conflicts
// with the acceptance criterion implemented below. This implements the
// acceptance-criteria reading; the contradiction is escalated to the
// manager on PR #139 rather than silently re-pinned.
//
// An explicit url (validated http(s)) still wins when provided; the
// browser hook is injectable for tests (nil → DefaultOpenBrowser, the
// pinned detached macOS `open`). It returns the resolved URL.
func OpenReleasePage(configDir, url string, openBrowser func(string) error) (string, error) {
	target := strings.TrimSpace(url)
	if target == "" {
		entry, err := loadCache(configDir)
		if err != nil || strings.TrimSpace(entry.Result.ReleaseURL) == "" {
			// Missing or corrupt cache → in-envelope error; the page is
			// never opened (pinned acceptance criterion).
			return "", newError(CodeInvalidURL, "no cached release URL (cache missing or corrupt)", err)
		}
		target = strings.TrimSpace(entry.Result.ReleaseURL)
	}
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		return "", newError(CodeInvalidURL, "release URL must be http(s): "+target, nil)
	}
	if openBrowser == nil {
		openBrowser = DefaultOpenBrowser
	}
	if err := openBrowser(target); err != nil {
		return "", newError(CodeOpenFailed, "cannot open browser", err)
	}
	return target, nil
}

// DefaultOpenBrowser is the pinned browser hook: a detached, best-effort
// macOS `open <url>` (never blocks the caller; Start without Wait).
func DefaultOpenBrowser(url string) error {
	cmd := exec.Command("open", url)
	return cmd.Start()
}
