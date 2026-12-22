package core

// pumpClient spawns the shared pair of goroutines that wire a sidecar client
// (pi sidecar or login helper) into the actor inbox (issue #228):
//
//  1. an event pump ranging over client.Events() and forwarding each event
//     into the inbox under an e.done guard, and
//  2. an exit watcher waiting on client.Exited() and posting a "gone" input
//     carrying client.ExitErr().
//
// The event/gone input wrapping differs per client (loginEventInput vs
// piEventInput, loginGoneInput vs piGoneInput), so it is supplied via the
// wrap closures; type inference at the call sites pins the parameters.
// Control flow, guards, and channel semantics are unchanged from the two
// inline copies this consolidates.
func pumpClient[TEvent any, TEventInput, TGoneInput interface{ coreInput() }](
	e *Engine,
	client interface {
		Events() <-chan TEvent
		Exited() <-chan struct{}
		ExitErr() error
	},
	wrapEvent func(TEvent) TEventInput,
	wrapGone func(error) TGoneInput,
) {
	go func() {
		for ev := range client.Events() {
			select {
			case e.inbox <- wrapEvent(ev):
			case <-e.done:
				return
			}
		}
	}()
	go func() {
		<-client.Exited()
		select {
		case e.inbox <- wrapGone(client.ExitErr()):
		case <-e.done:
		}
	}()
}
