package update

import (
	"fmt"
	"os"
	"strings"

	"github.com/jedisct1/go-minisign"
)

// verifyArtifact checks the zip's minisign signature against the
// injected public-key LIST: the artifact verifies if ANY entry decodes
// and VerifyFromFile succeeds (key rotation, #154 — #101 lands the
// production list; tests inject fixture keys). Fail closed semantics:
// an empty list, an empty/whitespace entry, or any entry that fails to
// decode yields verification_failed — a bad entry is never skipped and
// the remaining keys verified against.
func verifyArtifact(zipPath, sigPath string, publicKeys []string) error {
	if len(publicKeys) == 0 {
		return newError(CodeVerificationFailed, "no public keys configured", nil)
	}
	keys := make([]minisign.PublicKey, 0, len(publicKeys))
	for i, entry := range publicKeys {
		if strings.TrimSpace(entry) == "" {
			return newError(CodeVerificationFailed,
				fmt.Sprintf("public key entry %d is empty", i), nil)
		}
		pk, err := minisign.DecodePublicKey(entry)
		if err != nil {
			return newError(CodeVerificationFailed,
				fmt.Sprintf("invalid public key (entry %d)", i), err)
		}
		keys = append(keys, pk)
	}
	sigText, err := os.ReadFile(sigPath)
	if err != nil {
		return newError(CodeVerificationFailed, "cannot read signature file", err)
	}
	sig, err := minisign.DecodeSignature(string(sigText))
	if err != nil {
		return newError(CodeVerificationFailed, "invalid signature file", err)
	}
	for _, pk := range keys {
		// A per-key mismatch (different key id, bad signature) is not a
		// hard error here — any-match semantics mean we keep trying the
		// remaining keys and fail closed at the end if none verified.
		ok, err := pk.VerifyFromFile(zipPath, sig)
		if err == nil && ok {
			return nil
		}
	}
	return newError(CodeVerificationFailed, "signature verification failed", nil)
}
