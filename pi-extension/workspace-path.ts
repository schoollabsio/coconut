/**
 * workspace-path — canonicalization + containment for propose_edit targets.
 *
 * propose_edit is the only file-modification channel, so its target path must
 * be canonicalized (symlinks resolved, `..` collapsed) BEFORE any read,
 * edit-validation, or write — and the canonical result is what travels on the
 * approval wire, so the user approves the file that will actually be written,
 * not a look-alike spelling of it.
 *
 * Canonicalization: resolve against the workspace, then realpath the nearest
 * existing ancestor (so a symlinked file or a symlinked parent dir resolves
 * to where it really points) and append the un-existing tail verbatim. Kept
 * dependency-free (node:fs / node:path only) so `bun test` can exercise it
 * without the pi host.
 */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/**
 * Canonicalize a propose_edit target against the workspace root.
 *
 * Relative paths resolve against `cwd`; absolute paths are used as given.
 * The result is absolute, with every symlink component resolved: walk up from
 * the target to the nearest ancestor that exists, realpath it, and re-append
 * the un-existing tail (a create target may not exist yet, and its missing
 * suffix must survive verbatim). An ancestor that cannot be realpath'd (a
 * non-directory component, a broken link chain) keeps the lexically resolved
 * path — the write itself will fail on it, but containment still sees the
 * un-abbreviated spelling.
 */
export function canonicalizeTarget(cwd: string, p: string): string {
	const abs = isAbsolute(p) ? p : resolve(cwd, p);
	const tail: string[] = [];
	let cur = abs;
	for (;;) {
		try {
			const real = realpathSync(cur);
			return tail.length > 0 ? join(real, ...tail) : real;
		} catch {
			const parent = dirname(cur);
			if (parent === cur) {
				// Reached the filesystem root without a resolvable ancestor
				// (should not happen); keep the lexical resolution.
				return abs;
			}
			tail.unshift(basename(cur));
			cur = parent;
		}
	}
}

/**
 * True when `target` (already canonicalized) is the workspace itself or lies
 * inside it. String containment only — the caller canonicalizes first, so no
 * `..` or symlink spelling can survive here.
 */
export function isInsideWorkspace(target: string, workspace: string): boolean {
	const ws = workspace.length > 1 && workspace.endsWith(sep) ? workspace.slice(0, -1) : workspace;
	return target === ws || target.startsWith(ws + sep);
}