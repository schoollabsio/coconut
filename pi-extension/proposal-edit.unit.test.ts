/**
 * proposal-edit.unit.test.ts — `bun test pi-extension/proposal-edit.unit.test.ts`
 *
 * Direct unit coverage of the edit-application logic extracted from
 * coconut.ts (issue #248): the string helpers, applyProposalEdits (hashline
 * and legacy anchors, sequential application, ambiguity notes, unresolved-
 * anchor errors), and annotateReadResult (hash column computed from the FILE,
 * never from the output).
 *
 * The module under test is imported directly — no mock.module, no boot
 * harness — the same pattern workspace-path.test.ts and hashline.test.ts
 * follow.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { fileLineHashes } from "./hashline.ts";
import {
	annotateReadResult,
	applyProposalEdits,
	cleanPath,
	countOccurrences,
	preview,
	replaceFirst,
	toAbsolute,
} from "./proposal-edit.ts";

const tempRoots: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "coconut-pe-"));
	tempRoots.push(dir);
	return dir;
}

afterEach(() => {
	while (tempRoots.length > 0) {
		rmSync(tempRoots.pop()!, { recursive: true, force: true });
	}
});

describe("string helpers", () => {
	test("cleanPath strips a leading @ and leaves other paths alone", () => {
		expect(cleanPath("@src/app.ts")).toBe("src/app.ts");
		expect(cleanPath("src/app.ts")).toBe("src/app.ts");
		expect(cleanPath("/abs/path.ts")).toBe("/abs/path.ts");
		expect(cleanPath("@@weird")).toBe("@weird");
	});

	test("toAbsolute resolves relative against the cwd and keeps absolute paths", () => {
		expect(toAbsolute("/ws", "src/app.ts")).toBe(join("/ws", "src/app.ts"));
		expect(toAbsolute("/ws", "/other/file.ts")).toBe("/other/file.ts");
	});

	test("countOccurrences counts non-overlapping occurrences", () => {
		expect(countOccurrences("aaa", "a")).toBe(3);
		expect(countOccurrences("a-b-a", "a-")).toBe(1);
		expect(countOccurrences("abc", "z")).toBe(0);
		expect(countOccurrences("", "a")).toBe(0);
	});

	test("replaceFirst replaces only the first occurrence", () => {
		expect(replaceFirst("a-b-a", "a-", "X")).toBe("Xb-a");
	});

	test("replaceFirst keeps $-patterns in the replacement literal", () => {
		// String.replace would interpret "$&" as "the whole match"; the slice-
		// based implementation must not.
		expect(replaceFirst("a$&b", "$&", "X")).toBe("aXb");
		expect(replaceFirst("abc", "b", "$1")).toBe("a$1c");
	});

	test("replaceFirst leaves the haystack untouched when the needle is absent", () => {
		expect(replaceFirst("abc", "z", "X")).toBe("abc");
	});

	test("preview flattens newlines and truncates with an ellipsis", () => {
		expect(preview("a\nb")).toBe("a\\nb");
		expect(preview("x".repeat(80))).toBe("x".repeat(80));
		expect(preview("x".repeat(81))).toBe("x".repeat(80) + "…");
		expect(preview("short", 3)).toBe("sho…");
	});
});

describe("applyProposalEdits — hashline anchors", () => {
	test("a hash edit replaces the anchored line", () => {
		const content = "alpha\nbeta\ngamma\n";
		const hashes = fileLineHashes(content);
		const result = applyProposalEdits(content, [{ hash: hashes[1], newText: "BETA" }]);
		expect(result).toBe("alpha\nBETA\ngamma\n");
	});

	test("a hash edit with newText \"\" deletes the line, newline included", () => {
		const content = "alpha\nbeta\ngamma\n";
		const hashes = fileLineHashes(content);
		const result = applyProposalEdits(content, [{ hash: hashes[1], newText: "" }]);
		expect(result).toBe("alpha\ngamma\n");
	});

	test("endHash replaces the inclusive range", () => {
		const content = "one\ntwo\nthree\n";
		const hashes = fileLineHashes(content);
		const result = applyProposalEdits(content, [{ hash: hashes[0], endHash: hashes[1], newText: "1-2" }]);
		expect(result).toBe("1-2\nthree\n");
	});

	test("insert: before/after adds lines beside the anchor", () => {
		const content = "one\ntwo\n";
		const hashes = fileLineHashes(content);
		expect(applyProposalEdits(content, [{ hash: hashes[0], insert: "after", newText: "one-and-a-half" }])).toBe(
			"one\none-and-a-half\ntwo\n",
		);
		expect(applyProposalEdits(content, [{ hash: hashes[1], insert: "before", newText: "one-and-a-half" }])).toBe(
			"one\none-and-a-half\ntwo\n",
		);
	});

	test("an unknown hash fails with an actionable error, never a guess", () => {
		expect(() => applyProposalEdits("alpha\n", [{ hash: "zzzz", newText: "x" }])).toThrow(
			/no line matches hash "zzzz"/,
		);
	});

	test("an ambiguous hash fails instead of editing a guessed line", () => {
		const content = "dup\ndup\n";
		const hashes = fileLineHashes(content);
		// Both lines are identical, so the 4-char hash matches both.
		expect(() => applyProposalEdits(content, [{ hash: hashes[0], newText: "x" }])).toThrow(/ambiguous/);
	});

	test("a stale hash (line since changed) fails", () => {
		const before = "alpha\nbeta\n";
		const hashes = fileLineHashes(before);
		const after = "alpha\ngamma\n";
		expect(() => applyProposalEdits(after, [{ hash: hashes[1], newText: "delta" }])).toThrow(
			/no line matches hash/,
		);
	});
});

describe("applyProposalEdits — legacy exact-match anchors", () => {
	test("a legacy edit replaces the first exact occurrence", () => {
		const result = applyProposalEdits("alpha\nbeta\nalpha\n", [{ oldText: "alpha", newText: "omega" }]);
		expect(result).toBe("omega\nbeta\nalpha\n");
	});

	test("an oldText occurring multiple times is noted, not silently accepted", () => {
		const notes: string[] = [];
		applyProposalEdits("a\na\n", [{ oldText: "a", newText: "b" }], notes);
		expect(notes).toEqual(["edit #1: oldText occurred 2 times; replaced the first occurrence only"]);
	});

	test("an oldText that cannot be resolved throws with a preview of it", () => {
		expect(() => applyProposalEdits("alpha\n", [{ oldText: "zzz", newText: "x" }])).toThrow(
			'edit #1: oldText not found: "zzz"',
		);
	});

	test("deleting via legacy newText \"\"", () => {
		const result = applyProposalEdits("alpha\nbeta\n", [{ oldText: "beta\n", newText: "" }]);
		expect(result).toBe("alpha\n");
	});
});

describe("applyProposalEdits — sequential application", () => {
	test("later edits anchor against the file as it stands after earlier edits", () => {
		// The hash of "beta" stays valid after an earlier edit inserts a line
		// above it, because hashes identify lines by content, not by number.
		const content = "alpha\nbeta\n";
		const betaHash = fileLineHashes(content)[1];
		const result = applyProposalEdits(content, [
			{ oldText: "alpha", newText: "ALPHA", },
			{ hash: betaHash, newText: "BETA" },
		]);
		expect(result).toBe("ALPHA\nBETA\n");
	});

	test("an empty batch returns the content unchanged", () => {
		expect(applyProposalEdits("alpha\n", [])).toBe("alpha\n");
	});
});

describe("annotateReadResult", () => {
	test("prefixes output lines that verbatim match the file with the hash column", async () => {
		const dir = tempDir();
		writeFileSync(join(dir, "a.txt"), "alpha\nbeta\n");
		const result = (await annotateReadResult({ content: [{ type: "text", text: "alpha\nbeta" }] }, dir, "a.txt")) as {
			content: Array<{ type: string; text: string }>;
		};
		const hashes = fileLineHashes("alpha\nbeta\n");
		expect(result.content[0].text).toContain(hashes[0]);
		expect(result.content[0].text).toContain(hashes[1]);
		expect(result.content[0].text).not.toContain("[Showing");
	});

	test("non-text and non-matching output passes through untouched", async () => {
		const dir = tempDir();
		writeFileSync(join(dir, "a.txt"), "alpha\n");
		const result = (await annotateReadResult(
			{ content: [{ type: "text", text: "[Showing lines 1-1]" }, { type: "image" }] },
			dir,
			"a.txt",
		)) as { content: Array<{ type: string; text: string }> };
		expect(result.content[0].text).toBe("[Showing lines 1-1]");
	});

	test("a missing file passes the result through unannotated", async () => {
		const dir = tempDir();
		const input = { content: [{ type: "text", text: "whatever" }] };
		expect(await annotateReadResult(input, dir, "nope.txt")).toBe(input);
	});

	test("a cleanPath @-prefixed path is stripped before the read", async () => {
		const dir = tempDir();
		writeFileSync(join(dir, "a.txt"), "alpha\n");
		const result = (await annotateReadResult({ content: [{ type: "text", text: "alpha" }] }, dir, "@a.txt")) as {
			content: Array<{ type: string; text: string }>;
		};
		expect(result.content[0].text).toContain(fileLineHashes("alpha\n")[0]);
	});

	test("an offset read numbers lines by their real position", async () => {
		const dir = tempDir();
		writeFileSync(join(dir, "a.txt"), "alpha\nbeta\n");
		const result = (await annotateReadResult(
			{ content: [{ type: "text", text: "beta" }] },
			dir,
			"a.txt",
			2,
		)) as { content: Array<{ type: string; text: string }> };
		// The annotated column says "2" — the real 1-based line position.
		expect(result.content[0].text.startsWith("2\u2502")).toBe(true);
	});

	test("non-object and content-less results pass through", async () => {
		expect(await annotateReadResult(null, "/ws", "a.txt")).toBe(null);
		expect(await annotateReadResult({ nope: true }, "/ws", "a.txt")).toEqual({ nope: true });
		expect(await annotateReadResult({ content: "not an array" }, "/ws", "a.txt")).toEqual({ content: "not an array" });
	});
});

