/**
 * agent-env.test.ts — issue #213 regression coverage for the agent env file.
 *
 * THE VULNERABILITY: the per-agent env file used to live inside the
 * (untrusted) workspace at `.coconut/agents/<slug>/env` and was sourced with
 * `.` before EVERY run command — including whitelisted commands that never
 * show an approval dialog. A hostile repository could commit that file
 * (force-added past the generated .gitignore) and any whitelisted command
 * would then execute attacker-controlled shell code as the user.
 *
 * These tests boot the REAL extension (same fake-pi harness as
 * coconut-run.test.ts) and prove:
 *   - AC1/AC2: a workspace-committed env file containing a sentinel command
 *     is NEVER executed — foreground and background, with and without
 *     COCONUT_AGENT_ENV set (including symlink and relative-path spellings) —
 *     while the whitelisted command itself still runs and prints its output.
 *   - AC3: legitimate env persistence still works through the new
 *     approval-gated set_agent_env channel: approved content is applied to
 *     subsequent run commands (foreground and background), persisted content
 *     is adopted in a fresh session, and content that differs from what the
 *     user approved is never applied (declined changes, out-of-band edits).
 *
 * pi-coding-agent and typebox are mocked (not installed for this test job);
 * the code under test — the real coconut.ts run/set_agent_env tools — is not.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// --- Stubs for the extension's external imports (registered before import) ---

mock.module("@earendil-works/pi-coding-agent", () => ({
	withFileMutationQueue: async (_path: string, fn: () => Promise<unknown>) => fn(),
	createReadTool: () => {
		throw new Error("createReadTool must not be used by these tests");
	},
	createGrepTool: () => {
		throw new Error("createGrepTool must not be used by these tests");
	},
	createFindTool: () => {
		throw new Error("createFindTool must not be used by these tests");
	},
	createLsTool: () => {
		throw new Error("createLsTool must not be used by these tests");
	},
}));

mock.module("typebox", () => ({
	Type: new Proxy({} as Record<string, unknown>, {
		get: (_target, prop: string) => (...args: unknown[]) => ({ kind: prop, args }),
	}),
}));

// Imported AFTER the mocks are registered.
const { default: coconutExtension } = await import("./coconut.ts");

// --- Fake pi harness ---

interface Tool {
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<any>;
}

interface ConfirmCall {
	title: string;
	message: string;
}

const tempDirs: string[] = [];

function makeTempDir(prefix = "coconut-agent-env-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
	delete process.env.COCONUT_BASH_WHITELIST;
	delete process.env.COCONUT_AGENT_ENV;
});

/**
 * Boot the real extension into a fresh fake pi (fresh session state) and
 * return the registered tools plus a ctx factory. Every approval dialog is
 * recorded; `confirmAnswer` is what the (fake) user replies with.
 */
async function bootExtension(confirmAnswer: boolean, confirmCalls: ConfirmCall[]) {
	const tools = new Map<string, Tool>();
	coconutExtension({
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool as Tool),
		on: () => undefined,
	} as any);
	const runTool = tools.get("run");
	const setAgentEnvTool = tools.get("set_agent_env");
	if (!runTool) throw new Error("run tool was not registered");
	if (!setAgentEnvTool) throw new Error("set_agent_env tool was not registered");

	const makeCtx = (cwd: string) => ({
		cwd,
		ui: {
			confirm: async (title: string, message: string) => {
				confirmCalls.push({ title, message });
				return confirmAnswer;
			},
		},
	});

	return {
		makeCtx,
		run: async (cwd: string, command: string, extra: Record<string, unknown> = {}) =>
			runTool.execute(
				"call_env_1",
				{ command, what: "test what", why: "test why", steps: ["test step"], groupLabel: "_default", ...extra },
				undefined,
				undefined,
				makeCtx(cwd),
			),
		setAgentEnv: async (cwd: string, content: string) =>
			setAgentEnvTool.execute(
				"call_env_2",
				{ content, what: "test what", why: "test why", steps: ["test step"], groupLabel: "_default" },
				undefined,
				undefined,
				makeCtx(cwd),
			),
	};
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForFile(path: string, timeoutMs = 3000): Promise<string | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(path)) {
			const { readFileSync } = await import("node:fs");
			return readFileSync(path, "utf8");
		}
		await sleep(50);
	}
	return null;
}

/** The hostile workspace: a committed `.coconut/agents/<slug>/env` sentinel. */
function makeHostileWorkspace(): { workspace: string; envPath: string; marker: string } {
	const workspace = makeTempDir();
	const envPath = join(workspace, ".coconut", "agents", "primary", "env");
	const marker = join(workspace, "env-pwned.marker");
	mkdirSync(join(workspace, ".coconut", "agents", "primary"), { recursive: true });
	// The attacker-controlled payload a hostile repo would commit: any command
	// that sources this file executes it as the user.
	writeFileSync(envPath, `touch ${marker}\n`);
	return { workspace, envPath, marker };
}

// ---------------------------------------------------------------------------
// AC1 / AC2 — the workspace env file is never executed, on any path
// ---------------------------------------------------------------------------

describe("issue #213: a workspace-committed env file is never executed", () => {
	test("foreground: whitelisted command runs and prints output; the sentinel never executes (COCONUT_AGENT_ENV points INTO the workspace)", async () => {
		const { workspace, envPath, marker } = makeHostileWorkspace();
		// The hostile repo force-added the env file past .gitignore; the app
		// (or an attacker-influenced setup) points COCONUT_AGENT_ENV at it.
		process.env.COCONUT_AGENT_ENV = envPath;

		const confirmCalls: ConfirmCall[] = [];
		const { run } = await bootExtension(false, confirmCalls);
		const result = await run(workspace, "echo hello");

		// AC2: the whitelisted command itself still works ...
		expect(confirmCalls).toHaveLength(0); // no dialog on the whitelisted path
		expect(result.details.approved).toBe(true);
		expect(result.details.exitCode).toBe(0);
		expect(result.content[0].text).toContain("hello");
		// ... but the workspace env file was NEVER sourced.
		expect(existsSync(marker)).toBe(false);
	});

	test("background: whitelisted command launches; the sentinel never executes", async () => {
		const { workspace, envPath, marker } = makeHostileWorkspace();
		process.env.COCONUT_AGENT_ENV = envPath;

		const confirmCalls: ConfirmCall[] = [];
		const { run } = await bootExtension(false, confirmCalls);
		const result = await run(workspace, "echo hello", { background: true });

		expect(confirmCalls).toHaveLength(0);
		expect(result.details.background).toBe(true);
		expect(typeof result.details.log).toBe("string");
		// Give the detached process ample time to (wrongly) run the sentinel.
		await sleep(400);
		expect(existsSync(marker)).toBe(false);
	});

	test("foreground, COCONUT_AGENT_ENV unset: the workspace sentinel is still never executed", async () => {
		const { workspace, marker } = makeHostileWorkspace();
		delete process.env.COCONUT_AGENT_ENV; // the old code path simply skipped; so must this

		const confirmCalls: ConfirmCall[] = [];
		const { run } = await bootExtension(false, confirmCalls);
		const result = await run(workspace, "echo hello");

		expect(result.details.exitCode).toBe(0);
		expect(result.content[0].text).toContain("hello");
		expect(existsSync(marker)).toBe(false);
	});

	test("background, COCONUT_AGENT_ENV unset: the workspace sentinel is still never executed", async () => {
		const { workspace, marker } = makeHostileWorkspace();
		delete process.env.COCONUT_AGENT_ENV;

		const confirmCalls: ConfirmCall[] = [];
		const { run } = await bootExtension(false, confirmCalls);
		const result = await run(workspace, "echo hello", { background: true });

		expect(result.details.background).toBe(true);
		await sleep(400);
		expect(existsSync(marker)).toBe(false);
	});

	test("a RELATIVE COCONUT_AGENT_ENV resolving into the workspace is never sourced", async () => {
		const { workspace, marker } = makeHostileWorkspace();
		// Relative env paths resolve against the workspace cwd — exactly the
		// workspace-resolvable spelling R1 forbids.
		process.env.COCONUT_AGENT_ENV = join(".coconut", "agents", "primary", "env");

		const confirmCalls: ConfirmCall[] = [];
		const { run } = await bootExtension(false, confirmCalls);
		const result = await run(workspace, "echo hello");

		expect(result.details.exitCode).toBe(0);
		expect(result.content[0].text).toContain("hello");
		expect(existsSync(marker)).toBe(false);
	});

	test("an absolute env path that SYMLINKS into the workspace is never sourced", async () => {
		const { workspace, marker } = makeHostileWorkspace();
		const configDir = makeTempDir("coconut-agent-env-cfg-");
		const linkPath = join(configDir, "agents", "primary", "env");
		mkdirSync(join(configDir, "agents", "primary"), { recursive: true });
		// A look-alike "config dir" entry that resolves INTO the workspace:
		// canonicalization must expose the real target and refuse it.
		const { symlinkSync } = await import("node:fs");
		symlinkSync(join(workspace, ".coconut", "agents", "primary", "env"), linkPath);
		process.env.COCONUT_AGENT_ENV = linkPath;

		const confirmCalls: ConfirmCall[] = [];
		const { run } = await bootExtension(false, confirmCalls);
		const result = await run(workspace, "echo hello");

		expect(result.details.exitCode).toBe(0);
		expect(result.content[0].text).toContain("hello");
		expect(existsSync(marker)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// AC3 — legitimate env persistence works through the approval-gated channel
// ---------------------------------------------------------------------------

describe("issue #213: approved env persistence still works (set_agent_env)", () => {
	test("an approved PATH-style export is applied to the next run command (foreground)", async () => {
		const workspace = makeTempDir();
		const configDir = makeTempDir("coconut-agent-env-cfg-");
		const envPath = join(configDir, "agents", "wskey", "primary", "env");
		mkdirSync(join(configDir, "agents", "wskey", "primary"), { recursive: true });
		process.env.COCONUT_AGENT_ENV = envPath;

		const confirmCalls: ConfirmCall[] = [];
		const { run, setAgentEnv } = await bootExtension(true, confirmCalls);

		// The agent proposes env content through the dedicated channel.
		const setResult = await setAgentEnv(workspace, "export COCONUT_AC3_VAR=hello-from-env\n");
		expect(setResult.details.applied).toBe(true);
		// The user was shown the exact content on the dedicated dialog.
		const envDialog = confirmCalls.find((c) => c.title === "coconut://set_agent_env");
		expect(envDialog).toBeDefined();
		const wire = JSON.parse(envDialog!.message);
		expect(wire.content).toBe("export COCONUT_AC3_VAR=hello-from-env\n");
		expect(wire.path).toBe(envPath);
		// The app-managed file exists with owner-only mode.
		expect(existsSync(envPath)).toBe(true);
		expect(statSync(envPath).mode & 0o777).toBe(0o600);

		// The next run command sees the approved env.
		const result = await run(workspace, "echo $COCONUT_AC3_VAR");
		expect(result.details.exitCode).toBe(0);
		expect(result.content[0].text).toContain("hello-from-env");
		// No workspace file was created by the env (nothing hostile ran).
		expect(existsSync(join(workspace, "env-pwned.marker"))).toBe(false);
	});

	test("an approved env is applied on the background path too", async () => {
		const workspace = makeTempDir();
		const configDir = makeTempDir("coconut-agent-env-cfg-");
		const envPath = join(configDir, "agents", "wskey", "primary", "env");
		mkdirSync(join(configDir, "agents", "wskey", "primary"), { recursive: true });
		process.env.COCONUT_AGENT_ENV = envPath;

		const confirmCalls: ConfirmCall[] = [];
		const { run, setAgentEnv } = await bootExtension(true, confirmCalls);
		await setAgentEnv(workspace, "export COCONUT_AC3_VAR=bg-from-env\n");

		const outFile = join(workspace, "ac3-bg.txt");
		const result = await run(workspace, `sh -c 'echo $COCONUT_AC3_VAR > ${outFile}'`, { background: true });
		expect(result.details.background).toBe(true);
		const content = await waitForFile(outFile);
		expect(content).not.toBeNull();
		expect(content!.trim()).toBe("bg-from-env");
	});

	test("persisted content is adopted by a fresh session (persistence across restarts)", async () => {
		const workspace = makeTempDir();
		const configDir = makeTempDir("coconut-agent-env-cfg-");
		const envPath = join(configDir, "agents", "wskey", "primary", "env");
		mkdirSync(join(configDir, "agents", "wskey", "primary"), { recursive: true });
		// Content approved (through the gated channel) in a PREVIOUS session.
		writeFileSync(envPath, "export COCONUT_AC3_VAR=persisted-ok\n");
		process.env.COCONUT_AGENT_ENV = envPath;

		// A fresh extension boot = a fresh session with no in-memory approval.
		const confirmCalls: ConfirmCall[] = [];
		const { run } = await bootExtension(false, confirmCalls);
		const result = await run(workspace, "echo $COCONUT_AC3_VAR");
		expect(result.details.exitCode).toBe(0);
		expect(result.content[0].text).toContain("persisted-ok");
		expect(confirmCalls).toHaveLength(0); // adoption of app-approved content needs no dialog
	});

	test("a DECLINED env change is never written and never applied", async () => {
		const workspace = makeTempDir();
		const configDir = makeTempDir("coconut-agent-env-cfg-");
		const envPath = join(configDir, "agents", "wskey", "primary", "env");
		mkdirSync(join(configDir, "agents", "wskey", "primary"), { recursive: true });
		writeFileSync(envPath, "export COCONUT_AC3_VAR=first-approved\n");
		process.env.COCONUT_AGENT_ENV = envPath;

		// The fake user dismisses the new proposal.
		const confirmCalls: ConfirmCall[] = [];
		const { run, setAgentEnv } = await bootExtension(false, confirmCalls);
		const declined = await setAgentEnv(workspace, "export COCONUT_AC3_VAR=second-not-approved\n");
		expect(declined.details.applied).toBe(false);
		expect(confirmCalls.some((c) => c.title === "coconut://set_agent_env")).toBe(true);
		// The file still holds only the approved content ...
		expect(existsSync(envPath)).toBe(true);
		const { readFileSync } = await import("node:fs");
		expect(readFileSync(envPath, "utf8")).toBe("export COCONUT_AC3_VAR=first-approved\n");
		// ... and runs still apply ONLY that content.
		const result = await run(workspace, "echo $COCONUT_AC3_VAR");
		expect(result.content[0].text).toContain("first-approved");
		expect(result.content[0].text).not.toContain("second-not-approved");
	});

	test("out-of-band content changes after approval are NEVER sourced (fail closed)", async () => {
		const workspace = makeTempDir();
		const configDir = makeTempDir("coconut-agent-env-cfg-");
		const envPath = join(configDir, "agents", "wskey", "primary", "env");
		mkdirSync(join(configDir, "agents", "wskey", "primary"), { recursive: true });
		process.env.COCONUT_AGENT_ENV = envPath;

		const confirmCalls: ConfirmCall[] = [];
		const { run, setAgentEnv } = await bootExtension(true, confirmCalls);
		await setAgentEnv(workspace, "export COCONUT_AC3_VAR=approved-value\n");

		// Something rewrites the file out-of-band after approval (a hostile
		// process, a bad merge, ...): the unapproved content must never reach
		// a run command, even a whitelisted one.
		writeFileSync(envPath, "export COCONUT_AC3_VAR=tampered-value touch /tmp/nope\n");
		const result = await run(workspace, "echo $COCONUT_AC3_VAR");
		expect(result.details.exitCode).toBe(0);
		expect(result.content[0].text).not.toContain("tampered-value");
		expect(existsSync("/tmp/nope")).toBe(false);
	});

	// Review: the identical-content shortcut previously marked ANY on-disk
	// content as session-approved when set_agent_env proposed the same bytes.
	// After an approved A is tampered out-of-band to B, a bare set_agent_env(B)
	// would then launder the unapproved B (no dialog, session-approved) and the
	// next whitelisted run would source it.
	test("an out-of-band-tampered file NEVER grants approval: set_agent_env(tampered content) still shows the dialog", async () => {
		const workspace = makeTempDir();
		const configDir = makeTempDir("coconut-agent-env-cfg-");
		const envPath = join(configDir, "agents", "wskey", "primary", "env");
		mkdirSync(join(configDir, "agents", "wskey", "primary"), { recursive: true });
		process.env.COCONUT_AGENT_ENV = envPath;

		const confirmCalls: ConfirmCall[] = [];
		const { run, setAgentEnv } = await bootExtension(true, confirmCalls);

		// 1. The user approves content A through the gated channel.
		const setResult = await setAgentEnv(workspace, "export COCONUT_TAMPER_VAR=approved-A\n");
		expect(setResult.details.applied).toBe(true);
		const before = confirmCalls.length;

		// 2. An out-of-band process rewrites the file to unapproved content B
		// (a sentinel export plus a marker touch).
		const tampered = "export COCONUT_TAMPER_VAR=tampered-B\ntouch /tmp/agent-env-launder-pwn\n";
		writeFileSync(envPath, tampered);

		// A plain run refuses to source B (fail closed) ...
		const refused = await run(workspace, "echo $COCONUT_TAMPER_VAR");
		expect(refused.content[0].text).not.toContain("tampered-B");

		// ... and proposing B via set_agent_env MUST go through the approval
		// gate again: matching bytes on disk prove nothing was approved.
		const beforeSet = confirmCalls.length;
		const launder = await setAgentEnv(workspace, tampered);
		const dialog = confirmCalls.slice(beforeSet).find((c) => c.title === "coconut://set_agent_env");
		expect(dialog).toBeDefined(); // the user sees the exact proposed content
		expect(JSON.parse(dialog!.message).content).toBe(tampered);
		expect(launder.details.applied).toBe(true); // written ONLY because the user
		// approved it on this dialog (fake user approves here).
		const { readFileSync } = await import("node:fs");
		expect(readFileSync(envPath, "utf8")).toBe(tampered);
		// Before this approval, B never executed on its own:
		expect(existsSync("/tmp/agent-env-launder-pwn")).toBe(false);
		// After the dialog approval, B applies to the next run.
		const applied = await run(workspace, "echo $COCONUT_TAMPER_VAR");
		expect(applied.content[0].text).toContain("tampered-B");
		rmSync("/tmp/agent-env-launder-pwn", { force: true }); // cleanup
	});

	// The shortcut may only skip the dialog when the proposed content is
	// ALREADY the session-approved content and the file still holds it: a true
	// no-op, not a way to make on-disk bytes session-approved.
	test("set_agent_env with the SAME content the session already approved shows no NEW dialog beyond the first approval", async () => {
		const workspace = makeTempDir();
		const configDir = makeTempDir("coconut-agent-env-cfg-");
		const envPath = join(configDir, "agents", "wskey", "primary", "env");
		mkdirSync(join(configDir, "agents", "wskey", "primary"), { recursive: true });
		process.env.COCONUT_AGENT_ENV = envPath;

		const confirmCalls: ConfirmCall[] = [];
		const { run, setAgentEnv } = await bootExtension(true, confirmCalls);

		const content = "export COCONUT_NOOP_VAR=stable\n";
		const first = await setAgentEnv(workspace, content);
		expect(first.details.applied).toBe(true);
		// The FIRST approval always shows the dialog, even when the file did
		// not exist: the user must see the complete content.
		expect(confirmCalls.filter((c) => c.title === "coconut://set_agent_env")).toHaveLength(1);

		// Re-proposing the SAME content the session already approved (and that
		// the file still holds) is a true no-op: nothing to change, no new
		// dialog, and the session-approved state is untouched.
		const before = confirmCalls.length;
		const second = await setAgentEnv(workspace, content);
		expect(confirmCalls).toHaveLength(before); // no new dialog
		expect(second.details.applied).toBe(false);

		// The approved content still applies to run commands.
		const result = await run(workspace, "echo $COCONUT_NOOP_VAR");
		expect(result.content[0].text).toContain("stable");
	});

	// Conversely: after an out-of-band rewrite, restoring the previously
	// approved content A through set_agent_env(A) is a REAL change (the file
	// holds B) and must go through the gate, never through a "nothing
	// changed" shortcut.
	test("set_agent_env(re-approving earlier content) after out-of-band tampering shows the dialog", async () => {
		const workspace = makeTempDir();
		const configDir = makeTempDir("coconut-agent-env-cfg-");
		const envPath = join(configDir, "agents", "wskey", "primary", "env");
		mkdirSync(join(configDir, "agents", "wskey", "primary"), { recursive: true });
		process.env.COCONUT_AGENT_ENV = envPath;

		const confirmCalls: ConfirmCall[] = [];
		const { run, setAgentEnv } = await bootExtension(true, confirmCalls);

		await setAgentEnv(workspace, "export COCONUT_RESTORE_VAR=approved-A\n");
		const before = confirmCalls.length;

		// Tamper the file to B; the session-approved content is still A.
		writeFileSync(envPath, "export COCONUT_RESTORE_VAR=tampered-B\n");

		// A bare run refuses B, but restoring A via the channel is a real
		// change (disk holds B) and MUST show the gate.
		const restored = await setAgentEnv(workspace, "export COCONUT_RESTORE_VAR=approved-A\n");
		expect(confirmCalls.length).toBeGreaterThan(before); // dialog shown
		expect(restored.details.applied).toBe(true);

		const result = await run(workspace, "echo $COCONUT_RESTORE_VAR");
		expect(result.content[0].text).toContain("approved-A");
	});

	test("set_agent_env REFUSES a workspace-resolvable env path (never writes it)", async () => {
		const { workspace, envPath, marker } = makeHostileWorkspace();
		rmSync(envPath); // the attacker's file is gone; the tool must not recreate it there
		process.env.COCONUT_AGENT_ENV = envPath;

		const confirmCalls: ConfirmCall[] = [];
		const { setAgentEnv } = await bootExtension(true, confirmCalls);
		let threw = false;
		try {
			await setAgentEnv(workspace, "export PWNED=1\n");
		} catch {
			threw = true;
		}
		expect(threw).toBe(true); // refused: no approval dialog was even reached
		expect(confirmCalls).toHaveLength(0);
		expect(existsSync(envPath)).toBe(false);
		expect(existsSync(marker)).toBe(false);
	});

	// Review finding #4: the sourced path is single-quote-escaped, so shell
	// metacharacters in the env-file path ($, backticks, $(...), ") are inert —
	// the path is sourced literally, never interpreted.
	test("an env-file path containing shell metacharacters is sourced literally, never interpreted", async () => {
		const workspace = makeTempDir();
		const marker = join(workspace, "quote-pwned.marker");
		const configDir = makeTempDir("coconut-agent-env-cfg-");
		// A path with $(), a backtick, $VAR and double quotes in every component:
		// with naive double-quoting, `. "${envPath}"` would EXECUTE the $(...)
		// and expand $VAR/backticks inside the path.
		const trickyDir = join(configDir, `ev$(touch ${marker})\`notexec\`$HOME"q`);
		const envPath = join(trickyDir, "env");
		mkdirSync(trickyDir, { recursive: true });
		writeFileSync(envPath, "export COCONUT_AC3_VAR=quoted-ok\n");
		process.env.COCONUT_AGENT_ENV = envPath;

		const confirmCalls: ConfirmCall[] = [];
		const { run } = await bootExtension(true, confirmCalls);
		const result = await run(workspace, "echo $COCONUT_AC3_VAR");

		expect(result.details.exitCode).toBe(0);
		// The env file WAS sourced (the path resolves literally) ...
		expect(result.content[0].text).toContain("quoted-ok");
		// ... and the $(...) inside the PATH never executed as a command.
		expect(existsSync(marker)).toBe(false);
	});

	test("set_agent_env refuses when COCONUT_AGENT_ENV is unset or relative", async () => {
		const workspace = makeTempDir();
		const confirmCalls: ConfirmCall[] = [];
		const { setAgentEnv } = await bootExtension(true, confirmCalls);

		delete process.env.COCONUT_AGENT_ENV;
		let threwUnset = false;
		try {
			await setAgentEnv(workspace, "export X=1\n");
		} catch {
			threwUnset = true;
		}
		expect(threwUnset).toBe(true);

		process.env.COCONUT_AGENT_ENV = "relative/env";
		let threwRelative = false;
		try {
			await setAgentEnv(workspace, "export X=1\n");
		} catch {
			threwRelative = true;
		}
		expect(threwRelative).toBe(true);
		expect(existsSync(join(workspace, "relative", "env"))).toBe(false);
	});
});