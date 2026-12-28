// Package sidecarbuild holds the tests for the scripts that produce the pi
// sidecar (scripts/build-sidecar.sh). There is no Go code to ship — the
// sidecar is compiled by a shell script, so the package exists only to pin the
// script's contract: the pi tree that gets bundled must always come from the
// committed pi-pkg/package.json + pi-pkg/package-lock.json, never from
// whatever node_modules tree happens to be lying around on the build machine.
//
// Run it with the rest of the Go tests: `go test ./internal/...`.
package sidecarbuild
