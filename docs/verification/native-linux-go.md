# Native Linux Go verification (Wails system dependencies)

Refs #94. This note records the completed native Linux verification of the
default Wails build (GTK 4, no `-tags gtk3`) and how it was produced in an
environment without root access. No source or tracked build files were
changed to achieve the results below.

## Result

All four commands requested in #94 exited 0 on native `linux/arm64` with
Go 1.26.12:

| Command | Result |
| --- | --- |
| `go build ./...` | Passed |
| `go test ./...` | Passed |
| `go vet ./...` | Passed |
| `govulncheck ./...` | Passed — **No vulnerabilities found.** |

Frontend prerequisite also passed: `npm ci` and `npm run build` in
`frontend/` generated `frontend/dist` for the `go:embed` in `main.go`.

## Environment

- Host: Debian 12 (bookworm), `linux/arm64`, glibc 2.36, GCC 12.2.0, no
  `sudo`/root and no `pkg-config`.
- User-space Ubuntu 24.04 (noble) ARM64 sysroot, downloaded with `apt-get
  --download-only` against `ports.ubuntu.com` and extracted with
  `dpkg-deb -x` (no root needed):
  - pkg-config 1.8.1
  - GTK 4.14.5 (`libgtk-4-dev`, noble-updates)
  - WebKitGTK 6.0 / JavaScriptCoreGTK 6.0 2.52.6
    (`libwebkitgtk-6.0-dev`, noble-updates)
  - GCC 13.3.0 and binutils 2.42, glibc 2.39 development files
- Go 1.26.12 (linux/arm64), selected with `GOTOOLCHAIN=go1.26.12`, matching
  the patched-toolchain remediation in #95.

Debian 12's GTK 4.8.3 is too old for Wails v3.0.0-beta.19's default Linux
Cgo code (`GtkFileDialog` and related GTK 4.10+ APIs), which is why the
noble sysroot is required; see the earlier comments on #94.

## Linker/toolchain notes

The host glibc 2.36 cannot link against the noble libraries (they reference
`GLIBC_2.38` symbols such as `__isoc23_strtoul` and `strlcpy`), so the
host GCC was not used for the final runs. Instead:

- `gcc`, `cc1`, `collect2`, `as`, `ld`, and `pkg-config` from the sysroot were
  invoked through the sysroot loader
  (`usr/lib/ld-linux-aarch64.so.1 --library-path usr/lib/aarch64-linux-gnu`)
  via small wrapper scripts, with `--sysroot` pointing at the sysroot.
- `PKG_CONFIG_SYSROOT_DIR` and `PKG_CONFIG_LIBDIR` pointed at the sysroot so
  Wails's cgo directives received the correct `-I`/`-L` flags.
- `CGO_LDFLAGS` set the output binaries' dynamic linker and rpath to the
  sysroot paths so `go test` binaries run on the host:
  `-Wl,--dynamic-linker,<sysroot>/usr/lib/ld-linux-aarch64.so.1
  -Wl,-rpath,<sysroot>/usr/lib/aarch64-linux-gnu`.
- `govulncheck` was installed with `CGO_ENABLED=0` so the scanner binary
  itself is static; the scan still loaded the Wails packages with cgo
  enabled through the environment above.

## Scope

Verification only. Module and toolchain changes remain in draft PRs #95
(`go 1.26.12`) and #96 (minimal module patch updates); this change adds no
code or dependency modifications.
