/**
 * workspace-path.test.ts — `bun test pi-extension/workspace-path.test.ts`
 *
 * propose_edit canonicalization + workspace containment (issue #151): absolute
 * paths, `..` traversal, symlinked files, symlinked parent directories, and
 * non-existent create targets — inside AND outside the workspace — must all
 * canonicalize to the file that would actually be written, and containment
 * must classify the result against the workspace.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { canonicalizeTarget, isInsideWorkspace } from "./workspace-path.ts";

const tempRoots: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "coconut-ws-"));
	tempRoots.push(dir);
	// Resolve the temp root itself: on some platforms (macOS /var → /private/var)
	// the OS hands back a symlinked tempdir, and canonicalizeTarget resolves
	// symlinks by design — expectations must be canonical too.
	return realpathSync(dir);
}

afterEach(() => {
	while (tempRoots.length > 0) {
		rmSync(tempRoots.pop()!, { recursive: true, force: true });
	}
});

describe("canonicalizeTarget", () => {
	test("relative in-workspace path resolves against the workspace", () => {
		const ws = tempDir();
		mkdirSync(join(ws, "src"), { recursive: true });
		expect(canonicalizeTarget(ws, "src/app.ts")).toBe(join(ws, "src/app.ts"));
	});

	test("absolute in-workspace path is unchanged", () => {
		const ws = tempDir();
		const target = join(ws, "src", "app.ts");
		expect(canonicalizeTarget(ws, target)).toBe(target);
	});

	test("absolute path outside the workspace is returned canonical, untouched", () => {
		const ws = tempDir();
		const outside = join(tempDir(), "etc", "passwd");
		expect(canonicalizeTarget(ws, outside)).toBe(outside);
	});

	test(".. relative path escapes lexically — canonicalization exposes it", () => {
		const base = tempDir();
		const ws = join(base, "project");
		mkdirSync(ws, { recursive: true });
		// '../outside.txt' resolves to the parent of the workspace.
		expect(canonicalizeTarget(ws, "../outside.txt")).toBe(join(base, "outside.txt"));
		// Nested '..' collapses fully.
		expect(canonicalizeTarget(ws, "src/../../outside.txt")).toBe(join(base, "outside.txt"));
	});

	test("symlinked file resolves to its real target outside the workspace", () => {
		const ws = tempDir();
		const outside = tempDir();
		const real = join(outside, "secret.txt");
		writeFileSync(real, "secret");
		symlinkSync(real, join(ws, "innocent.txt"));
		expect(canonicalizeTarget(ws, "innocent.txt")).toBe(real);
	});

	test("symlinked parent directory resolves outside the workspace", () => {
		const ws = tempDir();
		const outside = tempDir();
		mkdirSync(join(outside, "config"), { recursive: true });
		symlinkSync(join(outside, "config"), join(ws, "linkdir"));
		// Existing dir behind the symlink: resolved.
		expect(canonicalizeTarget(ws, "linkdir/app.conf")).toBe(join(outside, "config/app.conf"));
		// Un-existing tail under a symlinked dir: tail survives verbatim.
		expect(canonicalizeTarget(ws, "linkdir/new/app.conf")).toBe(join(outside, "config/new/app.conf"));
	});

	test("non-existent target inside the workspace keeps the un-existing tail", () => {
		const ws = tempDir();
		mkdirSync(join(ws, "src"), { recursive: true });
		expect(canonicalizeTarget(ws, "src/new/deep/file.ts")).toBe(join(ws, "src/new/deep/file.ts"));
	});

	test("non-existent target outside the workspace keeps the un-existing tail", () => {
		const ws = tempDir();
		const outside = tempDir();
		expect(canonicalizeTarget(ws, join(outside, "nope", "file.txt"))).toBe(join(outside, "nope/file.txt"));
	});

	test("symlinked workspace directory itself resolves through", () => {
		const base = tempDir();
		const real = join(base, "real-ws");
		mkdirSync(real, { recursive: true });
		const link = join(base, "link-ws");
		symlinkSync(real, link);
		expect(canonicalizeTarget(link, "file.txt")).toBe(join(real, "file.txt"));
	});

	test("dangling symlink inside the workspace canonicalizes to the outside target it would create", () => {
		const ws = tempDir();
		const outside = tempDir();
		const target = join(outside, "newfile.txt");
		// The link's target does not exist YET — but a write through the link
		// creates it (pinned below). Canonicalization must follow the dangling
		// link instead of keeping the benign in-workspace spelling, or the
		// write escapes the workspace while containment says "inside".
		symlinkSync(target, join(ws, "innocent.txt"));
		const canonical = canonicalizeTarget(ws, "innocent.txt");
		expect(canonical).toBe(target);
		expect(isInsideWorkspace(canonical, ws)).toBe(false);
		// Pin the premise: writing through the canonical path really creates
		// the outside file — the escape this regression guards against.
		writeFileSync(canonical, "created");
		expect(readFileSync(target, "utf8")).toBe("created");
	});

	test("dangling symlink chain resolves through every link to the outside target", () => {
		const ws = tempDir();
		const outside = tempDir();
		const target = join(outside, "deep", "target.txt");
		// a.txt -> b.txt (exists, itself dangling) -> outside/deep/target.txt.
		symlinkSync(target, join(ws, "b.txt"));
		symlinkSync(join(ws, "b.txt"), join(ws, "a.txt"));
		const canonical = canonicalizeTarget(ws, "a.txt");
		expect(canonical).toBe(target);
		expect(isInsideWorkspace(canonical, ws)).toBe(false);
	});

	test("missing tail under a dangling symlink survives on the outside target", () => {
		const ws = tempDir();
		// Dangling link to a directory that does not exist anywhere.
		symlinkSync("/nonexistent-coconut-dir", join(ws, "ghost"));
		const canonical = canonicalizeTarget(ws, "ghost/new/file.txt");
		expect(canonical).toBe(join("/nonexistent-coconut-dir", "new/file.txt"));
		expect(isInsideWorkspace(canonical, ws)).toBe(false);
	});

	test("symlink loop terminates on the lexical path; the write fails, creating nothing", () => {
		const ws = tempDir();
		symlinkSync(join(ws, "loopB"), join(ws, "loopA"));
		symlinkSync(join(ws, "loopA"), join(ws, "loopB"));
		// Unresolvable: canonicalization bails out to the lexical path rather
		// than spinning. The write is then refused by the host's own ELOOP
		// guard, so no file can be created through it anywhere.
		const canonical = canonicalizeTarget(ws, "loopA");
		expect(canonical).toBe(join(ws, "loopA"));
		expect(() => writeFileSync(canonical, "x")).toThrow();
		expect(existsSync(join(ws, "loopB"))).toBe(false);
	});
});

describe("isInsideWorkspace", () => {
	test("the workspace itself and nested paths are inside", () => {
		const ws = "/home/user/project";
		expect(isInsideWorkspace(ws, ws)).toBe(true);
		expect(isInsideWorkspace(join(ws, "src/app.ts"), ws)).toBe(true);
	});

	test("sibling directories sharing a prefix are outside", () => {
		const ws = "/home/user/project";
		expect(isInsideWorkspace("/home/user/project2/x", ws)).toBe(false);
		expect(isInsideWorkspace("/home/user/other", ws)).toBe(false);
		expect(isInsideWorkspace("/home", ws)).toBe(false);
	});

	test("trailing separator on the workspace does not create false negatives", () => {
		expect(isInsideWorkspace("/home/user/project/src", "/home/user/project/")).toBe(true);
		expect(isInsideWorkspace("/home/user/project", "/home/user/project/")).toBe(true);
	});

	test("canonicalized escape vectors classify outside", () => {
		const ws = "/home/user/project";
		// What "../outside.txt" canonicalizes to (see canonicalizeTarget above).
		expect(isInsideWorkspace("/home/user/outside.txt", ws)).toBe(false);
	});

	test("a workspace at the filesystem root contains every absolute path (no \"//\" prefix)", () => {
		// Review finding: with ws = "/" a naive ws+sep prefix becomes "//" and
		// EVERY absolute path classifies as outside — which would disable the
		// env-containment checks when "/" is opened as a workspace.
		expect(isInsideWorkspace("/", "/")).toBe(true);
		expect(isInsideWorkspace("/etc/hosts", "/")).toBe(true);
		expect(isInsideWorkspace("/home/user/project/src/app.ts", "/")).toBe(true);
	});
});
