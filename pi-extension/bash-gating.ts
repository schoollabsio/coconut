/**
 * bash-gating.ts — the `run` tool's approval whitelist (#149).
 *
 * Fail-closed design: whitelisted commands SKIP the approval dialog entirely,
 * so the whitelist must never be a path to arbitrary execution. Two rules
 * enforce that:
 *
 *   1. Metacharacter gate: a command containing a bare `&` (i.e. a `&` that
 *      is not part of `&&`), `$(`, a backtick, `<`, `>`, or a newline is
 *      NEVER whitelisted — no matter which segment it appears in, and no
 *      matter what `COCONUT_BASH_WHITELIST` adds. The scan deliberately
 *      ignores shell quoting: false positives gate for approval, and nothing
 *      that could smuggle in a second command ever runs silently.
 *   2. Exact-argv allowlist: each segment is tokenized and must match the
 *      allowlist as argv (not as a string prefix). `git status` must be the
 *      argv ["git", "status"] with only flags after it — a prefix match
 *      could be tricked by lookalike binaries or extra tokens.
 *
 * This is an approval heuristic, not a sandbox (whitelisted commands like
 * `find -exec` or `git diff --output=<file>` can still write/exec —
 * tightening those is tracked in #150). But anything that is not exactly on the allowlist goes
 * through the user via the `coconut://run` dialog, so the gate fails closed
 * instead of silently running commands it did not fully vet.
 */

// Read-only commands that are harmless with any arguments (their arguments
// are paths, patterns, or message text; the metacharacter gate above has
// already rejected anything that could execute a second command).
const READ_ONLY_COMMANDS = new Set([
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
]);

// Read-only `git` subcommands. Only flags may follow them — e.g.
// `git diff --stat` matches argv ["git", "diff", "--stat"]; `git status HEAD`
// does NOT (an unflagged extra token means "not the exact allowlisted
// invocation"). Ref-taking forms like `git show HEAD` therefore gate for
// approval too — a conservative false positive until #150 decides how git
// invocations are handled.
const GIT_READ_ONLY_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "branch"]);

// Leading command words that are never whitelisted, even via
// COCONUT_BASH_WHITELIST.
const DANGEROUS_LEADING = /^(rm|rmdir|unlink|sudo|mv|chmod|chown|dd|mkfs)(\s|$)/;

/**
 * Conservative scan for shell constructs that can smuggle a second command
 * into an otherwise-whitelisted invocation: a bare `&` (background operator;
 * `&&` sequences are legitimate compound commands and are excused), command
 * substitution (`$(...)` or backticks), redirection/heredocs (`<` or `>` —
 * including innocuous-looking `2>/dev/null`), and newlines. Deliberately
 * quote-agnostic: an occurrence anywhere in the command gates it.
 */
export function containsGatedMetacharacters(command: string): boolean {
	const withoutAndAnd = command.replaceAll("&&", "");
	return (
		withoutAndAnd.includes("&") ||
		command.includes("$(") ||
		command.includes("`") ||
		command.includes("<") ||
		command.includes(">") ||
		command.includes("\n")
	);
}

// Naive segment splitter: does NOT understand shell quoting or escaping —
// e.g. `echo "a && b"` splits into two segments. That is fine: the splitter
// only feeds the allowlist, so splitting more means more gating (never less).
// The metacharacter gate has already removed `&`, `$(...)`, backticks, `<`,
// `>`, and newlines from anything that can reach this point.
function splitSegments(command: string): string[] {
	return command.split(/&&|\|\||;|\||\n/);
}

function tokenizeSegment(seg: string): string[] {
	return seg.split(/\s+/).filter((tok) => tok.length > 0);
}

/**
 * Decide whether a command may run WITHOUT the `coconut://run` approval
 * dialog. `extraWhitelist` holds the COCONUT_BASH_WHITELIST entries (argv
 * prefixes, plus the special `*` meaning "everything not dangerous").
 *
 * Returns true only when the command contains no gated metacharacters and
 * every segment matches the exact-argv allowlist. Everything else is false
 * and must go through the approval dialog.
 */
export function isWhitelistedCommand(command: string, extraWhitelist: string[] = []): boolean {
	// Fail closed, first and unconditionally: no metacharacter-carrying
	// command is ever whitelisted, regardless of segment or extra whitelist.
	if (containsGatedMetacharacters(command)) return false;
	const allowEverything = extraWhitelist.includes("*"); // "*" allows everything not dangerous
	for (const rawSegment of splitSegments(command)) {
		const seg = rawSegment.trim();
		if (seg === "") continue;
		if (isDangerousSegment(seg)) return false;
		if (!allowEverything && !isAllowedArgv(tokenizeSegment(seg), extraWhitelist)) return false;
	}
	return true;
}

/** True when the tokenized segment matches the allowlist exactly (as argv). */
function isAllowedArgv(argv: string[], extraWhitelist: string[]): boolean {
	if (argv.length === 0) return false;
	const [cmd, ...rest] = argv;
	if (READ_ONLY_COMMANDS.has(cmd)) return true;
	if (cmd === "git" && GIT_READ_ONLY_SUBCOMMANDS.has(rest[0] ?? "")) {
		// `git <read-only-sub>` followed by flags only — no unflagged extras.
		return rest.slice(1).every((tok) => tok.startsWith("-"));
	}
	// COCONUT_BASH_WHITELIST entries match the argv prefix exactly (an entry
	// like "go test" needs argv ["go", "test", ...]); anything after the
	// entry's tokens is allowed, as the env var is an explicit operator opt-in.
	return extraWhitelist.some((entry) => matchesExtraEntry(entry, argv));
}

function matchesExtraEntry(entry: string, argv: string[]): boolean {
	const parts = tokenizeSegment(entry);
	if (parts.length === 0 || parts.length > argv.length) return false;
	return parts.every((part, i) => argv[i] === part);
}

/**
 * Decode the ANSI-C numeric escape sequences bash expands inside `$'...'`
 * (review finding on PR #152): octal `\NNN` (up to three digits), hex
 * `\xHH`, and Unicode `\uHHHH`/`\UHHHHHHHH`. Without this, `$'r\155'` or
 * `$'r\x6d'` de-quote to `r155`/`r6d` — innocuous-looking — while bash
 * executes `rm`. Decoding first means the dangerous-name check below sees
 * the same bytes the shell would run.
 */
function decodeAnsiCEscapes(word: string): string {
	// A decoded code point is never allowed to throw (an oversized `\U`
	// would otherwise crash the gate); invalid escapes fall back to the
	// unicode replacement character, which is not dangerous.
	const codePoint = (hex: string) => {
		const cp = parseInt(hex, 16);
		return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\uFFFD";
	};
	// Only inside `$'...'` spans; double quotes and bare words take no
	// ANSI-C escapes, so they are left untouched.
	return word.replace(/\$'((?:[^'\\]|\\[\s\S])*)'/g, (_m, body: string) => {
		return (
			body
				.replace(/\\([0-7]{1,3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)))
				.replace(/\\x([0-9a-fA-F]{1,2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
				.replace(/\\u([0-9a-fA-F]{1,4})/g, (_, hex: string) => codePoint(hex))
				.replace(/\\U([0-9a-fA-F]{1,8})/g, (_, hex: string) => codePoint(hex))
		);
	});
}

/**
 * Conservative de-quoting/de-escaping of a single command word: first decode
 * the ANSI-C numeric escapes inside `$'...'` spans (so `$'r\155'` becomes
 * `$'rm'` rather than `r155`), then remove a `$` sitting directly in front
 * of a quote character (bash's ANSI-C quoting `$'rm'` and locale translation
 * `$"sudo"` execute `rm`/`sudo`, not `$rm`), then every quote character and
 * backslash, whether or not a real shell would preserve some of them (e.g. a
 * backslash inside single quotes). That over-removal is intentional: it can
 * only make more words look dangerous, and extra gating costs an approval
 * dialog — it never skips one. This strip removes at least the characters the
 * shell removes for every quoting form that can reach here, so any dangerous
 * effective name (`rm`, `sudo`, ...) survives as the same dangerous name.
 * `$(` is excluded by the metacharacter gate before this runs; `$VAR`-style
 * variable indirection is a residual `*`-mode limitation tracked in #150,
 * not a quoting form this function claims to cover.
 */
function stripShellQuoting(word: string): string {
	return decodeAnsiCEscapes(word)
		.replace(/\$(?=['"])/g, "")
		.replace(/[\\'"]/g, "");
}

function isDangerousSegment(seg: string): boolean {
	if (DANGEROUS_LEADING.test(seg)) return true;
	// The shell strips quotes and backslash escapes before executing, so
	// `'rm' -rf /`, `"r\m" -rf /`, `s\udo ls` and `$'rm' -rf /` run rm/mv/sudo
	// just like their raw forms. The dangerous check must therefore also run
	// on the de-quoted/de-escaped leading word, not just the raw segment
	// (review findings on PR #152): otherwise the `*` fast path would
	// whitelist them.
	const firstWord = seg.split(/\s+/)[0] ?? "";
	if (DANGEROUS_LEADING.test(stripShellQuoting(firstWord))) return true;
	// Defense in depth: the metacharacter gate already rejects every `>`,
	// quoted or not; this quote-aware check is kept so the segment-level rule
	// stays correct if the gate is ever loosened.
	let inSingle = false;
	let inDouble = false;
	for (const ch of seg) {
		if (ch === "'" && !inDouble) inSingle = !inSingle;
		else if (ch === '"' && !inSingle) inDouble = !inDouble;
		else if (ch === ">" && !inSingle && !inDouble) return true;
	}
	return false;
}