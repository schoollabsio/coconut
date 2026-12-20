package update

// PublicKey is the minisign public key (issue #101) that the in-app updater
// verifies release artifacts against. It is embedded at compile time — no
// runtime key fetch, no key file to lose (docs/plans/update-feature-plan.md §3).
//
// Provenance: generated 2026-12-20 with `minisign -G` on the maintainer's
// machine; the PRIVATE key lives outside the repo at
// ~/.config/minisign/coconut.key (never commit it) and is used only by
// scripts/release.sh to sign release archives. The public key below is the
// paste-in step release.sh describes — it intentionally does not create or
// modify this file.
//
// This is a single-key design: rotating the signing key later strands
// already-shipped binaries (they can never verify new-key releases and fall
// back to the manual release page). The list-based rotation follow-up is
// tracked in issue #154.
const PublicKey = "untrusted comment: minisign2 public key 3BFE5D2820E747BA\nU0y6R+cgKF3+O5ACujfEY7B/ka/pBQuFJ7Po5U/ri3UXIUh5s2Fav9UF\n"
