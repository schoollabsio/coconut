package update

import (
	"embed"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
)

// ---------------------------------------------------------------------------
// Detached helper (pinned: go:embed helper.sh, argv <pid> <target.app>
// <staged.app> <configDir>)
// ---------------------------------------------------------------------------

// helperScript is the embedded swap helper (issue #102's pinned delivery
// mechanism: go:embed of helper.sh, same pattern as frontend/dist). It is
// extracted into the staging dir at install time and spawned detached with
// argv <pid> <target.app> <staged.app> <configDir>. The helper is the ONLY
// post-quit writer of the bundle.
//
//go:embed helper.sh
var helperScript embed.FS

// helperFileName is the name the embedded script is extracted under inside
// the staging dir (the helper removes the whole staging dir — itself
// included — as its last act; POSIX unlink-of-open-file keeps bash's
// script fd readable).
const helperFileName = "coconut-update-helper.sh"

// writeHelperScript extracts the embedded helper into dir (0o700) and
// returns its path.
func writeHelperScript(dir string) (string, error) {
	b, err := helperScript.ReadFile("helper.sh")
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, helperFileName)
	if err := os.WriteFile(path, b, 0o700); err != nil {
		return "", err
	}
	return path, nil
}

// spawnHelper launches the detached swap helper: the extracted helper.sh
// with argv <pid> <target.app> <staged.app> <configDir>, a new session
// (Setsid) so it survives our exit, and stdout/stderr appended to
// <configDir>/update-helper.log. It never waits for the helper — the
// helper outlives the app by design.
func spawnHelper(pid int, targetApp, stagedBundle, configDir string) error {
	staging := filepath.Dir(stagedBundle)
	helperPath, err := writeHelperScript(staging)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		return err
	}
	logPath := filepath.Join(configDir, "update-helper.log")
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	cmd := exec.Command(helperPath,
		strconv.Itoa(pid), targetApp, stagedBundle, configDir)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		logFile.Close()
		return err
	}
	// Reap asynchronously and release our copy of the log fd; the
	// helper holds its own inherited fd.
	go func() {
		_ = cmd.Wait()
		logFile.Close()
	}()
	return nil
}
