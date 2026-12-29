/**
 * protocol.test.ts — `bun test pi-login/protocol.test.ts`
 *
 * Coverage for the exception-to-wire seam (issue #270): the frame a request
 * handler emits on success, the frame it emits when its work throws, and the
 * cancel rule that decides between "cancelled" and "error" on the login path.
 *
 * The module under test is imported directly and takes its frame writer as a
 * parameter, so the tests record frames into an array — no stdio, no pi SDK,
 * no process to spawn.
 */

import { describe, expect, test } from "bun:test";
import {
  createReply,
  errorMessage,
  isCancellation,
  type Frame,
  type Reply,
} from "./protocol.ts";

/** A reply whose frames land in an array instead of on stdout. */
function harness(): { reply: Reply; frames: Frame[] } {
  const frames: Frame[] = [];
  return { reply: createReply((frame) => frames.push(frame)), frames };
}

describe("the message rule", () => {
  test("an Error contributes its own message", () => {
    expect(errorMessage(new Error("nope"))).toBe("nope");
  });

  test("a value with no message falls back to the value itself", () => {
    expect(errorMessage("plain string")).toBe("plain string");
    expect(errorMessage(42)).toBe("42");
    expect(errorMessage(null)).toBe("null");
    expect(errorMessage(undefined)).toBe("undefined");
  });

  test("a message that is not a string is stringified", () => {
    expect(errorMessage({ message: 7 })).toBe("7");
  });
});

describe("the cancel rule", () => {
  test("a message that says cancel or abort is a cancellation", () => {
    expect(isCancellation(new Error("cancelled"))).toBe(true);
    expect(isCancellation(new Error("user aborted"))).toBe(true);
    expect(isCancellation(new Error("CANCELLED by user"))).toBe(true);
  });

  test("a message that says neither is not a cancellation", () => {
    expect(isCancellation(new Error("provider and key are required"))).toBe(false);
  });

  test("an abort signal fires even when the message says nothing", () => {
    expect(isCancellation(new Error("pi went quiet"), () => true)).toBe(true);
    expect(isCancellation(new Error("pi went quiet"), () => false)).toBe(false);
  });

  test("no abort signal to consult leaves the message rule in charge", () => {
    expect(isCancellation(new Error("user cancelled"))).toBe(true);
  });
});

describe("a request that succeeds", () => {
  test("the handler's payload is emitted under the type the caller asked for", async () => {
    const { reply, frames } = harness();
    await reply.answer("7", "status_result", async () => ({
      providers: [{ id: "github-copilot" }],
      credentials: [],
    }));

    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      type: "status_result",
      id: "7",
      providers: [{ id: "github-copilot" }],
      credentials: [],
    });
  });

  test("a handler that returns no payload still gets a frame carrying its id", async () => {
    const { reply, frames } = harness();
    await reply.answer("9", "ack", async () => ({}));

    expect(frames).toEqual([{ type: "ack", id: "9" }]);
  });

  test("the type and id are attached, so a payload can neither forget nor shadow them", async () => {
    const { reply, frames } = harness();
    // A payload that claims an id and a type of its own must lose: the
    // request's id is the one the Go router correlates the reply on.
    await reply.answer("11", "models_result", async () => ({
      id: "imposter",
      type: "ack",
      models: [],
    }));

    expect(frames[0]!.type).toBe("models_result");
    expect(frames[0]!.id).toBe("11");
    expect(frames[0]!["models"]).toEqual([]);
  });

  test("an id that arrives empty is still attached", async () => {
    const { reply, frames } = harness();
    await reply.answer("", "models_result", async () => ({ models: [] }));

    expect(frames[0]!["id"]).toBe("");
  });

  test("a synchronous handler is answered like an async one", async () => {
    const { reply, frames } = harness();
    await reply.answer("3", "ack", () => ({}));

    expect(frames).toEqual([{ type: "ack", id: "3" }]);
  });
});

describe("a request that throws", () => {
  test("the throw becomes an error frame carrying the request id", async () => {
    const { reply, frames } = harness();
    await reply.answer("2", "models_result", async () => {
      throw new Error("models.json is corrupt");
    });

    expect(frames).toEqual([
      { type: "error", id: "2", message: "models.json is corrupt" },
    ]);
  });

  test("the throw never escapes to the caller", async () => {
    const { reply } = harness();
    // A rejected promise here would surface as an unhandled rejection and take
    // the helper down mid-protocol; the frame is the only way out.
    await expect(
      reply.answer("2", "models_result", async () => {
        throw new Error("boom");
      }),
    ).resolves.toBeUndefined();
  });

  test("a thrown value that is not an Error still carries its message", async () => {
    const { reply, frames } = harness();
    await reply.answer("5", "ack", async () => {
      throw "plain string";
    });

    expect(frames).toEqual([{ type: "error", id: "5", message: "plain string" }]);
  });

  test("a handler that throws before returning anything still answers once", async () => {
    const { reply, frames } = harness();
    await reply.answer("1", "status_result", async () => {
      throw new Error("nope");
    });

    expect(frames).toHaveLength(1);
    expect(frames[0]!["type"]).toBe("error");
  });
});

describe("the cancel rule on the login path", () => {
  test("a rejection whose message says cancel becomes a cancelled frame", async () => {
    const { reply, frames } = harness();
    await reply.answer("4", "done", async () => {
      throw new Error("user cancelled the prompt");
    }, {
      classify: (e) => isCancellation(e),
    });

    expect(frames).toEqual([
      { type: "cancelled", id: "4", message: "user cancelled the prompt" },
    ]);
  });

  test("an abort signal that fired alone also becomes a cancelled frame", async () => {
    const { reply, frames } = harness();
    await reply.answer("4", "done", async () => {
      throw new Error("pi went quiet");
    }, {
      classify: (e) => isCancellation(e, () => true),
    });

    expect(frames).toEqual([{ type: "cancelled", id: "4", message: "pi went quiet" }]);
  });

  test("a failure with nothing to do with canceling stays an error frame", async () => {
    const { reply, frames } = harness();
    await reply.answer("4", "done", async () => {
      throw new Error("login already in progress");
    }, {
      classify: (e) => isCancellation(e, () => false),
    });

    expect(frames).toEqual([
      { type: "error", id: "4", message: "login already in progress" },
    ]);
  });

  test("a handler that opts out of the rule reports every failure as an error", async () => {
    const { reply, frames } = harness();
    // status/models/set_api_key/logout carry no cancel rule at all: the
    // word "cancelled" in their message must not change the frame type.
    await reply.answer("6", "status_result", async () => {
      throw new Error("user cancelled");
    });

    expect(frames).toEqual([{ type: "error", id: "6", message: "user cancelled" }]);
  });
});