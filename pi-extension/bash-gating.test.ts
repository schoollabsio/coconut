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
	test("git subcommands take flags only — unflagged extra tokens gate", () => {
		expect(isWhitelistedCommand("git status")).toBe(true);
		expect(isWhitelistedCommand("git status --short")).toBe(true);
		expect(isWhitelistedCommand("git status HEAD")).toBe(false);
		expect(isWhitelistedCommand("git diff HEAD~1")).toBe(false);
		// Conservative false positive we accept: `git show HEAD` / `git log <ref>`
		// gate for approval until #150 decides how git invocations are handled.
		expect(isWhitelistedCommand("git show HEAD")).toBe(false);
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