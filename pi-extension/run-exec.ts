/**
 * run-exec.ts — the command-execution policy behind the `run` tool.
 *
 * Owns everything that happens AFTER the approval gate: running the command
 * itself, with
 *
 *   - a 60s default timeout (timeoutSeconds overrides it, floored at 1s) so a
 *     genuinely hung command cannot block the session, and
 *   - a background escape hatch (background: true): the command launches fully
 *     detached, unref'd, with its stdio directed at a log file under
 *     .coconut/logs/ (never the session pipe), so the tool returns immediately
 *     and a long-running server cannot hang the session either.
 *
 * The approval gate itself (bash-gating.ts + the coconut://run dialog wired in
 * coconut.ts) and the agent env prefix (agent-env.ts) are applied by the
 * caller; this module only executes the script it is handed and shapes the
 * tool result.
 *
 * Dependency-free: node: built-ins only, so `bun test` can import it directly
 * without a boot harness — the same pattern bash-gating.ts, hashline.ts, and
 * workspace-path.ts follow.
 */

import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { exec, spawn } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

/** Foreground default: kill the command after this many seconds unless
 *  timeoutSeconds overrides it. */
export const DEFAULT_RUN_TIMEOUT_SECONDS = 60;

export interface RunExecOptions {
	/** The user-facing command, shown in the tool result and details. */
	command: string;
	/** The script to execute: the command with the approved agent env file
	 *  prefix applied (see agent-env.ts). */
	script: string;
	/** Workspace root the command runs in. */
	cwd: string;
	/** Kill the foreground command after this many seconds (default 60).
	 *  Ignored with background: true. */
	timeoutSeconds?: number;
	/** Launch fully detached and return immediately, with output appended to a
	 *  log under .coconut/logs/. */
	background?: boolean;
}

export interface RunExecResult {
	content: Array<{ type: "text"; text: string }>;
	details: { command: string; approved: true; [key: string]: unknown };
}

/**
 * Execute the script and return the tool result.
 *
 * Foreground: the command runs via Node's child_process, killed after
 * timeoutSeconds (default 60s) so a genuinely hung command cannot block the
 * session. Long-running servers use background: true instead.
 *
 * Background: spawn with stdio directed at a log file (never the session
 * pipe), fully detached and unref'd, so the tool returns immediately. The
 * approval gate still applies upstream — a background launch is still an
 * executable side effect.
 */
export async function executeRun(options: RunExecOptions): Promise<RunExecResult> {
	const { command, script, cwd, timeoutSeconds, background } = options;

	// Detached launch: spawn with stdio directed at a log file (never the
	// session pipe), fully detached and unref'd, so the tool returns
	// immediately. Long-running servers (dev servers, watchers, builds) belong
	// here, never in the foreground.
	if (background) {
		const logDir = join(cwd, ".coconut", "logs");
		mkdirSync(logDir, { recursive: true });
		const log = join(logDir, `${Date.now()}-${process.pid}.log`);
		const out = openSync(log, "a");
		const child = spawn(script, {
			cwd,
			shell: true,
			detached: true,
			stdio: ["ignore", out, out],
			env: { ...process.env },
		});
		closeSync(out);
		child.unref();
		return {
			content: [
				{
					type: "text",
					text: `Background launch: ${command}\n\nLaunched (pid ${child.pid}); output is appended to ${log}\n\nFollow it with read; the command is still running — do NOT wait on it and do NOT re-run it.`,
				},
			],
			details: { command, approved: true, background: true, log },
		};
	}

	// Execute the command via Node's child_process, killed after
	// timeoutSeconds (default 60s) so a genuinely hung command cannot
	// block the session. execAsync resolves with { stdout, stderr } on success
	// and rejects on non-zero exit or timeout (err.killed / err.signal mark the
	// latter).
	let stdout = "";
	let stderr = "";
	let exitCode = 0;
	let timedOut = false;
	const timeoutSecondsUsed = Math.max(1, timeoutSeconds ?? DEFAULT_RUN_TIMEOUT_SECONDS);
	try {
		const result = await execAsync(script, {
			cwd,
			timeout: timeoutSecondsUsed * 1000,
		});
		stdout = result.stdout;
		stderr = result.stderr;
	} catch (err: any) {
		stdout = err.stdout ?? "";
		stderr = err.stderr ?? "";
		timedOut = err.killed === true || err.signal === "SIGTERM";
		exitCode = typeof err.code === "number" ? err.code : 1;
	}

	return {
		content: [
			{
				type: "text",
				text: timedOut
					? `Command: ${command}\n\nTimed out after ${timeoutSecondsUsed}s — killed.\n\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}\n\nExit code: ${exitCode}`
					: `Command: ${command}\n\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}\n\nExit code: ${exitCode}`,
			},
		],
		details: { command, exitCode, approved: true, timedOut },
	};
}