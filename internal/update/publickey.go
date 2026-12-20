package update

// PublicKeys is the list of minisign public keys (.pub block content) the
// in-app updater verifies release artifacts against (issue #101 paste-in
// step, reshaped from a single constant into a list by issue #154 so the
// signing key can be rotated without a runtime key fetch). It is embedded
// at compile time — no runtime key fetch, no key file to lose
// (docs/plans/update-feature-plan.md §3).
//
// Provenance: key #1 was generated 2026-12-20 with `minisign -G` on the
// maintainer's machine; the PRIVATE key lives outside the repo at
// ~/.config/minisign/coconut.key (never commit it) and is used only by
// scripts/release.sh to sign release archives. This list is the paste-in
// step release.sh describes — it intentionally does not create or modify
// this file (a maintainer paste; never pre-created with a placeholder).
//
// Verification is any-match (an artifact signed by ANY entry verifies) but
// fail-closed: an empty list, an empty/whitespace entry, or an undecodable
// entry fails verification entirely (see verifyArtifact).
//
// Rotation playbook (issue #154):
//  1. Generate keypair #2 (keep keypair #1).
//  2. Ship a release embedding [key1, key2], signed with key1 — every
//     auto-updating client accepts it and lands on the new key set.
//  3. Subsequent releases are signed with key2 only.
//  4. Once step-2 versions are out of the field, drop key1 from this list.
var PublicKeys = []string{
	"untrusted comment: minisign2 public key 3BFE5D2820E747BA\nU0y6R+cgKF3+O5ACujfEY7B/ka/pBQuFJ7Po5U/ri3UXIUh5s2Fav9UF\n",
}
