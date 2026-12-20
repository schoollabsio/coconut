package update

// PublicKeys is the list of minisign public keys (issue #101) that the
// in-app updater verifies release artifacts against. It is embedded at
// compile time — no runtime key fetch, no key file to lose
// (docs/plans/update-feature-plan.md §3).
//
// Provenance: the first key below was generated 2026-12-20 with `minisign -G`
// on the maintainer's machine; the PRIVATE key lives outside the repo at
// ~/.config/minisign/coconut.key (never commit it) and is used only by
// scripts/release.sh to sign release archives. The public key is the
// paste-in step release.sh describes — it intentionally does not create or
// modify this file.
//
// This is a list-based design (issue #154): a release is accepted if ANY
// entry verifies the signature, so a new signing key can be rotated in by
// appending its public key here (and old keys dropped only once shipped
// binaries can no longer receive releases verified by them).
var PublicKeys = []string{
	// 3BFE5D2820E747BA — original release-signing key (#101).
	"untrusted comment: minisign2 public key 3BFE5D2820E747BA\nU0y6R+cgKF3+O5ACujfEY7B/ka/pBQuFJ7Po5U/ri3UXIUh5s2Fav9UF\n",
}
