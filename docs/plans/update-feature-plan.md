# Update Feature Plan — in-app version identity, release signing, and self-update

This is the design source for the update-feature chain (#100–#104). It defines the
five phases (A–E), their sequencing, the version-stamping approach, and the
minisign embedding approach.

## 1. Phases and issue mapping

| Phase | Scope                                                                | Issue |
|-------|----------------------------------------------------------------------|-------|
| A     | **Version identity** — stamp `main.version` via ldflags; expose it to the frontend via an `app.version` command (mirrored in `protocol.ts`). | #100  |
| B     | **Release script + minisign** — generate the minisign keypair once, tag/release automation, publish signed artifacts. | #101  |
| C     | **Backend updater** — `update.*` commands: check `releases/latest`, verify the minisign signature, drive the update. | #102  |
| D     | **Frontend** — surface the version (header chip / settings-modal version line) and update UI on top of A + C. | #103  |
| E     | **Tests** — integration/e2e coverage for the update flow.            | #104  |

### Sequencing

```text
A ──► (B, C in parallel) ──► D ──► E
```

- **A** blocks everything: the release script needs the stamped version, the
  updater needs it to compare against `releases/latest`, and the frontend needs
  it to display the version.
- **B** and **C** can proceed in parallel once A lands. (#101 does not formally
  depend on #100 in the issue graph but must reuse the same stamping logic so
  the release artifact and the binary agree on the version.)
- **D** needs A + C (version display + `update.*` commands).
- **E** needs B + C + D (a full end-to-end test requires a signed release, the
  updater, and the UI).

## 2. Version stamping approach (Phase A, #100)

Single source of truth: **git** at package time.

1. `scripts/package.sh` computes the version once:
   `git describe --tags --always --dirty`.
2. It exports it as `COCONUT_VERSION`; `build/darwin/Taskfile.yml` passes it to
   the actual `go build` via ldflags: `-X main.version=<value>` (added to the
   existing `-w -s`).
3. `main.version` is a string var in package `main` (`main.go`), defaulting to
   `"dev"` for plain dev builds. It is read by `app.go` and served to the
   frontend via the manager-level `app.version` command (no engine routing).

### Version string formats

| Build situation                        | `git describe` output        | Stamped `main.version` |
|----------------------------------------|------------------------------|------------------------|
| HEAD exactly on a tag                  | `v0.2.0`                     | `v0.2.0`               |
| Commits after the nearest tag (no tags yet: bare hash) | `6e88d6b` / `6e88d6b-dev` | `<hash>-dev`           |
| Dirty working tree                     | `...-dirty`                  | `<...>-dirty` (+ `-dev` if untagged) |
| git / repo unavailable                 | —                            | `dev-unknown` (never empty) |

The `-dev` suffix is appended by `package.sh` when HEAD is not exactly on a tag
(`git describe --tags --exact-match` fails), so untagged/dev builds are
unmistakable as non-releases. The repo has no tags yet, so every build stamped
through `package.sh` today carries the `-dev` marker.

**Follow-up (out of Phase A scope):** `0.1.0` is hard-coded as dev/release
metadata in `build/config.yml` (`info.version`), `frontend/package.json`, and
both `Info.*.plist` files. These constants are intentionally NOT conflated with
the stamped binary version; the release script (#101) owns the release-time
version, derived from the tag.

## 3. Minisign embedding approach (Phase B → C)

- The minisign **keypair is generated once, at release time** (#101); the
  private key lives outside the repo and is used only to sign release
  archives. The signing invocation is pinned for the Homebrew minisign 2.0.1
  CLI (#156): bootstrap with `minisign -G -s <secret> -p <public> -W`
  (secret `coconut.key` 0600, public `coconut.key.pub` 0644, under
  ~/.config/minisign/ or $MINISIGN_KEY), sign with
  `minisign -S -m <zip> -s <secret> -x <zip>.minisig -W`. The updater
  accepts either `<zip>.minisig` or `<zip>.minisig2` (`selectAssets` /
  `sigNameRe`); the release script pins `<zip>.minisig` and uses that name
  uniformly.
- The **public keys are pasted into `internal/update/publickey.go` as an
  embedded Go LIST** (compiled into the binary — no runtime key fetch, no key
  file to lose): `var PublicKeys = []string{ "<pub-key-1>", "<pub-key-2>" }`.
  A LIST of accepted keys (not a single constant) is what makes signing-key
  rotation possible without shipping a runtime key fetch (#154); the exact
  paste-in shape is pinned in `scripts/release.sh`.
- The backend updater (#102) verifies each downloaded artifact's signature
  against ANY entry of that embedded list using
  `github.com/jedisct1/go-minisign` — verification is fail closed: an empty
  list, an empty/whitespace entry, or an undecodable entry all yield
  `verification_failed` (a bad entry is never skipped and the rest verified
  against).
- **Fallback:** if verification cannot be performed (or the update flow fails
  for any reason), the universal fallback is `OpenReleasePage` — open the
  GitHub release page in the user's browser and let them install manually.

### Signing-key rotation playbook (#154 — documented, not implemented)

Embedded public keys can never be revoked at runtime; rotation relies on
re-shipped binaries:

1. Generate keypair #2 (`minisign -G`); the private key lives outside the repo.
2. Ship a release embedding `[key1, key2]` in `internal/update/publickey.go`,
   signed with key1 — versions already in the field (which embed `[key1]`)
   still accept it.
3. Subsequent releases are signed with key2 only (still embedding
   `[key1, key2]` for a while if desired).
4. Once step-2 versions (the ones that can only verify key1) are no longer in
   the field, drop key1 from the embedded list — sign with key2 alone.

## 4. Shared surfaces

`internal/protocol/protocol.go` and `frontend/src/protocol.ts` are manually
mirrored and must change in the same PR. Phase C (#102) adds `update.*`
command constants and payload types to both sides — they are deliberately NOT
pre-added in Phase A.