/**
 * workspace-path.test.ts — `bun test pi-extension/workspace-path.test.ts`
 *
 * Canonicalization + containment for propose_edit targets (issue #151):
 * absolute paths, `..`-escaping relatives, symlinked files, symlinked parent
 * dirs, and non-existent targets inside and outside the workspace must all
 * canonicalize to the REAL path the containment check then classifies.
 */

import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { canonicalizePath, isContainedIn } from "./workspace-path.ts";

/** Fresh <root>/<a>/<b> sandbox; `root` is realpath-ed so symlinked temp
 *  roots (macOS /tmp → /private/tmp) never skew expectations. */
function sandbox(): { root: string; ws: string; outside: string; cleanup: string[] } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "coconut-ws-")));
	const ws = join(root, "ws");
	const outside = join(root, "outside");
	mkdirSync(join(ws, "sub"), { recursive: true });
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(ws, "file.txt"), "hello\n");
	writeFileSync(join(outside, "secret.txt"), "secret\n");
	return { root, ws, outside, cleanup: [root] };
}

describe("canonicalizePath", () => {
	test("relative in-workspace path resolves against the base", async () => {
		const { ws } = sandbox();
		expect(await canonicalizePath(ws, "file.txt")).toBe(join(ws, "file.txt"));
		expect(await canonicalizePath(ws, "sub/../file.txt")).toBe(join(ws, "file.txt"));
	});

	test("absolute in-workspace path is returned as itself (canonical)", async () => {
		const { ws } = sandbox();
		expect(await canonicalizePath(ws, join(ws, "sub", "..", "file.txt"))).toBe(join(ws, "file.txt"));
	});

	test("absolute path outside the workspace stays outside", async () => {
		const { ws, outside } = sandbox();
		expect(await canonicalizePath(ws, join(outside, "secret.txt"))).toBe(join(outside, "secret.txt"));
	});

	test("..-escaping relative paths land outside the workspace", async () => {
		const { ws, root } = sandbox();
		expect(await canonicalizePath(ws, "../outside/secret.txt")).toBe(join(root, "outside", "secret.txt"));
		expect(await canonicalizePath(ws, "sub/../../outside/secret.txt")).toBe(join(root, "outside", "secret.txt"));
	});

	test("a symlinked file resolves to its real target", async () => {
		const { ws, outside } = sandbox();
		symlinkSync(join(outside, "secret.txt"), join(ws, "linked.txt"));
		expect(await canonicalizePath(ws, "linked.txt")).toBe(join(outside, "secret.txt"));
	});

	test("a symlinked parent directory resolves to its real target", async () => {
		const { ws, outside } = sandbox();
		symlinkSync(outside, join(ws, "linkdir"));
		expect(await canonicalizePath(ws, "linkdir/secret.txt")).toBe(join(outside, "secret.txt"));
		// Same via a relative proposal.
		expect(await canonicalizePath(ws, "linkdir/../linkdir/secret.txt")).toBe(join(outside, "secret.txt"));
	});

	test("non-existent target INSIDE the workspace keeps its un-existing tail", async () => {
		const { ws } = sandbox();
		expect(await canonicalizePath(ws, "new/deep/file.txt")).toBe(join(ws, "new", "deep", "file.txt"));
	});

	test("non-existent target OUTSIDE the workspace keeps its un-existing tail", async () => {
		const { ws, root } = sandbox();
		expect(await canonicalizePath(ws, "../outside/new/file.txt")).toBe(join(root, "outside", "new", "file.txt"));
	});

	test("non-existent target under a symlinked parent resolves the parent", async () => {
		const { ws, outside } = sandbox();
		symlinkSync(outside, join(ws, "linkdir"));
		expect(await canonicalizePath(ws, "linkdir/created/now.txt")).toBe(join(outside, "created", "now.txt"));
	});

	test("the workspace root itself canonicalizes to its real path", async () => {
		const { ws } = sandbox();
		expect(await canonicalizePath(ws, ".")).toBe(realpathSync(ws));
	});
});

describe("isContainedIn", () => {
	test("the workspace root and anything inside it are contained", () => {
		const ws = "/work/ws";
		expect(isContainedIn(ws, ws)).toBe(true);
		expect(isContainedIn(ws, "/work/ws/file.txt")).toBe(true);
		expect(isContainedIn(ws, "/work/ws/sub/deep/file.txt")).toBe(true);
	});

	test("siblings and parents are NOT contained (segment-boundary safe)", () => {
		const ws = "/work/ws";
		expect(isContainedIn(ws, "/work")).toBe(false);
		expect(isContainedIn(ws, "/workshop/ws")).toBe(false); // prefix, not containment
		expect(isContainedIn(ws, "/work/ws-other")).toBe(false);
		expect(isContainedIn(ws, "/etc/passwd")).toBe(false);
	});
});