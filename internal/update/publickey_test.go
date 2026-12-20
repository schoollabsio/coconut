package update

import (
	"encoding/hex"
	"fmt"
	"strings"
	"testing"

	"github.com/jedisct1/go-minisign"
)

// TestEmbeddedPublicKeyDecodes guards the pasted PublicKeys list in
// publickey.go: a typo in the paste-in compiles fine and would only surface
// at runtime as a silent fail-closed update verification. Parsing every
// entry here catches that in CI. The list must also be non-empty and free
// of empty/whitespace entries — verifyArtifact fails closed on all three
// (issue #154), so an empty paste would brick auto-update entirely.
func TestEmbeddedPublicKeyDecodes(t *testing.T) {
	if len(PublicKeys) == 0 {
		t.Fatal("PublicKeys is empty; paste-in step not completed (#101)")
	}
	for i, entry := range PublicKeys {
		t.Run(fmt.Sprintf("key-%d", i), func(t *testing.T) { testEmbeddedPublicKeyEntry(t, entry) })
	}
}

func testEmbeddedPublicKeyEntry(t *testing.T, publicKey string) {
	t.Helper()
	if strings.TrimSpace(publicKey) == "" {
		t.Fatal("empty or whitespace-only PublicKeys entry (verifyArtifact fails closed on it)")
	}
	pk, err := minisign.DecodePublicKey(publicKey)
	if err != nil {
		t.Fatalf("DecodePublicKey(entry) failed: %v", err)
	}

	// The decoded key must be non-empty: a zero KeyId or zero key material
	// means the constant was not really parsed as a minisign key.
	var zeroKeyID [8]byte
	if pk.KeyId == zeroKeyID {
		t.Fatal("decoded public key has a zero KeyId; constant may be corrupt")
	}
	var zeroKey [32]byte
	if pk.PublicKey == zeroKey {
		t.Fatal("decoded public key has zero key material; constant may be corrupt")
	}

	// The KeyId in the untrusted comment header must match the decoded key.
	parts := strings.SplitN(strings.TrimSpace(publicKey), "\n", 2)
	if len(parts) < 2 {
		t.Fatal("PublicKeys entry missing untrusted comment line")
	}
	const wantComment = "untrusted comment: minisign2 public key "
	if !strings.HasPrefix(parts[0], wantComment) {
		t.Fatalf("unexpected untrusted comment: %q", parts[0])
	}
	commentID := strings.TrimPrefix(parts[0], wantComment)
	// The minisign CLI renders the key ID with reversed byte order relative
	// to the raw decoded KeyId bytes.
	reversed := make([]byte, len(pk.KeyId))
	for i, b := range pk.KeyId {
		reversed[len(pk.KeyId)-1-i] = b
	}
	decodedID := strings.ToUpper(hex.EncodeToString(reversed))
	if !strings.EqualFold(commentID, decodedID) {
		t.Fatalf("key ID in comment (%s) does not match decoded key (%s)",
			commentID, decodedID)
	}
}
