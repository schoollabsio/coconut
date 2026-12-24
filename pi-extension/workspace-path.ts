/**
 * workspace-path — canonicalization + containment for propose_edit targets.
 *
 * propose_edit is the only file-modification channel, so its target path must
 * be canonicalized (symlinks resolved, `..` collapsed) BEFORE any read,
 * edit-validation, or write — and the canonical result is what travels on the
 * approval wire, so the user approves the file that will actually be written,
 * not a look-alike spelling of it.
 *
 * Canonicalization: resolve against the workspace, then follow EVERY symlink
 * component to its target — including DANGLING links whose target does not
 * exist yet — and append the un-existing tail, so the canonical result is the
 * path a write would really create. Kept dependency-free (node:fs / node:path
 * only) so `bun test` can exercise it without the pi host.
 */

import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/** Generous cap on symlink hops while canonicalizing. Real link chains are
 *  shallow; the cap exists only to terminate pathological inputs. A write
 *  through such a path fails on the host's own ELOOP guard anyway, so no file
 *  can be created through it — the lexical fallback is safe there. */
const MAX_SYMLINK_HOPS = 255;

/**
 * Canonicalize a propose_edit target against the workspace root.
 *
 * Relative paths resolve against `cwd`; absolute paths are used as given.
 * The result is absolute, with every symlink component resolved: walk up from
 * the target collecting the un-existing tail; at each level, if realpath fails
 * but the entry itself is a symlink, FOLLOW the link to its target even when
 * that target is dangling (a write through a dangling symlink CREATES the
 * target file whenever its parent exists, so the canonical path must reflect
 * it, not keep the benign in-workspace spelling), then re-append the tail.
 *
 * If a component cannot be resolved at all (symlink loop, broken readlink,
 * a race that removes an entry mid-walk), the lexical resolution is kept:
 * the write is then attempted on that path and fails on the host exactly as
 * canonicalization could not — it cannot silently create a file somewhere
 * else, because the write follows the same unresolvable component.
 */
export function canonicalizeTarget(cwd: string, p: string): string {
	const abs = isAbsolute(p) ? p : resolve(cwd, p);
	const tail: string[] = [];
	let cur = abs;
	let hops = 0;
	for (;;) {
		try {
			const real = realpathSync(cur);
			return tail.length > 0 ? join(real, ...tail) : real;
		} catch {
			// realpath failed: either `cur` (or an ancestor) does not exist, or
			// it is a symlink whose resolution failed (dangling target, loop).
			let isLink = false;
			try {
				isLink = lstatSync(cur).isSymbolicLink();
			} catch {
				// `cur` itself does not exist as an entry: not a link here —
				// keep walking up; a dangling link will surface at its own level.
			}
			if (isLink && hops < MAX_SYMLINK_HOPS) {
				try {
					hops++;
					const tgt = readlinkSync(cur);
					cur = isAbsolute(tgt) ? tgt : resolve(dirname(cur), tgt);
					continue;
				} catch {
					// The link vanished between lstat and readlink (a race):
					// fall through to the walk-up, same as an unresolvable entry.
				}
			} else if (isLink) {
				// Pathological chain (a link loop): stop and keep the original
				// lexical spelling. The write fails on the host's own ELOOP
				// guard, so nothing can be created through it.
				return abs;
			}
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
 * `..` or symlink spelling can survive here. A workspace at the filesystem
 * root ("/") must not build a "//" prefix (every absolute path would classify
 * as outside): the separator is only appended when missing.
 */
export function isInsideWorkspace(target: string, workspace: string): boolean {
	const ws = workspace.length > 1 && workspace.endsWith(sep) ? workspace.slice(0, -1) : workspace;
	if (target === ws) return true;
	const prefix = ws.endsWith(sep) ? ws : ws + sep;
	return target.startsWith(prefix);
}
