/**
 * coconut-run.test.ts — end-to-end coverage of the run tool's approval gate.
 *
 * CI runs `bun test` in pi-extension/ with no node_modules (pi provides the
 * runtime imports), so the extension's two external packages are mocked here:
 * `@earendil-works/pi-coding-agent` and `typebox`. With those stubs, the real
 * coconut.ts extension is loaded into a fake pi, the real `run` tool is
 * registered, and its execute() is driven with a fake ctx whose ui.confirm
 * records every approval dialog — the same ctx.ui.confirm the Go backend
 * bridges to the actual dialog.
 *
 * This proves the gate behavior end to end: whitelisted commands run without
 * a dialog; every bypass payload from issue #149 opens coconut://run; a
 * declined payload is never executed (asserted via marker files that stay
 * untouched). Destructive payloads are never run by these tests — they are
 * classified and blocked, and the marker-file check proves it.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

// Imported AFTER the mocks are registered (dynamic import keeps the mocks
// ahead of coconut.ts's module-level schema construction).
const { default: coconutExtension } = await import("./coconut.ts");

// --- Fake pi harness ---

interface RunTool {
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

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "coconut-run-test-"));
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
 * Load the real extension into a fake pi and run one command through the real
 * run tool. `confirmResult` decides what the (fake) user answers to the
 * approval dialog; every dialog is recorded in confirmCalls.
 */
async function runCommand(
	command: string,
	opts: { confirmResult?: boolean; extraWhitelist?: string; cwd?: string } = {},
): Promise<{ result: any; confirmCalls: ConfirmCall[]; cwd: string }> {
	const cwd = opts.cwd ?? makeTempDir();
	const confirmCalls: ConfirmCall[] = [];
	const tools = new Map<string, RunTool>();
	if (opts.extraWhitelist === undefined) delete process.env.COCONUT_BASH_WHITELIST;
	else process.env.COCONUT_BASH_WHITELIST = opts.extraWhitelist;
	delete process.env.COCONUT_AGENT_ENV;

	coconutExtension({
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool as RunTool),
		on: () => undefined,
	} as any);

	const runTool = tools.get("run");
	if (!runTool) throw new Error("run tool was not registered");

	const result = await runTool.execute(
		"call_test_1",
		{ command, what: "test what", why: "test why", steps: ["test step"], groupLabel: "_default" },
		undefined,
		undefined,
		{
			cwd,
			ui: {
				confirm: async (title: string, message: string) => {
					confirmCalls.push({ title, message });
					return opts.confirmResult ?? false;
				},
			},
		},
	);
	return { result, confirmCalls, cwd };
}

// --- Tests ---

describe("run tool: whitelisted commands run silently (no approval dialog)", () => {
	test("echo hello executes without confirm", async () => {
		const { result, confirmCalls } = await runCommand("echo hello");
		expect(confirmCalls).toHaveLength(0);
		expect(result.details.approved).toBe(true);
		expect(result.details.exitCode).toBe(0);
		expect(result.content[0].text).toContain("hello");
	});

	test("ls -la executes without confirm", async () => {
		const { result, confirmCalls } = await runCommand("ls -la");
		expect(confirmCalls).toHaveLength(0);
		expect(result.details.approved).toBe(true);
		expect(result.details.exitCode).toBe(0);
	});

	test("compound `ls && echo hello` executes without confirm", async () => {
		const { result, confirmCalls } = await runCommand("ls && echo hello");
		expect(confirmCalls).toHaveLength(0);
		expect(result.details.exitCode).toBe(0);
		expect(result.content[0].text).toContain("hello");
	});
});

describe("run tool: issue #149 bypass payloads open the approval dialog and never execute when declined", () => {
	const payloads: [string, string][] = [
		["bare & background operator", "ls & touch MARKER"],
		["command substitution", "echo $(touch MARKER)"],
		["backtick substitution", "echo `touch MARKER`"],
		["input redirection", "ls < /dev/null"],
		["heredoc", "ls << EOF"],
		["output redirection", "echo pwned > MARKER"],
	];

	for (const [name, payloadTemplate] of payloads) {
		test(`${name}: "${payloadTemplate}"`, async () => {
			const cwd = makeTempDir();
			const marker = join(cwd, "pwned-marker");
			const payload = payloadTemplate.replaceAll("MARKER", marker);
			// Declined by the (fake) user: the tool must block, never execute.
			const { result, confirmCalls } = await runCommand(payload, { confirmResult: false, cwd });

			// The approval gate fired with the real wire-contract title/payload.
			expect(confirmCalls).toHaveLength(1);
			expect(confirmCalls[0].title).toBe("coconut://run");
			const wire = JSON.parse(confirmCalls[0].message);
			expect(wire.toolCallId).toBe("call_test_1");
			expect(wire.command).toBe(payload);
			expect(wire.what).toBe("test what");
			expect(wire.why).toBe("test why");
			// The command was blocked and NEVER executed: no side effect.
			expect(result.details.approved).toBe(false);
			expect(existsSync(marker)).toBe(false);
		});
	}

	test("an approved command still runs after the dialog (dialog is the boundary)", async () => {
		const cwd = makeTempDir();
		const marker = join(cwd, "approved-marker");
		const payload = `echo $(touch ${marker})`;
		const { result, confirmCalls } = await runCommand(payload, { confirmResult: true, cwd });
		expect(confirmCalls).toHaveLength(1);
		expect(result.details.approved).toBe(true);
		expect(existsSync(marker)).toBe(true);
	});
});

describe("run tool: COCONUT_BASH_WHITELIST interaction", () => {
	test("an extra prefix whitelists its plain invocations", async () => {
		const cwd = makeTempDir();
		writeFileSync(join(cwd, "input.txt"), "contents\n");
		const { result, confirmCalls } = await runCommand("cat input.txt", {
			extraWhitelist: "cat",
			cwd,
		});
		expect(confirmCalls).toHaveLength(0);
		expect(result.details.exitCode).toBe(0);
	});

	test("an extra prefix cannot smuggle command substitution past the gate", async () => {
		const cwd = makeTempDir();
		const marker = join(cwd, "pwned-marker");
		const payload = `cat input.txt $(touch ${marker})`;
		const { result, confirmCalls } = await runCommand(payload, {
			extraWhitelist: "cat",
			confirmResult: false,
			cwd,
		});
		expect(confirmCalls).toHaveLength(1);
		expect(confirmCalls[0].title).toBe("coconut://run");
		expect(result.details.approved).toBe(false);
		expect(existsSync(marker)).toBe(false);
	});

	test("an extra prefix cannot smuggle a bare & past the gate", async () => {
		const cwd = makeTempDir();
		const marker = join(cwd, "pwned-marker");
		const payload = `cat input.txt & touch ${marker}`;
		const { result, confirmCalls } = await runCommand(payload, {
			extraWhitelist: "cat",
			confirmResult: false,
			cwd,
		});
		expect(confirmCalls).toHaveLength(1);
		expect(result.details.approved).toBe(false);
		expect(existsSync(marker)).toBe(false);
	});
});