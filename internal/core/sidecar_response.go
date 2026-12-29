package core

import (
	"github.com/jschool/coconut/internal/protocol"
	"github.com/jschool/coconut/internal/wire"
)

// ---------------------------------------------------------------------------
// Sidecar guard and response helpers
//
// "Is the sidecar up?" and the sidecar-start response were restated in every
// handler, and the copies had already drifted: two message variants for the
// identical guard, and two payload shapes that differ in whether they report
// workspace state. These helpers own each answer once; respondOK, respondErr
// and viaPi stay in commands.go, where the rest of the response plumbing
// lives.
//
// The extraction is behavior-preserving by design: every response byte a
// handler emits today — both pi_not_running message variants, both identity
// payload shapes, and every start mode — is still emitted, unchanged.
// ---------------------------------------------------------------------------

// piRunning is the single definition of the "sidecar up" condition: a client
// is installed AND the engine marks it up. e.pi and e.piUp are assigned
// together on the actor goroutine (see sidecar.go), so the two terms never
// disagree — naming the condition here keeps every handler reading the same
// answer instead of restating it.
func (e *Engine) piRunning() bool { return e.piUp && e.pi != nil }

// piResult is the single owner of the "pi result" response contract: on
// failure it answers "pi_internal_error" with the errString(err, resp.Err)
// precedence, and on success it answers respondOK with the caller-supplied
// payload. The four identical viaPi guards in commands.go and thinking.go
// each owned the code, the message precedence, and the response shape by
// hand; they now read the same answer here instead of restating it. Callers
// pass the success payload (rather than the helper building one) because the
// shapes differ per command: agent.rename and agent.cancel acknowledge with
// no payload, while agent.reset and agent.thinking.set answer with theirs.
//
// The variants that own deliberately different contracts — cmdAgentStart's
// prompt_rejected code and thinkingGetResponse's fallback message — are
// intentionally NOT routed through here: changing their wire behavior is
// out of scope for this refactor.
func piResult(cmd protocol.Command, resp wire.SidecarResponse, err error, okPayload any) []byte {
	if err != nil || !resp.Success {
		return respondErr(cmd, "pi_internal_error", errString(err, resp.Err))
	}
	return respondOK(cmd, okPayload)
}

// requirePiUp responds with pi_not_running carrying msg when the sidecar is
// not up, and reports whether it is up, so a handler reads:
//
//	if !e.requirePiUp(cmd, respond, "agent sidecar is not running") {
//		return
//	}
//
// The envelope is built here and only here: callers pass the message text,
// never the shape.
func (e *Engine) requirePiUp(cmd protocol.Command, respond chan []byte, msg string) bool {
	if e.piRunning() {
		return true
	}
	respond <- respondErr(cmd, "pi_not_running", msg)
	return false
}

// agentIdentityPayload builds the identity half of a sidecar start/restore
// response: {agentName, agentSlug}.
//
// The flag decides whether the response also reports workspace state, because
// both shapes are existing wire contracts and neither may change:
//
//	agentIdentityPayload(true)  → {"needsWorkspace": false, "agentName": …, "agentSlug": …}  (session.restore)
//	agentIdentityPayload(false) → {"agentName": …, "agentSlug": …}                         (agent.open, agent.reset)
//
// The reported value is always false: a start/restore response is only built
// once a sidecar has been started, so no workspace pick is pending.
func (e *Engine) agentIdentityPayload(needsWorkspace bool) map[string]any {
	payload := map[string]any{
		"agentName": e.state.agentName,
		"agentSlug": e.state.agentSlug,
	}
	if needsWorkspace {
		// Reported as false: a start/restore response is only built once a
		// sidecar has been started, so no workspace pick is pending.
		payload["needsWorkspace"] = false
	}
	return payload
}

// startSidecarAndRespond starts the sidecar and delivers exactly one response
// on the command channel: pi_start_failed (built here, once) on failure, or
// the bytes returned by the caller's success builder.
//
// The success response is the caller's because the shapes differ: the
// start/restore commands answer with the agent identity, while workspace.set
// answers with its pre-built inventory and a configuration save with the
// configuration payload. start mode is forwarded verbatim (slug, transcript
// path, and the caller's fresh flag), so a caller that asks for a fresh
// transcript still gets one instead of the agent's recorded session.
func (e *Engine) startSidecarAndRespond(cmd protocol.Command, respond chan []byte, slug, sessionFile string, fresh bool, success func() []byte) {
	e.startSidecarLocked(slug, sessionFile, fresh, func(err error) {
		if err != nil {
			respond <- respondErr(cmd, "pi_start_failed", err.Error())
			return
		}
		respond <- success()
	})
}
