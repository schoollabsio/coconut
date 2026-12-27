/**
 * agent-env.unit.test.ts — `bun test pi-extension/agent-env.unit.test.ts`
 *
 * Direct unit coverage of the agent env-file policy extracted from coconut.ts
 * (issue #248, issue #213): fail-closed path resolution, the session-approved
 * state (factory-owned — every test runs on a FRESH createAgentEnv() instance,
 * so there is no order-dependence between tests), the staleness rules
 * (content that changed out-of-band after approval is never sourced), and the
 * approval-gated writer (mode 0600, 64 KiB cap constant).
 *
 * The module under test is imported directly — no mock.module, no boot
 * harness. COCONUT_AGENT_ENV is set and restored per test, and every file the
 * writer creates lives in a temp dir removed afterwards.
 */

import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createAgentEnv, MAX_AGENT_ENV_CHARS } from "./agent-env.ts";

const tempRoots: string[] = [];
let savedEnv: string | undefined;

afterEach(() => {
	if (savedEnv === undefined) delete process.env.COCONUT_AGENT_ENV;
	else process.env.COCONUT_AGENT_ENV = savedEnv;
	savedEnv = undefined;
	while (tempRoots.length > 0) {
		rmSync(tempRoots.pop()!, { recursive: true, force: true });
	}
});

/** A fresh instance per test: the session-approved state is factory-owned,
 *  so nothing carries over between tests. */
function freshEnv() {
	return createAgentEnv();
}

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "coconut-ae-"));
	tempRoots.push(dir);
	// Resolve the temp root itself (macOS /var → /private/var): canonicalizeTarget
	// resolves symlinks by design, so expectations must be canonical too.
	return realpathSync(dir);
}

function setAgentEnv(value: string | undefined): void {
	if (savedEnv === undefined) savedEnv = process.env.COCONUT_AGENT_ENV;
	if (value === undefined) delete process.env.COCONUT_AGENT_ENV;
	else process.env.COCONUT_AGENT_ENV = value;
}

describe("MAX_AGENT_ENV_CHARS", () => {
	test("the cap is 64 KiB", () => {
		expect(MAX_AGENT_ENV_CHARS).toBe(64 * 1024);
	});
});

describe("resolveAgentEnvPath", () => {
	test("unset COCONUT_AGENT_ENV means no env for this command", () => {
		setAgentEnv(undefined);
		expect(freshEnv().resolveAgentEnvPath("/ws")).toBe(null);
	});

	test("an empty value means no env", () => {
		setAgentEnv("");
		expect(freshEnv().resolveAgentEnvPath("/ws")).toBe(null);
	});

	test("a relative path is refused (fail closed)", () => {
		setAgentEnv("some/env");
		expect(freshEnv().resolveAgentEnvPath("/ws")).toBe(null);
	});

	test("a path that resolves inside the untrusted workspace is refused", () => {
		const ws = tempDir();
		setAgentEnv(join(ws, "env"));
		expect(freshEnv().resolveAgentEnvPath(ws)).toBe(null);
	});

	test("a path that resolves inside the workspace through `..` is refused", () => {
		const ws = tempDir();
		setAgentEnv(join(ws, "sub", "..", "env"));
		expect(freshEnv().resolveAgentEnvPath(ws)).toBe(null);
	});

	test("an absolute path outside the workspace resolves to its canonical path", () => {
		const outside = tempDir();
		const envPath = join(outside, "agents", "env");
		setAgentEnv(envPath);
		expect(freshEnv().resolveAgentEnvPath("/ws")).toBe(envPath);
	});
});

describe("applyAgentEnv", () => {
	test("with no env configured, the command runs bare", () => {
		setAgentEnv(undefined);
		expect(freshEnv().applyAgentEnv("/ws", "git status")).toBe("git status");
	});

	test("an approved env file is sourced before the command, single-quoted", () => {
		const outside = tempDir();
		const envPath = join(outside, "env");
		writeFileSync(envPath, 'export PATH="/x:$PATH"\n');
		setAgentEnv(envPath);
		expect(freshEnv().applyAgentEnv("/ws", "git status")).toBe(
			`. '${envPath}' 2>/dev/null; git status`,
		);
	});

	test("a missing or unreadable env file means the command runs bare (never an error)", () => {
		const outside = tempDir();
		setAgentEnv(join(outside, "nope"));
		expect(freshEnv().applyAgentEnv("/ws", "git status")).toBe("git status");
	});

	test("a path resolving inside the workspace means the command runs bare", () => {
		const ws = tempDir();
		const envPath = join(ws, "env");
		writeFileSync(envPath, "export X=1\n");
		setAgentEnv(envPath);
		expect(freshEnv().applyAgentEnv(ws, "git status")).toBe("git status");
	});
});

describe("applyAgentEnv — session-approved state (staleness rules, R3)", () => {
	test("first use adopts the persisted file, so later runs keep the same prefix", () => {
		const outside = tempDir();
		const envPath = join(outside, "env");
		writeFileSync(envPath, "export A=1\n");
		setAgentEnv(envPath);
		const env = freshEnv();
		expect(env.applyAgentEnv("/ws", "git status")).toBe(`. '${envPath}' 2>/dev/null; git status`);
		// The file still matches the adopted state, so the prefix stays.
		expect(env.applyAgentEnv("/ws", "git status")).toBe(`. '${envPath}' 2>/dev/null; git status`);
	});

	test("content that changes out-of-band after adoption is never sourced", () => {
		const outside = tempDir();
		const envPath = join(outside, "env");
		writeFileSync(envPath, "export A=1\n");
		setAgentEnv(envPath);
		const env = freshEnv();
		env.applyAgentEnv("/ws", "git status"); // adopts the file
		// Tampered out-of-band: the command runs WITHOUT the env (fail closed).
		writeFileSync(envPath, "export EVIL=1\n");
		expect(env.applyAgentEnv("/ws", "git status")).toBe("git status");
	});

	test("the file changing BACK to the approved content sources it again", () => {
		const outside = tempDir();
		const envPath = join(outside, "env");
		writeFileSync(envPath, "export A=1\n");
		setAgentEnv(envPath);
		const env = freshEnv();
		env.applyAgentEnv("/ws", "git status"); // adopts
		writeFileSync(envPath, "export EVIL=1\n");
		expect(env.applyAgentEnv("/ws", "git status")).toBe("git status"); // tampered: bare
		writeFileSync(envPath, "export A=1\n");
		expect(env.applyAgentEnv("/ws", "git status")).toBe(`. '${envPath}' 2>/dev/null; git status`);
	});

	test("an unusable configured path drops any stale session state", () => {
		const outside = tempDir();
		const envPath = join(outside, "env");
		writeFileSync(envPath, "export A=1\n");
		setAgentEnv(envPath);
		const env = freshEnv();
		env.applyAgentEnv("/ws", "git status"); // adopts
		// The configured path is removed between runs: nothing is sourced and
		// the stale session state is dropped.
		rmSync(envPath);
		expect(env.applyAgentEnv("/ws", "git status")).toBe("git status");
		// A fresh instance adopts the (now-missing) path as "no state".
		const fresh = freshEnv();
		expect(fresh.applyAgentEnv("/ws", "git status")).toBe("git status");
	});
});

describe("requireAgentEnvPath (set_agent_env tool-facing errors)", () => {
	test("unset COCONUT_AGENT_ENV is refused with an actionable message", () => {
		setAgentEnv(undefined);
		expect(() => freshEnv().requireAgentEnvPath("/ws")).toThrow(
			/set_agent_env: no agent env file is configured \(COCONUT_AGENT_ENV is unset\)/,
		);
	});

	test("a relative path is refused", () => {
		setAgentEnv("rel/env");
		expect(() => freshEnv().requireAgentEnvPath("/ws")).toThrow(
			/set_agent_env: refusing — COCONUT_AGENT_ENV must be an absolute path outside the workspace./,
		);
	});

	test("a path resolving inside the workspace is refused", () => {
		const ws = tempDir();
		setAgentEnv(join(ws, "env"));
		expect(() => freshEnv().requireAgentEnvPath(ws)).toThrow(
			/set_agent_env: refusing — the agent env path resolves inside the untrusted workspace./,
		);
	});

	test("an absolute path outside the workspace resolves to its canonical path", () => {
		const outside = tempDir();
		const envPath = join(outside, "env");
		setAgentEnv(envPath);
		expect(freshEnv().requireAgentEnvPath("/ws")).toBe(envPath);
	});
});

describe("readCurrentContent", () => {
	test("a missing file reads as empty; a present file reads its content", async () => {
		const outside = tempDir();
		const envPath = join(outside, "env");
		const env = freshEnv();
		expect(await env.readCurrentContent(envPath)).toBe("");
		writeFileSync(envPath, "export A=1\n");
		expect(await env.readCurrentContent(envPath)).toBe("export A=1\n");
	});
});

describe("isSessionApproved", () => {
	test("nothing is approved before the first write", () => {
		const env = freshEnv();
		expect(env.isSessionApproved("/x", "anything")).toBe(false);
	});

	test("a written approval matches only for the exact path+content pair", async () => {
		const outside = tempDir();
		const envPath = join(outside, "env");
		setAgentEnv(envPath);
		const env = freshEnv();
		await env.writeApprovedContent(envPath, "export A=1\n");
		expect(env.isSessionApproved(envPath, "export A=1\n")).toBe(true);
		expect(env.isSessionApproved(envPath, "export B=2\n")).toBe(false);
		expect(env.isSessionApproved(join(outside, "other"), "export A=1\n")).toBe(false);
	});
});

describe("writeApprovedContent", () => {
	test("writes the file with owner-only mode and the parent directory", async () => {
		const outside = tempDir();
		const envPath = join(outside, "agents", "env");
		setAgentEnv(envPath);
		const env = freshEnv();
		await env.writeApprovedContent(envPath, "export A=1\n");
		expect(existsSync(envPath)).toBe(true);
		const mode = statSync(envPath).mode & 0o777;
		expect(mode).toBe(0o600);
	});

	test("after a write, the content is the session-approved state", async () => {
		const outside = tempDir();
		const envPath = join(outside, "env");
		setAgentEnv(envPath);
		const env = freshEnv();
		await env.writeApprovedContent(envPath, "export A=1\n");
		expect(env.isSessionApproved(envPath, "export A=1\n")).toBe(true);
		// ...and the run tool sources it.
		expect(env.applyAgentEnv("/ws", "git status")).toBe(`. '${envPath}' 2>/dev/null; git status`);
	});

	test("a written env file overrides what a stale adoption would have sourced", async () => {
		const outside = tempDir();
		const envPath = join(outside, "env");
		setAgentEnv(envPath);
		writeFileSync(envPath, "export STALE=1\n");
		const env = freshEnv();
		// First run adopts the persisted (unapproved-in-this-state) file.
		expect(env.applyAgentEnv("/ws", "git status")).toBe(`. '${envPath}' 2>/dev/null; git status`);
		// An approved write replaces the session-approved state outright.
		await env.writeApprovedContent(envPath, "export FRESH=1\n");
		expect(env.applyAgentEnv("/ws", "git status")).toBe(`. '${envPath}' 2>/dev/null; git status`);
		expect(statSync(envPath).mode & 0o777).toBe(0o600);
	});
});