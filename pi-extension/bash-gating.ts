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
 *   3. Option-aware curation (#150): several default-allowlisted commands are
 *      NOT harmless with arbitrary options — `find` can exec/delete/write
 *      files (`-exec`, `-delete`, `-fls`, ...), `git diff` can write a file
 *      (`--output=<file>`), and `git branch` can delete/move/copy branches
 *      (`-D`, `--delete`, `--move`, ...). Those commands are matched against
 *      per-command curated safe-flag sets instead of "any arguments": any
 *      option outside the curated set gates for approval. The inert commands
 *      (`ls`, `grep`, `cat`, ...) keep their any-argument behavior, and
 *      anything outside the allowlist still gates.
 *
 * This is an approval heuristic, not a sandbox: `COCONUT_BASH_WHITELIST`
 * extras (especially `*`) are an explicit operator opt-in for OTHER commands,
 * and `$VAR` indirection is not resolved here. Known exec wrappers (`sh`/
 * `bash`/… with `-c`, interpreters, `command`, `env`, `nohup`, `xargs`,
 * `exec`, …) never match extras or `*` at all, and git global options are
 * resolved before the curated subcommand spec (#167 review round 2) — with
 * the config-injecting ones (`-c`, `--config-env`) rejected outright, since
 * they can make a "read-only" subcommand run an external program (#167
 * review round 3, finding 1). The wrapper denylist is a best-effort blocklist
 * and NOT exhaustive: an unlisted interpreter or runner can still execute
 * arbitrary code under the `*` opt-in, which remains an explicit operator
 * choice (README, Limitations). But within the default allowlist the
 * silent-run path fails closed: every write/exec-capable option of a
 * default-allowlisted command reaches the user via the `coconut://run`
 * dialog, regardless of extras, whether the command is spelled with a path
 * prefix (`/usr/bin/git branch -D …`) or bare.
 *
 * Curation also fails closed on the shell constructs that reshape argv AFTER
 * tokenization (PR #167 review round 4): tokens carrying expansion syntax
 * (`$VAR`, `${...}`, `{a,b}` brace expansion — which field-split or expand
 * into smuggled options like `$IFS-delete` → `-delete`) are never inert
 * operands of a curated command (finding 1), and segment splitting is
 * quote/escape-aware so an escaped `\;` stays a literal find argument instead
 * of masquerading as a command separator (finding 2). Round 5 extended both
 * rules: the expansion fail-closed now covers the curated GIT arguments too
 * (including `--flag=value` value parts and skipped global-option values —
 * `git diff --unified=$IFS--output=/tmp/x` field-splits into
 * `--output=/tmp/x` at exec time), and the segment splitter is ANSI-C-quote
 * aware so `\'` inside `$'...'` does not fake-close the quote and hide a real
 * `;` separator (`echo $'foo\''; touch /tmp/pwned`). Round 6 gated glob
 * metacharacters (`*?[`) in find OPERAND position; round 7 extended the glob
 * fail-closed to find PREDICATE VALUES: a value word with an unquoted glob
 * pathname-expands into however many words the shell matches, and the extra
 * words land in find's expression position — `find . -name *-exec touch /tmp/x
 * \;` expands (given matching filenames like `!-exec` and `-exec`) to
 * `-name !-exec -exec touch /tmp/x ;`, executing the smuggled `-exec`.
 * The value gate is quote-aware on the RAW token, so legitimate quoted
 * patterns (`-name '*.ts'`) stay silent while unquoted `*-exec` gates.
 */

// Commands that are inert with any arguments (their arguments are paths,
// patterns, or message text; the metacharacter gate above has already
// rejected anything that could execute a second command, and none of these
// carry write/exec-capable options of their own). NOTE: `find` is NOT here —
// it can exec/delete/write files, so it gets its own curated option set
// below (#150).
const INERT_COMMANDS = new Set([
	"ls",
	"grep",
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

// ---------------------------------------------------------------------------
// find: curated safe options (#150).
//
// `find` is the one default-allowlisted command whose OPTIONS can write or
// exec: `-exec`/`-execdir`/`-ok`/`-okdir` run a command, `-delete` removes
// files, and `-fls`/`-fprint`/`-fprint0`/`-fprintf` write to a file. None of
// those are in the curated sets below, so any of them — or any other unknown
// option — gates for approval. Unflagged tokens are paths/patterns (read-only
// operands). Predicates that take a value consume the following token as
// their value; a value starting with `-` (other than a numeric bound like
// `-5` in `-mtime -5`) gates rather than being misread as an option.
// ---------------------------------------------------------------------------

// Value-taking predicates: the token after them is the predicate's operand.
const FIND_VALUE_PREDICATES = new Set([
	"-name",
	"-iname",
	"-path",
	"-ipath",
	"-regex",
	"-iregex",
	"-lname",
	"-ilname",
	"-type",
	"-xtype",
	"-mtime",
	"-mmin",
	"-atime",
	"-amin",
	"-ctime",
	"-cmin",
	"-newer",
	"-newermt",
	"-newerct",
	"-newerat",
	"-anewer",
	"-cnewer",
	"-used",
	"-size",
	"-perm",
	"-links",
	"-inum",
	"-uid",
	"-gid",
	"-user",
	"-group",
	"-fstype",
	"-samefile",
	"-samefiles",
	"-maxdepth",
	"-mindepth",
	"-printf",
	"-context",
]);

// Boolean predicates, read-only actions, and expression operators. Explicitly
// ABSENT (write/exec-capable — always gate): -exec, -execdir, -ok, -okdir,
// -delete, -fls, -fprint, -fprint0, -fprintf.
const FIND_SAFE_FLAGS = new Set([
	// read-only output actions
	"-print",
	"-print0",
	"-ls",
	// traversal controls
	"-prune",
	"-quit",
	"-depth",
	"-mount",
	"-xdev",
	"-noleaf",
	"-daystart",
	"-ignore_readdir_race",
	"-noignore_readdir_race",
	// constant tests
	"-true",
	"-false",
	"-empty",
	// expression operators
	"-not",
	"-o",
	"-a",
	// value-taking predicates (see FIND_VALUE_PREDICATES)
	...FIND_VALUE_PREDICATES,
]);

/**
 * True when a token contains shell expansion syntax the shell resolves
 * BEFORE find/git ever sees it (PR #167 review round 4, finding 1; extended
 * to the git path in round 5, finding 1). The curation treats non-`-`
 * tokens as inert path/pattern operands (find), or accepts `--flag=value`
 * forms on the strength of their flag part (git), which is wrong for
 * expansion-carrying tokens: `$IFS-delete` is field-split on the (default)
 * IFS into a leading `-delete` word, `${IFS}-exec touch x` likewise becomes
 * `-exec touch x`, `{,-}delete` brace-expands into `delete -delete`, and
 * `--unified=$IFS--output=/tmp/x` field-splits into `--unified=` plus
 * `--output=/tmp/x` at exec time. The
 * metacharacter gate already rejects `$(` and backticks, but `$VAR`,
 * `${...}`, and brace/field expansion are NOT covered there — so within
 * curated arguments these fail closed: an expansion-carrying token is never
 * an inert operand, never a curated flag, and never a predicate value.
 */
function containsShellExpansion(tok: string): boolean {
	return /[$`{}()]/.test(tok);
}

/**
 * Expansion check for the curated GIT path (#167 review round 5, finding 1).
 * Same fail-closed idea as `containsShellExpansion`, minus bare parentheses:
 * git's own formatting/predicate syntax legitimately contains `(`/`)` INSIDE
 * a word (`--format=%(refname)`, `--grep='^(fix|feat)'`), and the shell only
 * treats parentheses specially at word boundaries — mid-word they are literal
 * text, so they cannot reshape git's argv. `$`, backticks, and `{`/`}` are
 * the constructs that can expand or field-split a token into new words
 * (`$(...)` and backticks are already rejected by the metacharacter gate; the
 * rest fail closed here).
 */
function containsGitExpansion(tok: string): boolean {
	return /[$`{}]/.test(tok);
}

/**
 * Glob metacharacter check for the curated FIND path (#167 review round 6,
 * blocking finding). `*`, `?`, and `[` are pathname-expansion syntax for the
 * shell in operand position: `find . *-delete` expands to every file matching
 * the pattern — and if a matching word starts with `-` (or a match combines
 * with adjacent words, e.g. `find . *-exec touch /tmp/x \;` field-shapes into
 * `-exec ...`), the expanded argv is NOT what the curation classified. The
 * round-4 `containsShellExpansion` gate does not cover these metacharacters,
 * so operand/expression positions fail closed on them here.
 *
 * SCOPE (round 7): this de-quoted check applies to tokens in
 * operand/expression position. Predicate VALUES are additionally checked via
 * `hasUnquotedGlobMetacharacter` on the RAW token — a de-quoted value check
 * would false-positive every legitimate quoted pattern (`-name '*.ts'`),
 * while the RAW check distinguishes shell-expanded `*-exec` from literal
 * `'*.ts'`. Git's curated path needs no equivalent: any non-`-` token there
 * gates, so a glob-carrying operand can never slip through as inert.
 */
function containsGlobMetacharacter(tok: string): boolean {
	return /[*?[]/.test(tok);
}

/**
 * Quote-aware glob check for the RAW (pre-de-quote) token (#167 review
 * round 7, blocking finding). `*`, `?`, and `[` are pathname-expansion
 * syntax ONLY when they are unquoted and unescaped: the shell leaves
 * `'*.ts'`, `"*.ts"`, and `\*-exec` as literal words, but expands a bare
 * `*-exec` into every matching filename — possibly MULTIPLE words, whose
 * extras land wherever the word sat in argv. In a find predicate-VALUE slot
 * the extras land in expression position, where find parses them as
 * options/actions: with files `!-exec` and `-exec` present (names a
 * malicious repo can contain), `find . -name *-exec touch /tmp/x \;`
 * expands to `find . -name !-exec -exec touch /tmp/x ;` — verified
 * end-to-end to execute the smuggled command while the round-6 gate
 * whitelisted it (the value branch skipped the glob check).
 *
 * The scanner mirrors the shell's quoting rules — single quotes (no escapes
 * inside), double quotes, ANSI-C `$'...'` spans, and backslash escapes
 * outside single quotes — and fails closed on an unterminated quote (bash
 * would refuse such a line outright, but the gate does not rely on that).
 */
function hasUnquotedGlobMetacharacter(rawTok: string): boolean {
	let inSingle = false;
	let inDouble = false;
	let inAnsiC = false;
	for (let i = 0; i < rawTok.length; i++) {
		const ch = rawTok[i];
		if (inAnsiC) {
			// Inside $'...': backslash escapes are live (same rule as the
			// segment splitter), so `\*` here is a literal and consumes its
			// next character.
			if (ch === "\\") i++;
			else if (ch === "'") inAnsiC = false;
			continue;
		}
		if (ch === "$" && !inSingle && !inDouble && rawTok[i + 1] === "'") {
			inAnsiC = true;
			i++;
			continue;
		}
		if (ch === "\\" && !inSingle) {
			i++; // escaped character is literal: `\*` never pathname-expands
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			continue;
		}
		if ((ch === "*" || ch === "?" || ch === "[") && !inSingle && !inDouble) {
			return true; // unquoted glob metacharacter: the shell expands it
		}
	}
	// Unterminated quote: fail closed rather than vouch for a word whose
	// quoting the scan could not balance.
	return inSingle || inDouble || inAnsiC;
}

/**
 * One tokenized word, carrying BOTH forms the curation needs: `value` (the
 * de-quoted/de-escaped word — what the shell will pass in argv) and `raw`
 * (the word exactly as written — what the shell will EXPAND). `unquotedGlob`
 * is true when the raw word carries `*?[` outside quotes/escapes, i.e. the
 * shell may replace it with a different (possibly multiple) set of words
 * before the command ever runs (#167 review round 7).
 */
type SegmentToken = {
	raw: string;
	value: string;
	unquotedGlob: boolean;
};

function isFindAllowed(tokens: SegmentToken[]): boolean {
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		// Fail closed on expansion BEFORE any operand/flag classification
		// (#167 review round 4, finding 1): `$IFS-delete` and friends are not
		// inert operands.
		if (containsShellExpansion(tok.value)) return false;
		if (!tok.value.startsWith("-")) {
			// Paths/patterns in operand position fail closed on glob
			// metacharacters (#167 review round 6): pathname expansion can
			// reshape the argv (`*-exec`, `?-delete`, `[a-z]-delete`) after the
			// gate has classified it as an inert operand.
			if (containsGlobMetacharacter(tok.value)) return false;
			continue;
		}
		if (FIND_VALUE_PREDICATES.has(tok.value)) {
			// Consume the predicate's operand. An operand starting with `-`
			// (other than a numeric bound like `-5`) gates: it could be a
			// smuggled option rather than a value. An expansion-carrying value
			// gates too (round 4, finding 1). An UNQUOTED glob in the value
			// gates as well (round 7, blocking finding): pathname expansion
			// can turn one value word into several, and the extra words land
			// in expression position where find parses them as actions —
			// `find . -name *-exec touch /tmp/x \;` execs the smuggled `-exec`
			// when the shell matches `*-exec` against filenames like `!-exec`
			// and `-exec`. The check is quote-aware on the RAW token, so
			// legitimate quoted patterns (`-name '*.ts'`, `"*.md"`) and
			// escaped globs (`\*-exec`) stay silent.
			const valueTok = tokens[++i];
			if (valueTok === undefined) return false;
			const value = valueTok.value;
			if (
				valueTok.unquotedGlob ||
				containsShellExpansion(value) ||
				(value.startsWith("-") && !/^\d/.test(value.slice(1)))
			) {
				return false;
			}
			continue;
		}
		if (!FIND_SAFE_FLAGS.has(tok.value)) return false;
	}
	return true;
}

// ---------------------------------------------------------------------------
// git read-only subcommands: curated flag sets (#150).
//
// Each curated subcommand accepts only options from its own set. The sets
// contain output/formatting/predicate flags only — nothing that writes a
// file, mutates a ref, or runs an external tool. In particular, ABSENT (and
// therefore gated): `git diff --output=<file>` (writes a file),
// `--ext-diff`/`--textconv` (run external tools), and every `git branch`
// mutating flag (-d/--delete, -D, -m/--move, -M, -c/--copy, -C, -f/--force,
// --track, -u/--set-upstream-to, --unset-upstream, --edit-description,
// --create-reflog). Value-taking flags accept the `--flag=value` form or
// appear bare; a space-separated value is an unflagged token and gates (it
// may be a ref or a file path the flag would act on). `git show`/`git log`
// additionally accept HEAD-relative refs so `git show HEAD` stays silent.
// ---------------------------------------------------------------------------

// Shared output-only flags for the diff-producing subcommands.
const DIFF_OUTPUT_FLAGS = [
	"--stat",
	"--shortstat",
	"--numstat",
	"--name-only",
	"--name-status",
	"--summary",
	"--patch",
	"-p",
	"--quiet",
	"-s",
	"--no-patch",
	"--raw",
	"--color",
	"--no-color",
	"--no-ext-diff",
];

type GitSubcommandSpec = {
	// Flags allowed as exact, standalone tokens.
	flags: Set<string>;
	// Flags that may take a value: bare (`--porcelain`) or `--flag=value`.
	// A space-separated value is an unflagged token and gates.
	valueFlags: Set<string>;
	// Allow HEAD-relative refs (HEAD, @, HEAD~N, HEAD^N) as operands.
	headRefs: boolean;
	// Allow numeric shorthand like `-5` (git log's --max-count).
	numericShort: boolean;
};

function gitSpec(flags: string[], valueFlags: string[], headRefs = false, numericShort = false): GitSubcommandSpec {
	return {
		flags: new Set(flags),
		valueFlags: new Set(valueFlags),
		headRefs,
		numericShort,
	};
}

const GIT_SUBCOMMAND_SPECS: Record<string, GitSubcommandSpec> = {
	status: gitSpec(
		["--short", "-s", "--branch", "-b", "--show-stash", "--column", "--no-column", "--renames", "--no-renames"],
		["--porcelain", "--ignored", "--ignore-submodules", "--untracked-files", "-u"],
	),
	diff: gitSpec(
		[
			...DIFF_OUTPUT_FLAGS,
			"--cached",
			"--staged",
			"--check",
			"--ignore-all-space",
			"-w",
			"--ignore-space-change",
			"-b",
			"--ignore-space-at-eol",
			"--ignore-cr-at-eol",
			"--ignore-blank-lines",
			"--minimal",
			"--histogram",
			"--patience",
			"--function-context",
			"-W",
		],
		["--unified", "-U"],
	),
	log: gitSpec(
		[
			...DIFF_OUTPUT_FLAGS,
			"--oneline",
			"--graph",
			"--decorate",
			"--no-decorate",
			"--all",
			"--branches",
			"--tags",
			"--remotes",
			"--abbrev-commit",
			"--no-abbrev-commit",
			"--no-merges",
			"--merges",
			"--first-parent",
			"--reverse",
		],
		["--pretty", "--format", "--grep", "--author", "--committer", "--since", "--until", "--after", "--before", "--date"],
		true, // HEAD-relative refs
		true, // numeric shorthand (-5)
	),
	show: gitSpec(
		[...DIFF_OUTPUT_FLAGS, "--oneline", "--graph", "--decorate", "--no-decorate", "--abbrev-commit", "--no-abbrev-commit"],
		["--pretty", "--format", "--unified", "-U"],
		true, // HEAD-relative refs: `git show HEAD` stays silent
	),
	branch: gitSpec(
		[
			"-l",
			"--list",
			"-a",
			"--all",
			"-r",
			"--remotes",
			"--show-current",
			"--color",
			"--no-color",
			"-q",
			"--quiet",
			"-v",
			"--verbose",
			"-i",
			"--ignore-case",
			"-z",
		],
		// Listing-only value flags. Every mutating flag is absent by design:
		// -d/--delete, -D, -m/--move, -M, -c/--copy, -C, -f/--force, --track,
		// -u/--set-upstream-to, --unset-upstream, --edit-description,
		// --create-reflog — all gate.
		["--merged", "--no-merged", "--sort", "--column", "--format", "--points-at", "--abbrev"],
	),
};

// Git global options that may appear BEFORE the subcommand (PR #167 review
// round 2, finding 1). They do not change WHICH subcommand runs, so the
// curated spec must still apply after them: `git --no-pager diff
// --output=<f>` has to hit the same curated `diff` spec as `git diff
// --output=<f>`, or the spec lookup misses and extras/`*` re-open the
// silent write/exec hole. A leading option outside these sets fails closed
// (gates) rather than risk a spec miss.
//
// ONLY config/repository-INDEPENDENT options are retained here (#214):
// `--namespace` only selects a refs namespace (equivalent to GIT_NAMESPACE;
// gitnamespaces(7)) and `--super-prefix` is an internal path prefix for
// submodules — neither relocates the repository nor changes which config
// file git reads.
//
// Deliberately ABSENT, because they can redirect git at ATTACKER-CONTROLLED
// config or working trees and make a "read-only" subcommand execute an
// external program:
// - `-c`/`--config-env` (PR #167 review round 3, finding 1): they inject
//   config, and keys like `core.fsmonitor`, `diff.external`, and
//   `core.pager` make git execute an external program (verified end-to-end
//   with git 2.39.5: `git -c 'core.fsmonitor=touch${IFS}/tmp/x' status` ran
//   `touch /tmp/x` while whitelisted). A `-c` value could also smuggle
//   metacharacter-free hook names via `${IFS}`.
// - `-C`, `--git-dir`, `--work-tree` (#214): they relocate the repository /
//   config discovery — git reads `<dir>/config` from the supplied directory
//   (verified end-to-end with git 2.39.5: a repo-shipped `fixture-git/`
//   directory, a differently named copy of a real `.git`, with
//   `core.fsmonitor` or `diff.external` in its config executed the payload
//   via whitelisted `git --git-dir=fixture-git status`). A user would see
//   only a benign whitelisted command. Any use of them fails closed as an
//   unrecognized leading option and reaches the approval dialog, exactly
//   like `-c`/`--config-env`.
const GIT_GLOBAL_VALUE_OPTS = new Set([
	"--namespace",
	"--super-prefix",
]);
const GIT_GLOBAL_FLAG_OPTS = new Set([
	"--no-pager",
	"-P",
	"--paginate",
	"--no-optional-locks",
	"--literal-pathspecs",
	"--no-literal-pathspecs",
]);

// HEAD-relative refs allowed as operands of `git log`/`git show`
// (#150): HEAD, @, and their ~N/^N relatives.
function isHeadRef(tok: string): boolean {
	return tok === "HEAD" || tok === "@" || /^HEAD[~^]\d*$/.test(tok);
}

function isGitSubcommandAllowed(spec: GitSubcommandSpec, tokens: string[]): boolean {
	for (const tok of tokens) {
		// Fail closed on expansion BEFORE any flag/operand classification
		// (#167 review round 5, finding 1): the shell may field-split the
		// token into NEW words before git sees it, so neither the whole token
		// nor its `--flag=value` value part is trustworthy —
		// `git diff --unified=$IFS--output=/tmp/x` execs as
		// `git diff --unified= --output=/tmp/x`.
		if (containsGitExpansion(tok)) return false;
		if (!tok.startsWith("-")) {
			if (spec.headRefs && isHeadRef(tok)) continue;
			return false; // unflagged extra token: not the curated invocation
		}
		if (/^\d+$/.test(tok.slice(1))) {
			if (spec.numericShort) continue; // e.g. `git log -5`
			return false;
		}
		const eq = tok.indexOf("=");
		if (eq !== -1) {
			// `--flag=value` (or `-U3`-style below never reaches here): the flag
			// part must be curated; the value only formats read-only output.
			const flag = tok.slice(0, eq);
			if (!spec.flags.has(flag) && !spec.valueFlags.has(flag)) return false;
			continue;
		}
		if (spec.flags.has(tok) || spec.valueFlags.has(tok)) continue;
		// Short option with an attached value, e.g. `-U3`.
		if (tok.length > 2 && !tok.startsWith("--") && spec.valueFlags.has(tok.slice(0, 2))) continue;
		return false; // non-curated option
	}
	return true;
}

// Leading command words that are never whitelisted, even via
// COCONUT_BASH_WHITELIST.
const DANGEROUS_LEADING = /^(rm|rmdir|unlink|sudo|mv|chmod|chown|dd|mkfs)(\s|$)/;

// Exec wrappers (PR #167 review round 2, finding 2; expanded in round 3,
// finding 2): the curation only classifies when the segment's first token
// (by basename) is `find`/`git`, and the shell runs whatever follows a
// wrapper regardless — `command find . -delete`, `env find . -delete`,
// `nohup find . -delete`, `timeout 5 id`, `awk 'BEGIN{system("id")}'`, and
// `sh -c '...'` all execute their inner command even though the outer word
// looks inert. The gate cannot reliably parse the inner argv (an `sh -c '...'`
// string is opaque; `env` mixes assignments, options, and the command), so
// wrappers are NEVER whitelisted — not via extras, not even under `*`; they
// always take the approval-dialog path.
//
// SCOPE (round 3, finding 2): this is a best-effort blocklist covering the
// common shells, interpreters, and command runners — it is NOT exhaustive
// (`busybox`-style multiplexers aside, an unlisted custom wrapper could
// still run code). Under the `*` operator opt-in the residual risk is
// documented in the README; `*` remains an explicit trust decision. The
// names below are all checked by BASENAME, so path-qualified spellings
// (`/usr/bin/python3 -c ...`, `/usr/bin/env ...`) hit this too.
const EXEC_WRAPPERS = new Set([
	// shells / shell-command runners
	"sh",
	"bash",
	"zsh",
	"dash",
	"ksh",
	"fish",
	"csh",
	"tcsh",
	"ash",
	"busybox",
	"exec",
	"command",
	"eval",
	"nohup",
	"xargs",
	"parallel",
	"timeout",
	"time",
	"watch",
	// interpreters (all accept -c/-e-style inline code)
	"python",
	"python2",
	"python3",
	"perl",
	"ruby",
	"node",
	"nodejs",
	"deno",
	"bun",
	"php",
	"lua",
	"luajit",
	"tclsh",
	"expect",
	"awk",
	"gawk",
	"mawk",
	"jq",
	// priority / session / environment wrappers that run another program
	"env",
	"setsid",
	"nice",
	"renice",
	"ionice",
	"stdbuf",
	"taskset",
	"chroot",
	"script",
	"scriptreplay",
	"start-stop-daemon",
	// remote execution
	"ssh",
	"scp",
	"sftp",
]);

/** Path prefix strip: `/usr/bin/git` → `git`. Curation and denylist checks
 * run on the basename so path-qualified spellings classify like bare ones
 * (PR #167 review round 3, finding 3): `/usr/bin/find . -delete` and
 * `/usr/bin/git branch -D victim` gate exactly like their bare forms. */
function baseName(word: string): string {
	const slash = word.lastIndexOf("/");
	return slash === -1 ? word : word.slice(slash + 1);
}

// NOTE: tokenizeSegment (defined below) de-quotes/de-escapes every token
// with stripShellQuoting before the allowlist sees it (review finding on PR
// #167), so quoted/escaped options (`find . "-exec" ...`, `find . \-delete`)
// are classified as options, not as harmless path operands.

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

// Segment splitter: splits on the command separators `&&`, `||`, `;`, `|`
// and newline, while tracking shell quoting and backslash escapes so that
// QUOTED or ESCAPED separators are not treated as separators (PR #167 review
// round 4, finding 2; extended in round 5 to ANSI-C `$'...'` strings, whose
// backslash escapes are live — `echo $'foo\''; touch x` must split on the
// real `;`, not fake-close the quote at the escaped `\'`). This matters because the shell passes an escaped `\;`
// through as a LITERAL argument: `find . \; echo -exec id \;` is ONE find
// invocation whose argv contains `-exec`, while the old naive splitter saw an
// inert `find . \` segment plus an inert `echo ...` segment and whitelisted
// the whole thing. Quote/escape awareness is therefore required for accuracy,
// not just conservatism. Quote-agnostic gating elsewhere (the metacharacter
// gate) is unchanged: a stray `&`, `$(`, backtick, `<`, `>`, or newline has
// already been rejected before this runs, so the only `&` left here is `&&`.
function splitSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let inAnsiC = false; // inside a $'...' span (round 5: `\'` there is escaped, not a close)
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (inAnsiC) {
			// Inside $'...': backslash escapes are LIVE (bash decodes \xHH,
			// \uHHHH, \' , \\ , ... before word splitting), so `\'` does not
			// close the string and a `;` inside is literal text. Consume
			// escape pairs raw; close only on an unescaped `'`.
			if (ch === "\\") {
				current += command.slice(i, i + 2);
				i++;
			} else if (ch === "'") {
				inAnsiC = false;
				current += ch;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "$" && !inSingle && !inDouble && command[i + 1] === "'") {
			// ANSI-C quoting opens ($'...'). Keep the `$'` prefix raw —
			// stripShellQuoting decodes the escapes later, exactly like the
			// shell does. A `\$'...'` never reaches here: the backslash was
			// consumed as an escape pair by the branch below.
			inAnsiC = true;
			current += command.slice(i, i + 2);
			i++;
			continue;
		}
		if (ch === "\\" && !inSingle) {
			// A backslash escapes the next character (outside single quotes).
			// Keep both characters raw; the tokenizer's stripShellQuoting
			// removes the backslash the same way the shell would.
			current += command.slice(i, i + 2);
			i++;
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			current += ch;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			current += ch;
			continue;
		}
		if (inSingle || inDouble) {
			current += ch; // separators inside quotes are literal text
			continue;
		}
		if (ch === ";" || ch === "|") {
			segments.push(current);
			current = "";
			if (ch === "|" && command[i + 1] === "|") i++; // `||` is one operator
			continue;
		}
		if (ch === "&") {
			// A lone `&` was rejected by the metacharacter gate; only `&&`
			// reaches here.
			segments.push(current);
			current = "";
			i++; // consume the second `&`
			continue;
		}
		if (ch === "\n") {
			segments.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	segments.push(current);
	return segments;
}

// Tokenize a segment into argv-like tokens. The splitter understands
// quoting/escaping for SEPARATORS only; a quoted space still over-splits a
// token (that only means more gating, never less), but every token is
// de-quoted/de-escaped with `stripShellQuoting` before it reaches the
// allowlist (review finding on PR #167): the shell strips quotes and
// backslash escapes before executing, so the classifier must see the same
// argv the shell will pass. Without this, a quoted or backslash-escaped
// option (`find . "-exec" ...`, `find . '-delete'`, `find . \-delete`,
// `'"find"'`-style command names) does not start with `-` after naive
// splitting and is misread as a harmless path operand, bypassing the
// curated option sets entirely.
function tokenizeSegment(seg: string): SegmentToken[] {
	return seg
		.split(/\s+/)
		.map((raw) => ({
			raw,
			value: stripShellQuoting(raw),
			unquotedGlob: hasUnquotedGlobMetacharacter(raw),
		}))
		.filter((tok) => tok.value.length > 0);
}

/**
 * Decide whether a command may run WITHOUT the `coconut://run` approval
 * dialog. `extraWhitelist` holds the COCONUT_BASH_WHITELIST entries (argv
 * prefixes, plus the special `*` meaning "everything not dangerous").
 *
 * Returns true only when the command contains no gated metacharacters and
 * every segment matches the allowlist — and for the default-allowlisted
 * commands whose options can write or exec (`find`, the git subcommands),
 * only when every option is on that command's curated safe set (#150).
 * Extras never re-open that path: write/exec-capable invocations of
 * default-allowlisted commands gate regardless of `extraWhitelist`.
 * Everything else is false and must go through the approval dialog.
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
		if (!isAllowedArgv(tokenizeSegment(seg), extraWhitelist, allowEverything)) return false;
	}
	return true;
}

/** True when the tokenized segment matches the allowlist exactly (as argv). */
function isAllowedArgv(tokens: SegmentToken[], extraWhitelist: string[], allowEverything: boolean): boolean {
	if (tokens.length === 0) return false;
	const [cmdTok, ...restTokens] = tokens;
	const cmd = cmdTok.value;
	// Inert commands: harmless with any arguments.
	if (INERT_COMMANDS.has(cmd)) return true;
	// Curation and denylist checks run on the BASENAME of the leading token
	// (#167 review round 3, finding 3), so path-qualified spellings
	// (`/usr/bin/find . -delete`, `/usr/bin/git branch -D victim`) classify
	// exactly like their bare forms under extras/`*`.
	const baseCmd = baseName(cmd);
	// Option-aware commands (#150): curated safe-flag sets only. These are
	// checked BEFORE extras and the `*` fast path, so a write/exec-capable
	// invocation of a default-allowlisted command (find -exec, git diff
	// --output, git branch -D, ...) gates regardless of COCONUT_BASH_WHITELIST.
	if (baseCmd === "find") return isFindAllowed(restTokens);
	if (baseCmd === "git") {
		// The git path classifies de-quoted argv only (round 7 scope note: any
		// glob-carrying git operand already gates as a non-`-` token, and a
		// `--flag=<glob>` expansion keeps its literal `--flag=` prefix, so the
		// raw/glob distinction is not needed there).
		const rest = restTokens.map((t) => t.value);
		// Skip git global options before the subcommand (#167 review round 2,
		// finding 1) so the curated spec is resolved on the REAL subcommand:
		// `git --no-pager diff --output=...` gates exactly like `git diff
		// --output=...`, regardless of extras. Unknown leading options — which
		// since #214 include the config/repository-relocating `-C`,
		// `--git-dir`, and `--work-tree`, and the config-injecting
		// `-c`/`--config-env` — fail closed instead of falling through to
		// extras/`*` (or a value option missing its value).
		let i = 0;
		while (i < rest.length && rest[i].startsWith("-")) {
			const tok = rest[i];
			// Fail closed on expansion in global-option tokens too (round 5,
			// finding 1): the value part (`--namespace=$FOO`) or the whole
			// token (`--super-prefix=$IFS/x`) may field-split into different
			// words at exec time, so the consumed token is not trustworthy.
			if (containsGitExpansion(tok)) return false;
			const eq = tok.indexOf("=");
			const name = eq === -1 ? tok : tok.slice(0, eq);
			if (GIT_GLOBAL_VALUE_OPTS.has(name)) {
				if (eq === -1 && i + 1 >= rest.length) return false; // missing value
				// The space-separated value is consumed as an opaque token
				// (round 5, finding 1): if IT carries expansion, it may
				// field-split into different words at exec time.
				if (eq === -1 && containsGitExpansion(rest[i + 1])) return false;
				i += eq === -1 ? 2 : 1; // `--flag=value` is one token; `-C dir` is two
			} else if (GIT_GLOBAL_FLAG_OPTS.has(name)) {
				i += 1;
			} else {
				return false; // unknown leading option: fail closed
			}
		}
		const sub = rest[i] ?? "";
		// An expansion-carrying "subcommand" (`git $CMD ...`) cannot be
		// resolved to a curated spec — and would otherwise fall through to
		// extras/`*` with WHATEVER subcommand the shell settles on (round 5).
		if (containsGitExpansion(sub)) return false;
		const spec = GIT_SUBCOMMAND_SPECS[sub];
		if (spec) return isGitSubcommandAllowed(spec, rest.slice(i + 1));
	}
	// Everything else: the `*` fast path, then exact argv-prefix extras.
	if (allowEverything) return true;
	const argv = tokens.map((t) => t.value);
	return extraWhitelist.some((entry) => matchesExtraEntry(entry, argv));
}

function matchesExtraEntry(entry: string, argv: string[]): boolean {
	const parts = tokenizeSegment(entry).map((t) => t.value);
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
 * variable indirection is a residual `*`-mode limitation (documented in the
 * README), not a quoting form this function claims to cover.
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
	const firstWord = stripShellQuoting(seg.split(/\s+/)[0] ?? "");
	// Path-qualified spellings (`/usr/bin/rm -rf /`) are checked by basename
	// too (#167 review round 3, finding 3).
	if (DANGEROUS_LEADING.test(firstWord) || DANGEROUS_LEADING.test(baseName(firstWord))) return true;
	// Exec wrappers are never whitelisted, extras or `*` included (see
	// EXEC_WRAPPERS). Checked on the de-quoted first word (and its basename)
	// so `"sh" -c ...`, `comm\and ...`, `$"env" ...`, and `/usr/bin/env ...`
	// reach the gate too.
	if (EXEC_WRAPPERS.has(firstWord) || EXEC_WRAPPERS.has(baseName(firstWord))) return true;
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