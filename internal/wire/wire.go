// Package wire owns the type vocabulary shared by the JSONL RPC client
// seams: the two response envelopes (pi sidecar and coconut-login helper),
// the sidecar launch spec, and the event record.
//
// It is a leaf, types-only package: no behaviour, no process handling, no
// framing. Its only non-stdlib import is internal/jsonlclient, and only to
// re-export the event record (which stays declared there, because
// jsonlclient's generic API names it in three places).
//
// The layering is deliberate: adapters declare Client types whose method
// signatures return these contract types, and internal/core declares the
// client seams against them too. Neither the consumer nor the
// implementation owns the vocabulary, so a rename inside an adapter package
// can never ripple through a seam, and an alternative client only has to
// adopt the contract names instead of the implementation's.
package wire

import "github.com/jschool/coconut/internal/jsonlclient"

// Event is a single non-response JSONL record (agent events,
// extension_ui_request dialogs, helper ready/notify/prompt records, etc.).
// Raw carries the full record for the caller's normalizer.
//
// The type is declared in internal/jsonlclient, where the generic client
// machinery needs it (ClassResult[R].Event, Config[R].Classify,
// Client[R].Events), and re-exported here so the seam vocabulary has one
// neutral home.
type Event = jsonlclient.Event
