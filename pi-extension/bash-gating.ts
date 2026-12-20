/**
 * Bash gating for Coconut's `run` tool — the classification that decides
 * whether a command runs silently or opens the `coconut://run` approval
 * dialog (issue #149).
 *
 * The classification is FAIL-CLOSED and runs in two stages:
 *
 *   1. Whole-command metacharacter scan. A command containing `$(`, a
 *      backtick, `<`, `>`, a bare `&`, or a newline is NEVER whitelisted —
 *      regardless of which segment carries the character, whether it sits
 *      inside quotes, and regardless of which whitelist entries apply
 *      (including `COCONUT_BASH_WHITELIST` extras and the `*` entry).
 *      These are the shell constructs that can hide command execution
 *      (substitution, redirection, backgrounding, extra commands on another
 *      line), so they are rejected outright instead of parsed. The scan is
 *      a conservative regex, not a shell parse: false positives (e.g. a
 *      quoted `>`) gate for approval — they never silently run.
 *
 *   2. Segment whitelist. The command is split on `&&`, `||`, `;`, `|`, and
 *      newlines. Every non-empty segment must (a) not start with a
 *      dangerous command word and (b) match a whitelist entry, or the whole
 *      command gates for approval.
 *
 * A whitelisted command skips `ctx.ui.confirm` entirely, so nothing may
 * reach that fast path without passing BOTH stages. This is an approval
 * heuristic, not a sandbox: it cannot stop a whitelisted program itself from
 * doing side effects (e.g. `find … -exec …`); tightening the curated list is
 * tracked separately in issue #150.
 */

// ---------------------------------------------------------------------------
// Stage 1: fail-closed metacharacter scan
// ---------------------------------------------------------------------------

/**
 * True when the raw command contains a shell construct the whitelist must
 * never see: `$(` or a backtick (command substitution), `<` or `>`
 * (redirection / heredocs), a bare `&` (background operator), or a newline.
 *
 * Deliberately quote-blind: `echo "$(ls)"` and `echo "a > b"` gate too.
 * Parsing quotes correctly is shell-parsing territory — a false positive
 * costs an approval prompt, a false negative is a security hole, so the
 * scan errs toward gating.
 *
 * A bare `&` is rejected rather than treated as a segment separator: a
 * background operator is not a safe conjunction, and splitting on it would
 * still let payloads like `ls & anything` through the fast path. `&&` is a
 * separator (stage 2), so `command.replace(/&&/g, "")` leaves any `&` that
 * is not part of a `&&` pair.
 */
export function containsForbiddenMetacharacters(command: string): boolean {
	if (command.includes("$(")) return true; // command substitution
	if (command.includes("`")) return true; // legacy command substitution
	if (command.includes("<") || command.includes(">")) return true; // redirection / heredocs
	if (command.includes("\n")) return true; // commands smuggled on another line
	return command.replace(/&&/g, "").includes("&"); // bare `&` (background operator)
}

// ---------------------------------------------------------------------------
// Stage 2: segment whitelist
// ---------------------------------------------------------------------------

// Read-only commands allowed to run without approval. A segment matches when
// it starts with an entry followed by end-of-segment or whitespace (e.g.
// "git status --short" matches "git status"). Note the entries themselves are
// a curated list whose side-effect-capable corners (find -exec, git branch -D)
// are tracked in issue #150 — this module only fixes the bypass, not the list.
export const DEFAULT_READ_ONLY = [
	"ls",
	"grep",
	"find",
	"cat",
	"head",
	"tail",
	"pwd",
	"wc",
	"file",
	"stat",
	"which",
	"echo",
	"git status",
	"git diff",
	"git log",
	"git show",
	"git branch",
];

// Leading command words that are never whitelisted.
const DANGEROUS_LEADING = /^(rm|rmdir|unlink|sudo|mv|chmod|chown|dd|mkfs)(\s|$)/;

/**
 * Split a command into segments on `&&`, `||`, `;`, `|`, and newlines.
 * Naive: does NOT understand shell quoting or escaping, so a quoted
 * separator (e.g. `echo "a && b"`) can split into two segments — another
 * conservative false positive that gates for approval. Bare `&` is not a
 * separator at all: `containsForbiddenMetacharacters` rejects any command
 * containing one before this splitter is ever reached (issue #149).
 */
export function splitSegments(command: string): string[] {
	return command.split(/&&|\|\||;|\||\n/);
}

export function isWhitelistedSegment(seg: string, whitelist: string[]): boolean {
	for (const prefix of whitelist) {
		if (prefix === "*") return true; // "*" allows everything that passed stage 1
		if (!seg.startsWith(prefix)) continue;
		// Prefix must be followed by end-of-segment or whitespace.
		if (seg.length === prefix.length || seg[prefix.length] === " " || seg[prefix.length] === "\t") {
			return true;
		}
	}
	return false;
}

export function isDangerousSegment(seg: string): boolean {
	if (DANGEROUS_LEADING.test(seg)) return true;
	// Defense in depth behind the stage-1 scan (which already rejects any
	// `>`): keep the per-segment redirection check as well. Any `>` outside
	// quotes gates the segment — a conservative false positive (`2>/dev/null`
	// on an otherwise read-only command) we accept rather than parsing shells.
	let inSingle = false;
	let inDouble = false;
	for (const ch of seg) {
		if (ch === "'" && !inDouble) inSingle = !inSingle;
		else if (ch === '"' && !inSingle) inDouble = !inDouble;
		else if (ch === ">" && !inSingle && !inDouble) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

/**
 * True when a command may run WITHOUT the approval dialog. Every caller must
 * route everything else through `ctx.ui.confirm` — nothing may skip the
 * dialog without passing the full check.
 */
export function isWhitelistedCommand(command: string, bashWhitelist: string[]): boolean {
	// Stage 1 runs first, on the raw command: forbidden metacharacters gate
	// the whole command regardless of segment, quotes, or whitelist entries.
	if (containsForbiddenMetacharacters(command)) return false;
	// Stage 2: every segment must be non-dangerous and whitelisted.
	for (const rawSegment of splitSegments(command)) {
		const seg = rawSegment.trim();
		if (seg === "") continue;
		if (isDangerousSegment(seg) || !isWhitelistedSegment(seg, bashWhitelist)) {
			return false;
		}
	}
	return true;
}

/**
 * Merge the curated defaults with the comma-separated `COCONUT_BASH_WHITELIST`
 * extras. Extras only widen stage 2; they can never bypass the stage-1
 * metacharacter rejection (issue #149).
 */
export function buildBashWhitelist(envValue: string): string[] {
	const extra = envValue
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	return [...DEFAULT_READ_ONLY, ...extra];
}