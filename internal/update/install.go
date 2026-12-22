package update

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jschool/coconut/internal/protocol"
)

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

// InstallConfig carries everything the engine wiring injects for an install.
type InstallConfig struct {
	// CurrentVersion is the stamped main.version (recorded, not compared:
	// install always targets the latest release).
	CurrentVersion string
	// ConfigDir is the shared config dir (helper log lives there).
	ConfigDir string
	// Executable is the running binary path (os.Executable()). Empty →
	// resolved via os.Executable().
	Executable string
	// PublicKeys is the list of accepted minisign public keys (.pub block
	// content per entry). In production the engine injects the embedded
	// list from internal/update/publickey.go (#101 — never pre-created
	// here) via EngineConfig.UpdatePublicKeys, so signing-key rotation
	// (#154) ships without a runtime key fetch: a release may be signed
	// by any embedded key, and rotation drops a key only once old
	// versions are out of the field. Verification is fail closed:
	// an EMPTY list, an empty/whitespace entry, or an entry that fails
	// to decode all yield verification_failed (a bad entry is never
	// skipped and the rest verified against).
	PublicKeys []string

	// APIURL / HTTPClient override the release fetch (tests).
	APIURL     string
	HTTPClient *http.Client

	// SpawnHelper overrides the detached helper spawn (tests). Nil →
	// the real spawnHelper. Signature: (pid, targetApp, stagedBundle,
	// configDir).
	SpawnHelper func(pid int, targetApp, stagedBundle, configDir string) error
}

func (c InstallConfig) apiURL() string {
	if c.APIURL != "" {
		return c.APIURL
	}
	return DefaultLatestReleaseAPI
}

func (c InstallConfig) client(timeout time.Duration) *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return &http.Client{Timeout: timeout}
}

// Install performs the full install in strict order; every failure
// leaves the target .app untouched and returns a typed *Error:
//
//  1. resolve the target .app walking up from os.Executable
//     (no *.app ancestor OR a .dev.app target → unsupported_build,
//     per the pinned error table)
//  2. fetch releases/latest + select the .zip + signature assets
//     (→ download_failed)
//  3. download both into a fresh os.MkdirTemp staging dir
//     (→ download_failed; staging is removed on any failure)
//  4. verify the zip against the injected public key
//     (→ verification_failed)
//  5. unzip (zip-slip guarded) and validate <staging>/coconut.app with
//     an executable Contents/MacOS/coconut (→ extraction_failed)
//  6. pre-check writability of the target's parent dir
//     (→ not_writable)
//  7. spawn the detached helper (→ spawn_failed)
//
// On success the helper owns the staging dir (it cleans up post-quit)
// and the caller (the engine's update.install intercept) quits the app.
func Install(ctx context.Context, cfg InstallConfig) (protocol.UpdateInstallResult, error) {
	// 1. Target resolution.
	exe := cfg.Executable
	if exe == "" {
		var err error
		if exe, err = os.Executable(); err != nil {
			return protocol.UpdateInstallResult{}, newError(CodeUnsupportedBuild, "cannot resolve executable path", err)
		}
	}
	target, err := resolveTargetApp(exe)
	if err != nil {
		return protocol.UpdateInstallResult{}, err
	}

	// 2. Latest release + asset selection.
	rel, err := fetchLatest(ctx, cfg.client(CheckTimeout), cfg.apiURL())
	if err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeDownloadFailed, "cannot fetch latest release", err)
	}
	zipURL, sigURL, err := selectAssets(rel)
	if err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeDownloadFailed, "release has no downloadable signed zip", err)
	}

	// 3. Staging dir — owned by the helper on success, removed on any
	// failure.
	staging, err := os.MkdirTemp("", "coconut-update-*")
	if err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeDownloadFailed, "cannot create staging dir", err)
	}
	success := false
	defer func() {
		if !success {
			_ = os.RemoveAll(staging)
		}
	}()

	zipPath := filepath.Join(staging, BundleName+".zip")
	sigExt := ".minisig"
	if strings.HasSuffix(sigURL, ".minisig2") {
		sigExt = ".minisig2"
	}
	sigPath := filepath.Join(staging, BundleName+".zip"+sigExt)

	// 4. Downloads.
	if err := downloadFile(ctx, cfg.client(DownloadTimeout), zipURL, zipPath); err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeDownloadFailed, "cannot download release zip", err)
	}
	if err := downloadFile(ctx, cfg.client(DownloadTimeout), sigURL, sigPath); err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeDownloadFailed, "cannot download release signature", err)
	}

	// 5. Signature verification against the injected public-key list.
	if err := verifyArtifact(zipPath, sigPath, cfg.PublicKeys); err != nil {
		return protocol.UpdateInstallResult{}, err
	}

	// 6. Extraction + bundle validation.
	if err := extractBundle(staging, zipPath); err != nil {
		return protocol.UpdateInstallResult{}, err
	}
	stagedBundle := filepath.Join(staging, BundleName)

	// 7. Writability pre-check of the target's parent dir.
	if err := probeWritable(filepath.Dir(target)); err != nil {
		return protocol.UpdateInstallResult{}, err
	}

	// 8. Detached helper spawn — the first step that can affect the
	// world outside staging. Nothing above touched the target.
	spawn := cfg.SpawnHelper
	if spawn == nil {
		spawn = spawnHelper
	}
	if err := spawn(os.Getpid(), target, stagedBundle, cfg.ConfigDir); err != nil {
		return protocol.UpdateInstallResult{}, newError(CodeSpawnFailed, "cannot spawn update helper", err)
	}

	success = true
	return protocol.UpdateInstallResult{Started: true, Tag: rel.TagName}, nil
}

// resolveTargetApp walks up from the executable to the first ancestor
// ending in .app. The pinned error table maps BOTH "no .app ancestor"
// (dev run) and ".dev.app target" (dev-run packaged layout) to
// unsupported_build.
func resolveTargetApp(exe string) (string, error) {
	dir := filepath.Dir(exe)
	for {
		base := filepath.Base(dir)
		if strings.HasSuffix(base, ".app") {
			if strings.HasSuffix(base, ".dev.app") {
				return "", newError(CodeUnsupportedBuild, fmt.Sprintf("refusing to update a dev-run bundle (%s)", base), nil)
			}
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", newError(CodeUnsupportedBuild, "running outside a packaged .app bundle", nil)
		}
		dir = parent
	}
}

// downloadFile streams url to dest with the updater User-Agent.
func downloadFile(ctx context.Context, client *http.Client, url, dest string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s: unexpected status %d", url, resp.StatusCode)
	}
	f, err := os.Create(dest)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, resp.Body); err != nil {
		f.Close()
		os.Remove(dest)
		return err
	}
	return f.Close()
}

// probeWritable checks that new files can be created in dir via a
// temp-file probe (+ remove).
func probeWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".coconut-writability-*")
	if err != nil {
		return newError(CodeNotWritable, "target parent directory is not writable", err)
	}
	name := f.Name()
	f.Close()
	os.Remove(name)
	return nil
}
