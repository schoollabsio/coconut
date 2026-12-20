/**
 * workspace-path — canonicalize + containment for propose_edit targets (#151).
 *
 * propose_edit is the only channel through which the agent can modify files,
 * and its approval gate must judge the REAL target: a raw path can escape the
 * workspace via absolute paths, `..` traversal, or symlinks. Before any
 * read/diff/write the target is canonicalized — resolved against the workspace,
 * symlinks resolved (realpath the nearest existing ancestor, append the
 * un-existing tail, mirroring Go's filepath.EvalSymlinks in
 * internal/core/normalize.go) — so the approval wire payload, the backend's
 * diff/title, and the containment classification all speak about the same
 * real path.
 *
 * Dependency-free by design: pi-extension/ has no node_modules, so `bun test`
 * runs these helpers standalone (see workspace-path.test.ts).
 */

import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Canonicalize `p` against `base`: resolve (relative → absolute), then resolve
 * symlinks by realpath-ing the nearest EXISTING ancestor and appending the
 * un-existing tail. A missing target (the create case) canonicalizes to its
 * would-be real location instead of failing; an unreadable ancestor falls back
 * to the unresolved path rather than throwing.
 */
export async function canonicalizePath(base: string, p: string): Promise<string> {
	const abs = isAbsolute(p) ? p : resolve(base, p);

	// Walk up to the nearest existing ancestor, collecting the missing tail.
	let probe = abs;
	const tail: string[] = [];
	for (;;) {
		try {
			await stat(probe);
			break;
		} catch {
			const parent = dirname(probe);
			if (parent === probe) break; // filesystem root: nothing more to resolve
			tail.unshift(basename(probe));
			probe = parent;
		}
	}

	let real: string;
	try {
		real = await realpath(probe);
	} catch {
		real = probe;
	}
	return tail.length > 0 ? join(real, ...tail) : real;
}

/**
 * Containment check on CANONICAL paths: `target` is contained in `container`
 * when it IS the container or sits strictly inside it (segment-boundary safe —
 * `/work` contains `/work/a` but not `/workshop/a`).
 */
export function isContainedIn(container: string, target: string): boolean {
	const rel = relative(container, target);
	if (rel === "") return true; // the container itself
	if (isAbsolute(rel)) return false; // different drive/root
	return rel.split(sep)[0] !== "..";
}