/**
 * run-exec.unit.test.ts — `bun test pi-extension/run-exec.unit.test.ts`
 *
 * Direct unit coverage of the command-execution policy extracted from
 * coconut.ts (issue #248): the 60s default timeout, the timeoutSeconds
 * override (floored at 1s), the background detach (spawned fully detached,
 * output appended to a log under .coconut/logs/, tool returns immediately),
 * and the exact tool-result shapes the Go backend renders.
 *
 * The module under test is imported directly — no mock.module, no boot
 * harness. Only benign commands (echo/printf/sleep) are executed, inside a
 * temp dir; the agent-env prefixing and the approval gate are NOT exercised
 * here (they are separate modules, tested separately).
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_RUN_TIMEOUT_SECONDS, executeRun } from "./run-exec.ts";

const tempRoots: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "coconut-re-"));
	tempRoots.push(dir);
	return dir;
}

afterEach(() => {
	while (tempRoots.length > 0) {
		rmSync(tempRoots.pop()!, { recursive: true, force: true });
	}
});

describe("executeRun — foreground", () => {
	test("runs the script and returns stdout with a zero exit code", async () => {
		const cwd = tempDir();
		const result = await executeRun({ command: "echo hello", script: "echo hello", cwd });
		expect(result.details.command).toBe("echo hello");
		expect(result.details.approved).toBe(true);
		expect(result.details.exitCode).toBe(0);
		expect(result.details.timedOut).toBe(false);
		expect(result.content[0].text).toContain("hello");
		expect(result.content[0].text).toContain("Exit code: 0");
	});

	test("stderr is rendered under an [stderr] heading", async () => {
		const cwd = tempDir();
		const result = await executeRun({ command: "echo oops >&2", script: "echo oops >&2", cwd });
		expect(result.content[0].text).toContain("[stderr]");
		expect(result.content[0].text).toContain("oops");
	});

	test("a non-zero exit code is reported, not thrown past the tool result", async () => {
		const cwd = tempDir();
		const result = await executeRun({ command: "exit 3", script: "exit 3", cwd });
		expect(result.details.exitCode).toBe(3);
		expect(result.details.timedOut).toBe(false);
		expect(result.content[0].text).toContain("Exit code: 3");
	});

	test("timeoutSeconds overrides the default and kills the command", async () => {
		const cwd = tempDir();
		const result = await executeRun({ command: "sleep 30", script: "sleep 30", cwd, timeoutSeconds: 1 });
		expect(result.details.timedOut).toBe(true);
		expect(result.content[0].text).toContain("Timed out after 1s — killed.");
	}, 10_000);

	test("the default timeout is 60 seconds", () => {
		expect(DEFAULT_RUN_TIMEOUT_SECONDS).toBe(60);
	});

	test("a fractional or zero timeoutSeconds is floored at 1s", async () => {
		const cwd = tempDir();
		// Math.max(1, timeoutSeconds ?? DEFAULT) — a 0 or negative override must
		// not disable the kill; the command is killed after 1s at most.
		const started = Date.now();
		const result = await executeRun({ command: "sleep 30", script: "sleep 30", cwd, timeoutSeconds: 0 });
		expect(result.details.timedOut).toBe(true);
		expect(result.content[0].text).toContain("Timed out after 1s — killed.");
		expect(Date.now() - started).toBeLessThan(10_000);
	}, 10_000);
});

describe("executeRun — background detach", () => {
	test("launches detached, returns immediately, and writes output to .coconut/logs/", async () => {
		const cwd = tempDir();
		const result = await executeRun({
			command: "printf launched",
			script: "printf launched",
			cwd,
			background: true,
		});
		expect(result.details.command).toBe("printf launched");
		expect(result.details.approved).toBe(true);
		expect(result.details.background).toBe(true);
		expect(result.content[0].text).toContain("Background launch: printf launched");
		expect(result.content[0].text).toContain("Launched (pid");
		expect(result.content[0].text).toContain("Follow it with read");

		// The log file lives under .coconut/logs/ in the workspace and the
		// detached child's output lands there.
		const log = result.details.log as string;
		expect(log.startsWith(join(cwd, ".coconut", "logs"))).toBe(true);
		expect(existsSync(log)).toBe(true);

		// The tool returned immediately (the child is still running or done —
		// either way the result never waited on it); poll briefly for output.
		let output = "";
		for (let i = 0; i < 100 && output === ""; i++) {
			await new Promise((r) => setTimeout(r, 10));
			output = readFileSync(log, "utf8");
		}
		expect(output).toContain("launched");
	});

	test("background ignores timeoutSeconds", async () => {
		const cwd = tempDir();
		// A background launch never waits for the timeout: even a "slow"
		// command returns immediately with a log path.
		const result = await executeRun({ command: "sleep 30", script: "sleep 30", cwd, background: true, timeoutSeconds: 1 });
		expect(result.details.background).toBe(true);
		expect(result.details.timedOut).toBeUndefined();
	});
});