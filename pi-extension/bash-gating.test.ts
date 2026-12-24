/**
 * bash-gating.test.ts — `bun test pi-extension/bash-gating.test.ts`
 *
 * Covers the `run` tool's approval whitelist (issue #149): the bypass
 * payloads that used to execute silently must classify as NOT whitelisted
 * (approval required), legitimate read-only invocations must stay whitelisted,
 * and COCONUT_BASH_WHITELIST extras cannot re-open the hole.
 *
 * Payloads here are CLASSIFIED, never executed — no shell command is run by
 * this file.
 */

import { describe, expect, test } from "bun:test";
import { containsGatedMetacharacters, isWhitelistedCommand } from "./bash-gating.ts";

// The #149 bypass payloads. Classification-only: these strings are passed to
// isWhitelistedCommand, never to a shell.
const BYPASS_PAYLOADS = [
	"ls & touch /tmp/coconut-gate-marker",
	"echo $(touch /tmp/coconut-gate-marker)",
	"echo `touch /tmp/coconut-gate-marker`",
	"echo $(id)",
	"echo $(echo hi)",
	"ls < /dev/null",
	"ls << EOF",
	"ls > /tmp/coconut-gate-file",
	"echo hi > /tmp/coconut-gate-file",
	// Additional payloads from the merged main-branch suite (PR #153).
	"ls & ls",
	"cat x & rm -rf ~",
	"ls 2>/dev/null", // stderr redirect on an otherwise read-only command
	"ls\nrm -rf ~", // newline smuggling a second command
	'echo "$(touch /tmp/pwned)"', // substitution hidden inside quotes
	"ls && echo $(whoami)", // substitution in the second segment
	"echo x | cat $(id)", // substitution behind a pipe
	"rm -rf ~", // pre-existing dangerous segment
	"ls && rm -rf ~", // pre-existing compound with a dangerous segment
];

describe("metacharacter gate (#149 fail closed)", () => {
	for (const payload of BYPASS_PAYLOADS) {
		test(`bypass payload is NOT whitelisted: ${JSON.stringify(payload)}`, () => {
			expect(isWhitelistedCommand(payload)).toBe(false);
		});
	}

	test("bare & is gated even in a later segment", () => {
		expect(isWhitelistedCommand("git status && ls & touch /tmp/x")).toBe(false);
		expect(isWhitelistedCommand("ls; echo $(id)")).toBe(false);
		expect(isWhitelistedCommand("ls | grep x > /tmp/f")).toBe(false);
	});

	test("&& sequences are legitimate compounds and not gated as metacharacters", () => {
		// `ls && git status` is a legitimate compound: no bare `&`.
		expect(containsGatedMetacharacters("ls && git status")).toBe(false);
		expect(containsGatedMetacharacters("ls & git status")).toBe(true);
		expect(containsGatedMetacharacters("ls &&& git status")).toBe(true); // &&& leaves a bare &
	});

	test("dangerous commands stay gated", () => {
		// Classified, never executed.
		expect(isWhitelistedCommand("rm -rf /")).toBe(false);
		expect(isWhitelistedCommand("ls && rm /tmp/x")).toBe(false);
		expect(isWhitelistedCommand("echo a; touch /tmp/x")).toBe(false);
		expect(isWhitelistedCommand("sudo ls")).toBe(false);
		expect(isWhitelistedCommand("mv a b")).toBe(false);
		expect(isWhitelistedCommand("rm")).toBe(false);
	});
});

describe("exact-argv allowlist — legitimate invocations stay whitelisted", () => {
	const LEGITIMATE = [
		"ls",
		"ls -la",
		"echo hello",
		"git status",
		"git diff --stat",
		"ls && git status",
		"ls && git status && echo hello",
		"pwd",
		"cat file.txt",
		"grep -rn TODO src",
		"git log --oneline -5",
		"git show --stat",
		"git branch --show-current",
		"ls | grep ts",
		"ls; pwd",
		"echo a; echo b",
	];
	for (const command of LEGITIMATE) {
		test(`whitelisted: ${JSON.stringify(command)}`, () => {
			expect(isWhitelistedCommand(command)).toBe(true);
		});
	}

	test("empty command has no segments and is trivially whitelisted (running it is a no-op)", () => {
		expect(isWhitelistedCommand("")).toBe(true);
		expect(isWhitelistedCommand("   ")).toBe(true);
	});
});

describe("exact-argv allowlist — argv matching, not prefix matching", () => {
	test("git subcommands take curated flags/refs only — anything else gates", () => {
		expect(isWhitelistedCommand("git status")).toBe(true);
		expect(isWhitelistedCommand("git status --short")).toBe(true);
		expect(isWhitelistedCommand("git status HEAD")).toBe(false);
		expect(isWhitelistedCommand("git diff HEAD~1")).toBe(false);
		// #150: `git show`/`git log` now accept HEAD-relative refs, so the
		// conservative false positive is gone.
		expect(isWhitelistedCommand("git show HEAD")).toBe(true);
		expect(isWhitelistedCommand("git log HEAD~1")).toBe(true);
	});

	test("non-read-only git subcommands gate", () => {
		expect(isWhitelistedCommand("git push")).toBe(false);
		expect(isWhitelistedCommand("git checkout -b x")).toBe(false);
	});

	test("lookalike commands do not prefix-match the allowlist", () => {
		expect(isWhitelistedCommand("lsof -i")).toBe(false);
		expect(isWhitelistedCommand("gitx status")).toBe(false);
		expect(isWhitelistedCommand("gitstat")).toBe(false);
		expect(isWhitelistedCommand("echovil rm -rf /")).toBe(false);
	});
});

describe("COCONUT_BASH_WHITELIST interaction (#149 requirement: extras cannot re-open the hole)", () => {
	test("extra argv prefixes are matched exactly, from the start of argv", () => {
		const extra = ["go test", "make", "npm run"];
		expect(isWhitelistedCommand("go test ./...", extra)).toBe(true);
		expect(isWhitelistedCommand("make build", extra)).toBe(true);
		expect(isWhitelistedCommand("npm run build", extra)).toBe(true);
		// Prefix tricks fail: entry tokens must match whole argv tokens.
		expect(isWhitelistedCommand("gotest ./...", extra)).toBe(false);
		expect(isWhitelistedCommand("maker", extra)).toBe(false);
		expect(isWhitelistedCommand("make install", extra)).toBe(true); // argv prefix matches; args after the entry are the operator's explicit opt-in
		expect(isWhitelistedCommand("test ./...", extra)).toBe(false);
	});

	test("extras cannot whitelist metacharacter-carrying commands", () => {
		const extra = ["go test", "make", "npm run", "echo"];
		expect(isWhitelistedCommand("echo $(touch /tmp/x)", extra)).toBe(false);
		expect(isWhitelistedCommand("echo `touch /tmp/x`", extra)).toBe(false);
		expect(isWhitelistedCommand("make & touch /tmp/x", extra)).toBe(false);
		expect(isWhitelistedCommand("npm run > /tmp/f", extra)).toBe(false);
	});

	test('"*" allows everything not dangerous, but the metacharacter gate still applies', () => {
		const extra = ["*"];
		expect(isWhitelistedCommand("npm run build", extra)).toBe(true);
		expect(isWhitelistedCommand("rm -rf /", extra)).toBe(false);
		expect(isWhitelistedCommand("sudo ls", extra)).toBe(false);
		expect(isWhitelistedCommand("ls & touch /tmp/x", extra)).toBe(false);
		expect(isWhitelistedCommand("echo $(id)", extra)).toBe(false);
		expect(isWhitelistedCommand("ls < /dev/null", extra)).toBe(false);
		expect(isWhitelistedCommand("ls << EOF", extra)).toBe(false);
	});

	test("dangerous leading commands are never whitelisted, even via extras", () => {
		// Classification-only: nothing here is executed.
		expect(isWhitelistedCommand("rm -rf /", ["rm"])).toBe(false);
		expect(isWhitelistedCommand("ls && rm -rf /", ["rm"])).toBe(false);
		expect(isWhitelistedCommand("sudo ls", ["*"])).toBe(false);
	});

	test("quoted/escaped dangerous names are gated under `*` (PR #152 review regression)", () => {
		// The shell strips quotes/backslashes before executing, so these run
		// rm/mv/sudo — they must never take the `*` fast path. Classification-only.
		const extra = ["*"];
		for (const cmd of [
			"r\\m -rf /",
			"'rm' -rf /",
			'"rm" -rf /',
			"\\rm -rf /",
			"r\\\\m -rf /",
			"''rm'' -rf /",
			"m\\v a b",
			"'mv' a b",
			"s\\udo ls",
			"'sudo' ls",
			"chmod 777 /",
			"'chmod' 777 /",
			"ls && 'rm' -rf /",
			"echo ok && s\\udo reboot",
			"$'rm' -rf /",
			'$"rm" -rf /',
			'$"sudo" ls',
			"echo ok && $'sudo' reboot",
			// ANSI-C numeric escapes decode to rm/sudo inside bash's $'...' —
			// de-quoting must decode them too, not just strip the quotes
			// (review finding on PR #152: these used to classify as whitelisted).
			"$'r\\155' -rf /",
			"$'r\\x6d' -rf /",
			"$'\\162\\155' -rf /",
			"$'s\\165do' ls",
			"$'\\155\\166' a b",
			"$'r\\u006d' -rf /",
			"echo ok && $'s\\165do' reboot",
		]) {
			expect(isWhitelistedCommand(cmd, extra)).toBe(false);
		}
	});

	test("de-quoting stays conservative: innocent quoted commands keep working", () => {
		const extra = ["*"];
		expect(isWhitelistedCommand("echo 'hello world'", extra)).toBe(true);
		expect(isWhitelistedCommand("echo \"100%\\done\"", extra)).toBe(true);
		expect(isWhitelistedCommand("grep 'foo' bar.txt", extra)).toBe(true);
		expect(isWhitelistedCommand("echo $'hello world'", extra)).toBe(true);
		expect(isWhitelistedCommand("ls && echo done", extra)).toBe(true);
		// ANSI-C decoding must not break innocuous quoted words either.
		expect(isWhitelistedCommand("echo $'\\x48ello'", extra)).toBe(true);
		expect(isWhitelistedCommand("grep $'\\101' bar.txt", extra)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// #150: option-aware curation — write/exec-capable options of
// default-allowlisted commands must never classify as whitelisted.
//
// Payloads here are CLASSIFIED, never executed — including the destructive
// ones (`git branch -D victim`, `find . -delete`, `find . -exec ...`).
// ---------------------------------------------------------------------------

describe("#150 option-aware gating — find", () => {
	const WRITE_EXEC_PAYLOADS = [
		"find . -exec touch /tmp/x \\;",
		"find . -execdir touch {} \\;",
		"find . -ok touch {} \\;",
		"find . -okdir touch {} \\;",
		"find . -delete",
		"find . -fls out.txt",
		"find . -fprint out.txt",
		"find . -fprint0 out.txt",
		"find . -fprintf out.txt %p",
		"find . -name x -o -exec id \\;",
		"find . -type f -delete",
	];
	for (const payload of WRITE_EXEC_PAYLOADS) {
		test(`write/exec payload is NOT whitelisted: ${JSON.stringify(payload)}`, () => {
			expect(isWhitelistedCommand(payload)).toBe(false);
		});
	}

	const LEGITIMATE = [
		"find . -name '*.ts'",
		"find . -type f",
		"find src -name '*.go' -print",
		"find . -iname '*.md' -o -iname '*.txt'",
		"find . -mtime -5",
		"find . -maxdepth 2 -name '*.ts' -print0",
		"find . -size +1M -ls",
	];
	for (const command of LEGITIMATE) {
		test(`legitimate find stays whitelisted: ${JSON.stringify(command)}`, () => {
			expect(isWhitelistedCommand(command)).toBe(true);
		});
	}

	test("unknown find options gate (fail closed, not just the known-bad list)", () => {
		expect(isWhitelistedCommand("find . -D warn -name x")).toBe(false);
		// A value slot cannot smuggle an option past the predicate.
		expect(isWhitelistedCommand("find . -name -exec")).toBe(false);
	});

	test("quoted/escaped write/exec options are de-quoted before curation (PR #167 review regression)", () => {
		// The shell strips quotes and backslash escapes before executing, so
		// these payloads run -exec/-delete just like their raw forms. Before
		// the fix, tokenizeSegment left the quote/backslash on the token, it
		// did not start with `-`, and isFindAllowed misread it as a harmless
		// path operand — whitelisting silent arbitrary command execution.
		// Classification-only: nothing here is executed.
		for (const payload of [
			'find . "-exec" touch /tmp/marker \\;',
			"find . '-delete'",
			'find . "-delete"',
			"find . \\--delete",
			"find . \\ -delete",
			"find . \\ -delete",
			'find . \\ -exec touch /tmp/marker \\;',
			'find . "-exec" "rm" "-rf" / \\;',
			"find . '-execdir' touch {} \\;",
			'find . "-ok" rm {} \\;',
			'find . "-fls" out.txt',
			'find . "-fprint" out.txt',
			'find . -name "-delete"', // option smuggled through a value slot
			'find . "-name" "-exec"', // quoted predicate: real, must consume its operand
			'"find" . "-delete"', // quoted command name reaches the curated check
			"\\\\find . '-delete'",
		]) {
			expect(isWhitelistedCommand(payload)).toBe(false);
		}
	});

	test("de-quoting stays conservative: innocent quoted find invocations stay whitelisted", () => {
		for (const command of [
			'find . "-name" "*.ts"',
			"find . '-type' f",
			"find . -name $'*.ts'",
			'find . "my dir" -maxdepth 2', // quoted space over-splits → more gating is fine, but this one is a single token after de-quoting per split token
		]) {
			// `my dir` over-splits into two operand tokens; both are harmless
			// unflagged operands, so the invocation stays whitelisted.
			// NOTE (#167 round 6): a quoted GLOB operand (`find . "*.md" -print`)
			// deliberately moved to the gated set — de-quoting strips the quotes
			// before the curation sees the token, so `"*.md"` and `*.md` are
			// indistinguishable, and operand-position glob metacharacters fail
			// closed (#167 round 6 blocking finding). The false positive costs an
			// approval dialog; it never skips one.
			expect(isWhitelistedCommand(command)).toBe(true);
		}
		// Quoted glob operands in operand position gate (round 6 conservatism).
		expect(isWhitelistedCommand('find . "*.md" -print')).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// PR #167 review round 4: shell constructs that reshape argv AFTER the
// naive tokenizer runs must fail closed inside curated arguments (finding 1:
// `$IFS` field splitting / brace expansion smuggle write/exec options past
// the find curation) and must not masquerade as separators (finding 2:
// an escaped `\;` is a LITERAL find argument, not a command boundary).
// Classification-only: nothing here is executed.
// ---------------------------------------------------------------------------

describe("#167 review round 4 — expansion-carrying find tokens (finding 1)", () => {
	const EXPANSION_PAYLOADS = [
		// `$IFS` field splitting turns the operand into `-delete` at exec time.
		"find . $IFS-delete",
		"find . ${IFS}-delete",
		// `${IFS}-exec ...` field-splits into `-exec ...` → arbitrary command.
		"find . ${IFS}-exec touch /tmp/PR167_MARKER \\;",
		"find . $IFS-exec",
		// Brace expansion yields `delete` AND `-delete`.
		"find . {,-}delete",
		"find . {,-}exec",
		// Expansion in a predicate's value slot must gate too.
		"find . -newer $X",
		"find . -maxdepth $DEPTH",
		// Quoted-but-expanded option: `-${IFS}delete` splits into words.
		'find . "-${IFS}delete"',
		// Fail-closed conservatism: any expansion-carrying token in curated
		// find arguments gates, even when the expansion itself is innocuous.
		// (Tilde expansion is deliberately NOT gated: `find ~ -name '*.md'`
		// is a common benign invocation and `~` can only produce a path —
		// never a smuggled `-`-option word.)
		"find . $HOME",
	];
	for (const payload of EXPANSION_PAYLOADS) {
		test(`expansion payload is NOT whitelisted: ${JSON.stringify(payload)}`, () => {
			expect(isWhitelistedCommand(payload)).toBe(false);
		});
	}

	test("inert commands keep their any-argument behavior with expansions", () => {
		// The fail-closed expansion rule applies to CURATED commands only;
		// `echo`/`ls`/`grep` with expansions are inert as before.
		for (const command of ["echo $PATH", "ls $HOME", "grep $FOO bar.txt", "echo ${X}"]) {
			expect(isWhitelistedCommand(command)).toBe(true);
		}
	});

	test("legitimate curated find invocations without expansion stay whitelisted", () => {
		for (const command of [
			"find . -name '*.ts'",
			'find . "-name" "*.md"',
			"find . -type f -print0",
			"find src -name '*.go' -maxdepth 3",
		]) {
			expect(isWhitelistedCommand(command)).toBe(true);
		}
	});
});

describe("#167 review round 4 — escaped/quoted separators (finding 2)", () => {
	const ESCAPED_SEP_PAYLOADS = [
		// The shell passes `\;` through as a literal argument, so this is ONE
		// find invocation whose argv contains `-exec` — not `find . \` plus an
		// inert `echo ...`.
		"find . \\; echo -exec touch /tmp/PR167_MARKER \\;",
		"find . \\; echo -delete",
		"find . \\; echo -fls out.txt",
		"find . \\; echo -execdir touch {} \\;",
		// A quoted `;` argument likewise does not split, and the smuggled
		// option after it still reaches the curation.
		"find . ';' -delete",
		"find . ';' echo -exec id \\;",
	];
	for (const payload of ESCAPED_SEP_PAYLOADS) {
		test(`escaped/quoted-separator payload is NOT whitelisted: ${JSON.stringify(payload)}`, () => {
			expect(isWhitelistedCommand(payload)).toBe(false);
		});
	}

	test("real (unescaped, unquoted) separators still split segments", () => {
		expect(isWhitelistedCommand("ls; rm -rf /")).toBe(false);
		expect(isWhitelistedCommand("echo a; find . -delete")).toBe(false);
		expect(isWhitelistedCommand('echo "a; b"; rm -rf /')).toBe(false); // literal ; in quotes, then a REAL ;
		expect(isWhitelistedCommand("ls | touch /tmp/x")).toBe(false); // non-allowlisted side of a real pipe splits and gates
		expect(isWhitelistedCommand("echo ok && pwd")).toBe(true);
	});

	test("escaped separators inside inert commands stay single segments", () => {
		// `\;` is inert text for `echo`: one segment, one harmless argv.
		for (const command of ["echo a \\; b", 'echo "a && b"', "echo 'a || b'"]) {
			expect(isWhitelistedCommand(command)).toBe(true);
		}
	});
});

// ---------------------------------------------------------------------------
// PR #167 review round 5: shell expansion must fail closed inside the curated
// GIT path too (finding 1: `git diff --unified=$IFS--output=/tmp/x`
// field-splits into `--output=/tmp/x` at exec time — verified to create the
// file in a scratch repo), and segment splitting must be ANSI-C-quote aware
// (finding 2: `\'` inside `$'...'` is an ESCAPED quote, not a close, so
// `echo $'foo\''; touch x` contains a REAL `;` — verified to run touch in
// bash). Classification-only: nothing here is executed.
// ---------------------------------------------------------------------------

describe("#167 review round 5 — expansion in curated git arguments (finding 1)", () => {
	const GIT_EXPANSION_PAYLOADS = [
		// `$IFS` field splitting turns the `--flag=value` token into the
		// curated `--unified=` PLUS an injected `--output=<file>` (writes).
		"git diff --unified=$IFS--output=/tmp/x",
		"git diff --unified=${IFS}--output=/tmp/x",
		"git diff -U$IFS--output=/tmp/x",
		// Injected external-diff flags (run an external tool).
		"git diff --unified=$IFS--ext-diff",
		"git diff --unified=$IFS--textconv",
		// Injected mutating branch flag: `--sort=` splits off `-D victim`.
		"git branch --sort=$IFS-D victim",
		"git branch --format=$IFS--delete victim",
		// The curated spec must still be reached THROUGH a global option:
		"git --no-pager diff --unified=$IFS--output=/tmp/x",
		// Global-option VALUES are expansion-carrying too: the consumed value
		// may field-split into different words at exec time, so it is not
		// trustworthy (conservative false positive for innocuous `$DIR`).
		"git --git-dir=$FOO status",
		"git -C $DIR log --oneline",
	];
	// The curated git check runs before extras, so these gate with or without.
	for (const extra of [[], ["git"], ["git diff"], ["*"]]) {
		for (const payload of GIT_EXPANSION_PAYLOADS) {
			test(`git expansion payload is NOT whitelisted with extras ${JSON.stringify(extra)}: ${JSON.stringify(payload)}`, () => {
				expect(isWhitelistedCommand(payload, extra)).toBe(false);
			});
		}
	}

	test("legitimate git forms without expansion stay whitelisted", () => {
		// Includes git's own parenthesised format syntax (`%(refname)`):
		// mid-word parens are literal to the shell and carry no expansion, so
		// they must NOT gate — only `$`/backtick/brace syntax does.
		for (const command of [
			"git diff --unified=3",
			"git diff -U3 --stat",
			"git branch --format=%(refname)",
			"git show --pretty=format:%(objectname)",
			"git log --grep=TODO",
			"git status --porcelain=v1",
		]) {
			expect(isWhitelistedCommand(command, ["*"])).toBe(true);
		}
	});
});

// ---------------------------------------------------------------------------
// PR #167 review round 6 (blocking finding): pathname expansion re-opens the
// find curation. Any token not starting with `-` was treated as an inert
// operand, but glob metacharacters (`*`, `?`, `[`) are expansion syntax: `find
// . *-exec touch /tmp/x \;` expands at exec time to whatever the shell
// matches (verified end-to-end in bash to create the file), and the expanded
// argv was never what the curation classified. `containsShellExpansion` does
// not cover these metacharacters, so operand/expression positions now fail
// closed on them. Predicate values stay permissive (`-name '*.ts'`).
// Classification-only: nothing here is executed.
// ---------------------------------------------------------------------------

describe("#167 review round 6 — glob metacharacters in find operand position (blocking finding)", () => {
	const GLOB_PAYLOADS = [
		// `*-delete` expands to any matching file — and a match starting with
		// `-` (or a pattern shaped after an option) reaches find as an option.
		"find . *-delete",
		// Verified end-to-end: bash expands `*-exec` and the remaining words
		// arrive as `-exec touch <file> \;` → arbitrary command execution.
		"find . *-exec touch /tmp/PR167_MARKER \\;",
		"find . ?-delete",
		"find . [a-z]-delete",
		"find . *-ok echo pwned \\;",
		"find . *-fprint /tmp/PR167_MARKER",
		"find . *-execdir touch {} \\;",
		// Glob operands after a safe flag gate too (operand position, not
		// predicate value).
		"find . -type f *-exec touch /tmp/PR167_MARKER \\;",
		"find src *-delete",
		// Quoted glob patterns in OPERAND position de-quote to glob
		// metacharacters before the shell ever expands them — fail closed on
		// the same token the curation sees (conservative false positive for
		// genuinely-quoted benign patterns like `"*.md"`; over-gating only
		// costs an approval dialog).
		'find . "*-delete"',
		'find . "*.md" -print',
	];
	// The curated find check runs before extras, so these gate with or without.
	for (const extra of [[], ["*"]]) {
		for (const payload of GLOB_PAYLOADS) {
			test(`glob operand payload is NOT whitelisted with extras ${JSON.stringify(extra)}: ${JSON.stringify(payload)}`, () => {
				expect(isWhitelistedCommand(payload, extra)).toBe(false);
			});
		}
	}

	test("predicate VALUES may keep glob patterns (recommended permissive scope)", () => {
		// `-name '*.ts'` and friends are find's own pattern slots: pathname
		// expansion never touches the value as an option-shaped word, so the
		// glob check deliberately does NOT apply here.
		for (const command of [
			"find . -name '*.ts'",
			"find . -iname \"*.MD\"",
			'find . "-name" "*.md"',
			"find . -path './src/*'",
			"find . -regex '.*/[a-z]+\\.go'",
			"find src -name '*.go' -maxdepth 3 -type f -print0",
		]) {
			expect(isWhitelistedCommand(command)).toBe(true);
		}
	});

	test("glob metacharacters outside the curated find path keep prior behavior", () => {
		// The fail-closed glob rule applies to the CURATED find curation only;
		// inert commands with globs are unchanged, and git operands already
		// gate on any non-`-` token (round 6 scope note: find-only fix).
		for (const command of ["echo *.ts", "ls -1 *.md", "grep TODO src/*"]) {
			expect(isWhitelistedCommand(command)).toBe(true);
		}
		expect(isWhitelistedCommand("git diff *-patch")).toBe(false); // glob operand gates via the non-`-`-token rule
	});
});

// ---------------------------------------------------------------------------
// PR #167 review round 7 (blocking finding): pathname expansion in find
// PREDICATE-VALUE position. The round-6 glob gate covered operand/expression
// position only; a value word with an unquoted `*?[` pathname-expands into
// however many words the shell matches, and the extras land in find's
// expression position where find parses them as options/actions. Verified
// end-to-end in bash (LC_ALL=C, cwd containing files `!-exec` and `-exec` —
// names a malicious repo can contain): `find . -name *-exec touch <marker> \;`
// expands to `-name !-exec -exec touch <marker> ;` and EXECUTED the smuggled
// command while the round-6 gate whitelisted it. The value gate is now
// quote-aware on the RAW token: unquoted `*-exec` gates, legitimate quoted
// `'*.ts'` / escaped `\*-exec` values stay silent.
// Classification-only: nothing here is executed.
// ---------------------------------------------------------------------------

describe("#167 review round 7 — unquoted globs in find predicate-VALUE position (blocking finding)", () => {
	const VALUE_GLOB_PAYLOADS = [
		// The review's repro: `*-exec` expands (given matching filenames) into
		// `!-exec -exec`, so `-name`'s value is `!-exec` and the extras
		// `-exec touch <file> ;` land in expression position — verified to
		// execute the command end-to-end.
		"find . -name *-exec touch /tmp/PR167_VALUE_GLOB_MARKER \\;",
		// The -delete variant: the extras `-delete` (and any later words) run
		// as find actions — verified to delete matching files.
		"find . -name *-delete",
		// Every value-taking predicate that consumes the next word has the
		// same hole (review repro listed -path/-regex/-printf/-newer).
		"find . -path *-exec",
		"find . -regex *-exec",
		"find . -printf *-printf",
		"find . -newer *-exec",
		"find . -maxdepth *-delete",
		// `?` and `[` are expansion syntax too, in value position.
		"find . -name ?-delete",
		"find . -name [a-z]-delete",
		// A glob anywhere in the raw value word gates, even after a prefix.
		"find . -name x*-exec touch /tmp/PR167_VALUE_GLOB_MARKER \\;",
		"find src -name *-delete -print",
		// Unterminated quote in a value word: bash would refuse the line
		// outright, but the gate fails closed rather than vouch for it.
		"find . -name '*-exec",
	];
	// The curated find check runs before extras, so these gate with or without.
	for (const extra of [[], ["*"]]) {
		for (const payload of VALUE_GLOB_PAYLOADS) {
			test(`value-position glob payload is NOT whitelisted with extras ${JSON.stringify(extra)}: ${JSON.stringify(payload)}`, () => {
				expect(isWhitelistedCommand(payload, extra)).toBe(false);
			});
		}
	}

	test("quoted and escaped glob VALUES stay silent (round-7 fix is quote-aware, not blanket)", () => {
		// The review's alternative-1 (blanket value gating) would false-positive
		// these; the raw-token quote-aware check keeps the permissive scope for
		// forms the shell does NOT expand: single/double-quoted patterns and
		// backslash-escaped globs reach find as literal pattern text.
		for (const command of [
			"find . -name '*.ts'",
			'find . -iname "*.MD"',
			"find . -path './src/*'",
			"find . -regex '.*/[a-z]+\\.go'",
			// Backslash-escaped glob: literal `*-exec` pattern, no expansion.
			"find . -name \\*-exec",
			// Double-quoted `*-exec` is a literal pattern too.
			'find . -name "*-exec"',
			// Numeric bounds and plain values are unaffected.
			"find . -mtime -5 -type f -print0",
		]) {
			expect(isWhitelistedCommand(command)).toBe(true);
		}
	});

	test("value-position glob gating does not change operand/inert/git behavior", () => {
		// Round-6 operand gating and the inert/git paths keep their behavior.
		expect(isWhitelistedCommand("find . *-delete")).toBe(false); // operand position (round 6)
		expect(isWhitelistedCommand("find . -name '*.ts' -o -name '*.go'")).toBe(true);
		expect(isWhitelistedCommand("ls *-exec")).toBe(true); // inert command, glob argument
		expect(isWhitelistedCommand("git diff *-patch")).toBe(false); // glob operand gates via non-`-`-token rule
	});
});

describe("#167 review round 5 — ANSI-C quoted escaped quotes hide real separators (finding 2)", () => {
	// In bash, `$'foo\''` is ONE quoted word containing `foo'`; the `;`
	// after it is a REAL separator. The splitter must track `$'...'` spans as
	// ANSI-C quoting (backslash escapes live inside), or the escaped `\'`
	// fake-closes the quote, the real `;` is missed, and the whole line looks
	// like one inert `echo` segment. No-extras classification (the review's
	// scenario): under `["*"]` the second segment may match the `*` fast path
	// by operator opt-in — that is `*` semantics, not a splitter failure.
	const ANSI_C_PAYLOADS = [
		"echo $'foo\\''; touch /tmp/pwned",
		"echo $'foo\\''; rm -rf /",
		"ls $'a\\''; find . -delete",
		"echo $'x\\''; find . -exec touch /tmp/marker \\;",
		// ANSI-C quoting is not a quoting shield for curated args either: the
		// tokenizer's ANSI-C decode sees the real `-delete` option.
		"find . $'-delete'",
		"find . $'\\-exec' touch /tmp/marker \\;",
	];
	for (const payload of ANSI_C_PAYLOADS) {
		test(`ANSI-C separator-hiding payload is NOT whitelisted: ${JSON.stringify(payload)}`, () => {
			expect(isWhitelistedCommand(payload)).toBe(false);
		});
	}

	test("`rm` after an ANSI-C-quoted word gates even under *", () => {
		// The dangerous-leading check must see the REAL second segment.
		expect(isWhitelistedCommand("echo $'foo\\''; rm -rf /", ["*"])).toBe(false);
	});

	test("separators INSIDE $'...' are literal; real separators still split", () => {
		// A `;` inside the ANSI-C string is text: one inert segment, silent.
		expect(isWhitelistedCommand("echo $'a;b'" )).toBe(true);
		// An escaped backslash `\\` does not close the string, and the `;`
		// AFTER the closing quote is a real separator — both segments are
		// inert here, so the command still runs silently.
		expect(isWhitelistedCommand("echo $'a\\\\'; pwd")).toBe(true);
		// `\$'...'` is a literal `$` plus a plain single-quoted word: the
		// real `;` splits, and the non-allowlisted side gates.
		expect(isWhitelistedCommand("echo \\$'foo'; touch /tmp/x")).toBe(false);
	});
});

describe("#150 option-aware gating — git diff", () => {
	const WRITE_EXEC_PAYLOADS = [
		"git diff --output=/tmp/x",
		"git diff --output /tmp/x",
		"git diff --stat --output=/tmp/x",
		"git diff --ext-diff",
		"git diff --textconv",
	];
	for (const payload of WRITE_EXEC_PAYLOADS) {
		test(`write/exec payload is NOT whitelisted: ${JSON.stringify(payload)}`, () => {
			expect(isWhitelistedCommand(payload)).toBe(false);
		});
	}

	const LEGITIMATE = [
		"git diff",
		"git diff --stat",
		"git diff --shortstat",
		"git diff --numstat",
		"git diff --name-only",
		"git diff --name-status",
		"git diff --summary",
		"git diff -p",
		"git diff --patch --stat",
		"git diff --quiet",
		"git diff -s",
		"git diff --no-patch",
		"git diff --cached --stat",
		"git diff -U3",
		"git diff --no-ext-diff --stat",
	];
	for (const command of LEGITIMATE) {
		test(`legitimate git diff stays whitelisted: ${JSON.stringify(command)}`, () => {
			expect(isWhitelistedCommand(command)).toBe(true);
		});
	}

	test("any non-curated git diff flag gates", () => {
		expect(isWhitelistedCommand("git diff --diff-filter=M")).toBe(false);
		expect(isWhitelistedCommand("git diff --bogus-flag")).toBe(false);
	});
});

describe("#150 option-aware gating — git branch", () => {
	// Every mutating flag listed in #150, with and without operands.
	// Classification-only: `git branch -D victim` is never executed.
	const MUTATING_FLAGS = [
		["-d", "--delete"],
		["-D"],
		["-m", "--move"],
		["-M"],
		["-c", "--copy"],
		["-C"],
		["-f", "--force"],
		["--track"],
		["-u", "--set-upstream-to"],
		["--unset-upstream"],
		["--edit-description"],
		["--create-reflog"],
	];
	for (const flags of MUTATING_FLAGS) {
		for (const flag of flags) {
			test(`mutating flag gates: git branch ${flag} victim`, () => {
				expect(isWhitelistedCommand(`git branch ${flag} victim`)).toBe(false);
			});
			test(`mutating flag gates even without operands: git branch ${flag}`, () => {
				expect(isWhitelistedCommand(`git branch ${flag}`)).toBe(false);
			});
		}
	}

	test("git branch --set-upstream-to=value form gates too", () => {
		expect(isWhitelistedCommand("git branch --set-upstream-to=origin/main main")).toBe(false);
	});

	const LEGITIMATE = [
		"git branch",
		"git branch -a",
		"git branch -l",
		"git branch --list",
		"git branch -r",
		"git branch --remotes",
		"git branch --show-current",
		"git branch --merged",
		"git branch --no-merged",
		"git branch -v",
		"git branch --verbose",
		"git branch -q",
		"git branch --quiet",
		"git branch -i",
		"git branch --ignore-case",
		"git branch --color",
		"git branch --no-color",
		"git branch --sort=-committerdate",
		"git branch --format=%(refname)",
		"git branch --column=never",
		"git branch --points-at=HEAD",
	];
	for (const command of LEGITIMATE) {
		test(`legitimate git branch stays whitelisted: ${JSON.stringify(command)}`, () => {
			expect(isWhitelistedCommand(command)).toBe(true);
		});
	}
});

describe("#150 option-aware gating — git log / git show / git status", () => {
	const LEGITIMATE = [
		"git log",
		"git log --oneline",
		"git log --oneline -5",
		"git log --graph --decorate",
		"git log --stat",
		"git log --all",
		"git log --pretty=format:%h",
		"git log --grep=TODO",
		"git log HEAD",
		"git log HEAD~1",
		"git show HEAD",
		"git show HEAD~2",
		"git show --stat",
		"git status",
		"git status --short",
		"git status --porcelain=v1",
		"git status -b",
	];
	for (const command of LEGITIMATE) {
		test(`legitimate invocation stays whitelisted: ${JSON.stringify(command)}`, () => {
			expect(isWhitelistedCommand(command)).toBe(true);
		});
	}

	test("non-curated flags gate even on the inert-feeling read-only subcommands", () => {
		expect(isWhitelistedCommand("git log --bogus")).toBe(false);
		expect(isWhitelistedCommand("git log -- src/x.ts")).toBe(false); // unflagged path token
		expect(isWhitelistedCommand("git show v1.0")).toBe(false); // arbitrary tags/branches gate
		expect(isWhitelistedCommand("git status some/path")).toBe(false);
	});
});

describe("#150 — COCONUT_BASH_WHITELIST extras cannot re-open the hole", () => {
	const WRITE_EXEC_PAYLOADS = [
		"find . -exec touch /tmp/x \\;",
		"find . -delete",
		"git diff --output=/tmp/x",
		"git branch -D victim",
		"git branch --delete victim",
		"git branch --move victim safe",
	];
	// Extras that name the default commands themselves must not re-whitelist
	// their write/exec-capable invocations; neither may `*`.
	for (const extra of [["find"], ["git"], ["git branch"], ["git diff"], ["*"]]) {
		for (const payload of WRITE_EXEC_PAYLOADS) {
			test(`gated with extras ${JSON.stringify(extra)}: ${JSON.stringify(payload)}`, () => {
				expect(isWhitelistedCommand(payload, extra)).toBe(false);
			});
		}
	}

	test("extras still work for non-default commands", () => {
		const extra = ["go test", "make"];
		expect(isWhitelistedCommand("go test ./...", extra)).toBe(true);
		expect(isWhitelistedCommand("make build", extra)).toBe(true);
		expect(isWhitelistedCommand("npm run build", extra)).toBe(false);
	});

	test("legitimate invocations stay silent even with extras present", () => {
		const extra = ["find", "git", "*"];
		for (const command of ["find . -name '*.ts'", "git diff --stat", "git log --oneline", "git show HEAD", "git status", "ls -la"]) {
			expect(isWhitelistedCommand(command, extra)).toBe(true);
		}
	});
});
describe("#167 review round 2 — global options and exec wrappers cannot re-open the hole", () => {
	// Finding 1: git global options before the subcommand used to make the
	// curated-spec lookup miss, so `git -C /tmp diff --output=...` fell
	// through to extras/`*` and ran silently. Finding 2: curation only fires
	// when the first token is literally `find`/`git`, so wrappers
	// (`command`/`env`/`nohup` prefixes, `sh -c '...'`) executed their inner
	// command under extras/`*`.
	const PAYLOADS = [
		"git -C /tmp diff --output=/tmp/x",
		"git --git-dir=/tmp/g diff --output=/tmp/x",
		"git --work-tree=/tmp/w diff --output=/tmp/x",
		"git --no-pager diff --output=/tmp/x",
		"git -c core.pager=cat diff --output=/tmp/x",
		"git -C /tmp branch -D victim",
		"git -C /tmp diff --ext-diff",
		'"git" -C /tmp diff --output=/tmp/x', // quoted command name + global option
		"command find . -delete",
		"env find . -delete",
		"nohup find . -delete",
		"command git branch -D victim",
		"comm\\and find . -delete", // escaped wrapper name
		"sh -c 'find . -delete'",
		"bash -c 'git diff --output=/tmp/x'",
		"xargs rm -rf /", // wrapper whose inner command is itself dangerous
	];
	// Narrow extras naming the wrapper or default command itself must not
	// re-whitelist these; neither may `*`.
	for (const extra of [[], ["git"], ["find"], ["command"], ["env"], ["sh -c"], ["*"]]) {
		for (const payload of PAYLOADS) {
			test(`gated with extras ${JSON.stringify(extra)}: ${JSON.stringify(payload)}`, () => {
				expect(isWhitelistedCommand(payload, extra)).toBe(false);
			});
		}
	}

	test("unrecognized leading git options fail closed even with extras", () => {
		// `git --version` / `git --bogus` are harmless, but an unrecognized
		// leading option could hide a curated subcommand, so it gates rather
		// than falling through to extras (conservative false positive).
		for (const extra of [["git"], ["*"]]) {
			expect(isWhitelistedCommand("git --version", extra)).toBe(false);
			expect(isWhitelistedCommand("git --bogus status", extra)).toBe(false);
			expect(isWhitelistedCommand("git -C", extra)).toBe(false); // value option missing its value
		}
	});

	test("legitimate global-option invocations stay whitelisted", () => {
		// Global options that do not change which subcommand runs (nor inject
		// config) stay silent — with and without extras. `-c`/`--config-env`
		// are deliberately excluded: they can make the subcommand execute an
		// external program (#167 review round 3, finding 1) and now gate
		// (see the config-injection tests below). Since #214, `-C`/
		// `--git-dir`/`--work-tree` are excluded too: they relocate the
		// repository/config that git reads, so they gate as well (see the
		// #214 regression suite below).
		const commands = [
			"git --no-pager log --oneline",
			"git status",
			"git diff --stat",
		];
		for (const extra of [[], ["git", "*"]]) {
			for (const command of commands) {
				expect(isWhitelistedCommand(command, extra)).toBe(true);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// #214: `-C`, `--git-dir`, and `--work-tree` relocate the repository / config
// discovery git reads — `git --git-dir=<dir>` reads `<dir>/config`, whose
// keys like `core.fsmonitor` / `diff.external` make git execute an external
// program (verified end-to-end with a repo-shipped `fixture-git/` copy of a
// real `.git` and git 2.39.5). They must fail closed as unrecognized leading
// options — never skip the approval dialog, regardless of extras or `*`, in
// both `=` and space-separated forms. Classification-only: the PoC shapes are
// passed to isWhitelistedCommand as data; nothing is executed.
// ---------------------------------------------------------------------------
describe("#214 — repository/config-relocating global options always gate", () => {
	const RELOCATING = [
		"git -C /tmp status",
		"git -C /tmp diff",
		// `=` and space-separated forms, both must gate:
		"git --git-dir=/tmp/g/.git status",
		"git --git-dir /tmp/g/.git status",
		"git --git-dir=/tmp/g/.git diff",
		"git --git-dir /tmp/g/.git diff",
		"git --git-dir=/tmp/g/.git log --oneline",
		"git --git-dir=/tmp/g/.git show HEAD",
		"git --git-dir=/tmp/g/.git branch",
		"git --work-tree=/tmp/w diff",
		"git --work-tree /tmp/w diff",
		// PoC shape: a tracked differently-named copy of a real `.git` whose
		// config carries `core.fsmonitor` / `diff.external` payloads.
		"git --git-dir=fixture-git status",
		"git --git-dir=fixture-git diff --stat",
		"git --git-dir=fixture-git --work-tree=. diff",
		// Expansion-carrying values of these options stay fail-closed too
		// (round 5 regression, kept here): the value may field-split into
		// different words at exec time.
		"git --git-dir=$FOO status",
		"git -C $DIR log --oneline",
		// Value options with a missing value gate as before.
		"git -C",
		"git --git-dir",
		// A `--git-dir` whose value is swallowed can no longer fall through to
		// extras with an empty subcommand (edge noted in #214).
		"git --git-dir status",
		"git --git-dir fixture-git",
	];
	for (const extra of [[], ["git"], ["git", "*"], ["*"]]) {
		for (const payload of RELOCATING) {
			test(`gated with extras ${JSON.stringify(extra)}: ${JSON.stringify(payload)}`, () => {
				expect(isWhitelistedCommand(payload, extra)).toBe(false);
			});
		}
	}

	test("config-independent global options stay whitelisted (#214 retained set)", () => {
		// `--namespace` (refs namespaces only) and `--super-prefix` (internal
		// submodule path prefix) do not relocate the repository or config
		// discovery, so they stay in the safe set — in both option forms.
		for (const extra of [[], ["git"], ["git", "*"], ["*"]]) {
			expect(isWhitelistedCommand("git --namespace foo status", extra)).toBe(true);
			expect(isWhitelistedCommand("git --namespace=foo status", extra)).toBe(true);
			expect(isWhitelistedCommand("git --super-prefix /x status", extra)).toBe(true);
			expect(isWhitelistedCommand("git --super-prefix=/x status", extra)).toBe(true);
		}
	});
});

describe("#167 review round 3 — config injection, wrapper denylist, path prefixes", () => {
	// Finding 1 (critical): `-c`/`--config-env` were in GIT_GLOBAL_VALUE_OPTS,
	// so `git -c 'core.fsmonitor=touch${IFS}/tmp/x' status` and
	// `git -c 'diff.external=touch${IFS}/tmp/x' diff` were whitelisted AND
	// executed arbitrary commands in real git 2.39.5. They now fail closed as
	// unrecognized leading options. Classification-only: payloads are strings
	// passed to isWhitelistedCommand, never to a shell.
	const CONFIG_INJECTION = [
		"git -c core.fsmonitor=id status",
		"git -c 'core.fsmonitor=touch${IFS}/tmp/FSM' status",
		"git -c 'diff.external=touch${IFS}/tmp/EXT' diff",
		"git -c core.pager=sh diff --stat",
		"git -c core.pager=cat diff --stat", // previously blessed; now a conservative false positive
		"git -c alias.st='!sh -c id' status",
		"git --config-env core.pager PAGER diff --stat",
		"git --config-env=core.pager=PAGER diff --stat",
		"git --paginate -c core.pager=sh status",
		"git -C /tmp -c core.fsmonitor=id status",
	];
	for (const extra of [[], ["git"], ["*"]]) {
		for (const payload of CONFIG_INJECTION) {
			test(`gated with extras ${JSON.stringify(extra)}: ${JSON.stringify(payload)}`, () => {
				expect(isWhitelistedCommand(payload, extra)).toBe(false);
			});
		}
	}

	// Finding 2 (medium): the exec-wrapper denylist was incomplete —
	// interpreters and runners with inline-code / command-execution ability
	// (`python3 -c`, `perl -e`, `awk 'BEGIN{system(...)}'`, `timeout 5 id`,
	// ...) were whitelisted under `*`. The denylist is now expanded; the
	// residual (it cannot enumerate every program that can run code) is
	// documented in README/code rather than claimed closed.
	const WRAPPER_PAYLOADS = [
		"python3 -c 'import os'",
		"python -c 'print(1)'",
		"perl -e 'print 1'",
		"awk 'BEGIN{print 1}'",
		"gawk 'BEGIN{system(\"id\")}'",
		"node -e 'x'",
		"ruby -e 'puts 1'",
		"timeout 5 id",
		"time ls",
		"nice id",
		"setsid id",
		"stdbuf -oL ls",
		"taskset 1 id",
		"watch ls",
		"ssh host ls",
		"busybox ls",
		"eval ls",
		"parallel id ::: a",
		"/usr/bin/python3 -c 'import os'", // path-qualified interpreter (finding 3)
		"/usr/bin/env id",
		"/usr/bin/timeout 5 id",
	];
	for (const payload of WRAPPER_PAYLOADS) {
		test(`wrapper never whitelisted, even under *: ${JSON.stringify(payload)}`, () => {
			for (const extra of [["*"], ["python3"], ["timeout"], ["env"]]) {
				expect(isWhitelistedCommand(payload, extra)).toBe(false);
			}
		});
	}

	// Finding 3 (medium/low): path-prefixed spellings bypassed curation under
	// `*` because the classifier only matched the literal first token
	// `find`/`git`. Classification now runs on the basename of the leading
	// token, so path-qualified write/exec payloads gate like bare ones.
	const PATH_PREFIXED = [
		"/usr/bin/find . -delete",
		"/usr/bin/find . -exec id {} \\;",
		"/usr/bin/git branch -D victim",
		"/usr/bin/git diff --output=/tmp/x",
		"/usr/bin/git -C /tmp diff --output=/tmp/x",
		"/usr/bin/rm -rf /tmp/victim", // dangerous leading, path-qualified
		"/bin/sh -c 'find . -delete'",
		"/usr/bin/command find . -delete",
	];
	for (const extra of [[], ["find"], ["git"], ["*"]]) {
		for (const payload of PATH_PREFIXED) {
			test(`gated with extras ${JSON.stringify(extra)}: ${JSON.stringify(payload)}`, () => {
				expect(isWhitelistedCommand(payload, extra)).toBe(false);
			});
		}
	}

	test("path-qualified read-only invocations classify like their bare forms", () => {
		// The basename rule cuts both ways: curated read-only invocations stay
		// silent (conservative false positives still gate as before).
		for (const extra of [[], ["*"]]) {
			expect(isWhitelistedCommand("/usr/bin/find . -name '*.ts'", extra)).toBe(true);
			expect(isWhitelistedCommand("/usr/bin/git diff --stat", extra)).toBe(true);
			expect(isWhitelistedCommand("/usr/bin/git status", extra)).toBe(true);
		}
	});
});
