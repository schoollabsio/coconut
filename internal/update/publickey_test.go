package update

import (
	"encoding/hex"
	"fmt"
	"strings"
	"testing"

	"github.com/jedisct1/go-minisign"
)

// TestEmbeddedPublicKeysDecodes guards the pasted PublicKeys list in
// publickey.go: a typo in the paste-in compiles fine and would only surface
// at runtime as a silent fail-closed update verification. Parsing every
// entry here catches that in CI.
func TestEmbeddedPublicKeysDecodes(t *testing.T) {
	if len(PublicKeys) == 0 {
		t.Fatal("PublicKeys is empty; the updater would fail closed on every release")
	}

	for i, pkStr := range PublicKeys {
		pkStr := strings.TrimSpace(pkStr)
		t.Run(fmt.Sprintf("key%d", i), func(t *testing.T) {
			if pkStr == "" {
				t.Fatal("empty public key entry in PublicKeys")
			}
			pk, err := minisign.DecodePublicKey(pkStr)
			if err != nil {
				t.Fatalf("DecodePublicKey(PublicKeys[%d]) failed: %v", i, err)
			}

			// The decoded key must be non-empty: a zero KeyId or zero key
			// material means the entry was not really parsed as a minisign
			// key.
			var zeroKeyID [8]byte
			if pk.KeyId == zeroKeyID {
				t.Fatalf("PublicKeys[%d]: decoded public key has a zero KeyId; entry may be corrupt", i)
			}
			var zeroKey [32]byte
			if pk.PublicKey == zeroKey {
				t.Fatalf("PublicKeys[%d]: decoded public key has zero key material; entry may be corrupt", i)
			}

			// The KeyId in the untrusted comment header must match the
			// decoded key.
			parts := strings.SplitN(pkStr, "\n", 2)
			if len(parts) < 2 {
				t.Fatalf("PublicKeys[%d]: missing untrusted comment line", i)
			}
			const wantComment = "untrusted comment: minisign2 public key "
			if !strings.HasPrefix(parts[0], wantComment) {
				t.Fatalf("unexpected untrusted comment: %q", parts[0])
			}
			commentID := strings.TrimPrefix(parts[0], wantComment)
			// The minisign CLI renders the key ID with reversed byte order
			// relative to the raw decoded KeyId bytes.
			reversed := make([]byte, len(pk.KeyId))
			for j, b := range pk.KeyId {
				reversed[len(pk.KeyId)-1-j] = b
			}
			decodedID := strings.ToUpper(hex.EncodeToString(reversed))
			if !strings.EqualFold(commentID, decodedID) {
				t.Fatalf("PublicKeys[%d]: key ID in comment (%s) does not match decoded key (%s)",
					i, commentID, decodedID)
			}
		})
	}
}
