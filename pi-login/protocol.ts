// protocol.ts — the coconut-login stdio wire contract, in one module.
//
// internal/pilogin/pilogin.go routes every inbound frame by its "type" name and
// resolves a reply by its "id", so the frame shapes here are a contract with a
// real consumer: a frame type the Go router does not know, or a reply whose
// "id" never gets attached, silently stalls a client waiting for a matching
// frame.
//
// This module owns the rules that translate a thrown value into a frame — the
// message stringification and the cancel-detection rule — and the seam that
// applies them. helper.ts owns neither: each handler keeps only its domain
// logic and the payload of its own success frame.

/**
 * The frame types the Go router resolves by name (internal/pilogin).
 *
 * `ready`, `notify` and `prompt` are events. `done`, `ack`, `cancelled`,
 * `error`, `status_result` and `models_result` resolve a pending request by
 * `id` — see `responseTypes` in internal/pilogin/pilogin.go.
 */
export type FrameType =
  | "ready"
  | "notify"
  | "prompt"
  | "done"
  | "ack"
  | "cancelled"
  | "error"
  | "status_result"
  | "models_result";

/**
 * A frame on the wire. Only `type` is fixed by the contract — the payload
 * genuinely differs per request, which is why each handler supplies its own.
 */
export type Frame = { type: FrameType } & Record<string, unknown>;

/**
 * The message rule, in one place: a thrown value's own message when it has
 * one, the value itself otherwise.
 */
export function errorMessage(e: unknown): string {
  return String((e as { message?: unknown })?.message ?? e);
}

/**
 * The cancel rule, in one place: a failure reads as a cancellation when its
 * message says so, or when the caller's abort signal fired before pi ever
 * surfaced an abort in a message.
 */
export function isCancellation(e: unknown, aborted?: () => boolean): boolean {
  return /cancel|abort/i.test(errorMessage(e)) || aborted?.() === true;
}

/**
 * The one place a frame is put together, so the two keys the Go router
 * correlates on are attached by the seam and never by a handler.
 *
 * A payload carrying its own `id` or `type` is ignored rather than allowed to
 * shadow the request's: the request id is the one the reply is matched on.
 */
function frame(type: FrameType, id: string, payload: Record<string, unknown>): Frame {
  const body: Record<string, unknown> = { ...payload };
  delete body.type;
  delete body.id;
  return { type, id, ...body };
}

export interface ReplyOptions {
  /**
   * Whether a thrown value reads as a cancellation rather than a failure.
   *
   * Left out, the failure is reported as an "error" frame, which is what the
   * handlers that cannot be cancelled report.
   */
  classify?: (e: unknown) => boolean;
}

/**
 * The seam every request handler runs through, so that no handler carries its
 * own catch-and-emit block and a framing fix lands in one diff.
 */
export interface Reply {
  /**
   * Run `work` and write the frame its payload comes back under `type`.
   *
   * A throw is translated instead of propagating: the helper answers, and the
   * client waiting on `id` gets its frame either way.
   */
  answer(
    id: string,
    type: FrameType,
    work: () => Record<string, unknown> | Promise<Record<string, unknown>>,
    options?: ReplyOptions,
  ): Promise<void>;
}

/**
 * Build a {@link Reply} over a frame writer.
 *
 * The writer is a parameter rather than a `process.stdout` call, so the
 * exception-to-wire rule can be exercised without spawning the helper.
 */
export function createReply(write: (frame: Frame) => void): Reply {
  return {
    async answer(id, type, work, options) {
      try {
        write(frame(type, id, await work()));
      } catch (e) {
        // The message and the frame type are decided by the shared rules
        // above, never by a per-handler catch.
        write(frame(options?.classify?.(e) === true ? "cancelled" : "error", id, {
          message: errorMessage(e),
        }));
      }
    },
  };
}