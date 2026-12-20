/**
 * bash-gating.test.ts — `bun test` in pi-extension/.
 *
 * Covers the issue #149 fix: the whitelist bypass payloads must NEVER
 * classify as whitelisted (a whitelisted command skips ctx.ui.confirm
 * entirely), legitimate read-only invocations and un-dangerous compounds must
 * keep running silently, and COCONUT_BASH_WHITELIST extras cannot re-open
 * the hole.
 *
 * NOTE: payloads are CLASSIFIED here, never executed — the tests only assert
 * the gate decision, they do not run any command.
 */

import { describe, expect, test } from "bun:test";
import {
	buildBashWhitelist,
	containsForbiddenMetacharacters,
	DEFAULT_READ_ONLY,
	isWhitelistedCommand,
	splitSegments,
} from "./bash-gating.ts";

const whitelist = buildBashWhitelist("");

// True when the command requires the approval dialog (i.e. is not whitelisted).
function requiresApproval(command: string, wl: string[] = whitelist): boolean {
	return !isWhitelistedCommand(command, wl);
}

describe("issue #149 bypass payloads are never whitelisted (approval required)", () => {
	const bypassPayloads: [string, string][] = [
		["bare & background operator", "ls & rm -rf ~"],
		["bare & between two harmless commands", "ls & ls"],
		["bare & with a leading whitelist prefix hiding the payload", "cat x & rm -rf ~"],
		["command substitution in a whitelisted prefix", "echo $(touch /tmp/pwned)"],
		["command substitution via backticks", "echo `touch /tmp/pwned`"],
		["command substitution in the second segment", "ls && echo $(whoami)"],
		["command substitution behind a pipe", "echo x | cat $(id)"],
		["input redirection", "ls < /dev/null"],
		["heredoc", "ls << EOF"],
		["output redirection", "echo pwned > /tmp/pwned"],
		["stderr redirect on a read-only command", "ls 2>/dev/null"],
		["newline smuggling a second command", "ls\nrm -rf ~"],
		["substitution hidden inside quotes (fail closed)", 'echo "$(touch /tmp/pwned)"'],
		["pre-existing dangerous segments still gate", "rm -rf ~"],
		["pre-existing compound with dangerous segment", "ls && rm -rf ~"],
	];

	for (const [name, command] of bypassPayloads) {
		test(`${name}: "${command}"`, () => {
			expect(isWhitelistedCommand(command, whitelist)).toBe(false);
			expect(requiresApproval(command)).toBe(true);
		});
	}

	test("containsForbiddenMetacharacters flags each rejected construct", () => {
		expect(containsForbiddenMetacharacters("echo $(id)")).toBe(true);
		expect(containsForbiddenMetacharacters("echo `id`")).toBe(true);
		expect(containsForbiddenMetacharacters("ls < /dev/null")).toBe(true);
		expect(containsForbiddenMetacharacters("ls > /tmp/x")).toBe(true);
		expect(containsForbiddenMetacharacters("ls & ls")).toBe(true);
		expect(containsForbiddenMetacharacters("ls\nls")).toBe(true);
		// && is a safe conjunction, not a bare &.
		expect(containsForbiddenMetacharacters("ls && ls")).toBe(false);
		expect(containsForbiddenMetacharacters("echo hello")).toBe(false);
	});
});

describe("legitimate read-only invocations stay whitelisted (run silently)", () => {
	const legitimate = [
		"ls",
		"ls -la",
		"ls -la /tmp",
		"echo hello",
		"git status",
		"git status --short",
		"git diff --stat",
		"git log --oneline -5",
		"cat README.md",
		"pwd",
		"grep -rn todo src",
		"head -20 README.md",
	];

	for (const command of legitimate) {
		test(`"${command}"`, () => {
			expect(isWhitelistedCommand(command, whitelist)).toBe(true);
		});
	}

	const legitimateCompounds = [
		"ls && git status",
		"ls && echo hello || pwd",
		"git status; git diff --stat",
		"git log | head -5",
	];

	for (const command of legitimateCompounds) {
		test(`compound "${command}"`, () => {
			expect(isWhitelistedCommand(command, whitelist)).toBe(true);
		});
	}
});

describe("COCONUT_BASH_WHITELIST extras cannot re-open the bypass", () => {
	test("an extra prefix widens the whitelist but never the metacharacter rules", () => {
		const wl = buildBashWhitelist("mytool, my-other-tool");
		// The extra prefix works on its own...
		expect(isWhitelistedCommand("mytool build", wl)).toBe(true);
		// ...but cannot smuggle substitution, redirection, or backgrounding.
		expect(isWhitelistedCommand("mytool build $(rm -rf ~)", wl)).toBe(false);
		expect(isWhitelistedCommand("mytool build `rm -rf ~`", wl)).toBe(false);
		expect(isWhitelistedCommand("mytool build > /tmp/x", wl)).toBe(false);
		expect(isWhitelistedCommand("mytool build < /dev/null", wl)).toBe(false);
		expect(isWhitelistedCommand("mytool build & rm -rf ~", wl)).toBe(false);
		expect(isWhitelistedCommand("mytool build\nrm -rf ~", wl)).toBe(false);
	});

	test("the '*' allow-everything entry still fails closed", () => {
		const wl = buildBashWhitelist("*");
		expect(isWhitelistedCommand("ls -la", wl)).toBe(true);
		expect(isWhitelistedCommand("ls & rm -rf ~", wl)).toBe(false);
		expect(isWhitelistedCommand("echo $(touch /tmp/pwned)", wl)).toBe(false);
		expect(isWhitelistedCommand("ls < /dev/null", wl)).toBe(false);
	});

	test("buildBashWhitelist merges defaults with trimmed, non-empty extras", () => {
		const wl = buildBashWhitelist(" go test ,, make ");
		expect(wl[0]).toBe(DEFAULT_READ_ONLY[0]);
		expect(wl).toContain("go test");
		expect(wl).toContain("make");
		expect(wl).not.toContain("");
	});
});

describe("approval-required path", () => {
	// The run tool routes every command through this exact decision:
	// `if (!isWhitelistedCommand(...)) await ctx.ui.confirm(...)`. A false
	// result means the approval dialog fires — nothing else can skip it.
	test("every bypass payload above requires the dialog", () => {
		const payloads = [
			"ls & rm -rf ~",
			"echo $(touch /tmp/pwned)",
			"echo `touch /tmp/pwned`",
			"ls < /dev/null",
			"ls << EOF",
			"echo pwned > /tmp/pwned",
		];
		for (const command of payloads) {
			expect(requiresApproval(command)).toBe(true);
		}
	});

	test("the default whitelist is exactly the curated read-only list with no extras", () => {
		expect(whitelist).toEqual(DEFAULT_READ_ONLY);
	});
});

describe("splitSegments", () => {
	test("splits on &&, ||, ;, |, and newlines but not on a bare &", () => {
		expect(splitSegments("ls && git status")).toEqual(["ls ", " git status"]);
		expect(splitSegments("git log | head")).toEqual(["git log ", " head"]);
		expect(splitSegments("a; b\nc || d")).toEqual(["a", " b", "c ", " d"]);
		// A bare & is NOT a separator — the stage-1 scan rejects it before
		// this splitter is ever reached (issue #149).
		expect(splitSegments("ls & ls")).toEqual(["ls & ls"]);
	});
});