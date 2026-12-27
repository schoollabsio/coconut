/**
 * agent-env.ts — the app-managed agent env file policy (issue #213).
 *
 * Agents persist environment setup (PATH additions, exported variables) in a
 * per-agent env file that lives in the app config directory
 * (`COCONUT_AGENT_ENV`, keyed by workspace + agent slug) — never inside the
 * workspace, where a hostile repository could commit one and every whitelisted
 * command would execute it.
 *
 * This module owns the full env-file policy:
 *
 *   - Path resolution: `resolveAgentEnvPath` / `requireAgentEnvPath`, fail
 *     closed (R1/R4): empty/unset, relative, workspace-resolvable, or
 *     unresolvable paths are never used, never written.
 *   - The session-approved state (R3): the content the user last approved for
 *     this session, and the path it was approved for. The file is adopted on
 *     first use (it was written through the approval-gated set_agent_env
 *     channel); content that changes out-of-band after approval is never
 *     applied — a run command then simply runs WITHOUT the env.
 *   - The approval-gated writer: the mode-0600 file writer with the 64 KiB
 *     (`MAX_AGENT_ENV_CHARS`) cap. Callers must obtain user approval
 *     (coconut://set_agent_env) before calling `writeApprovedContent`; only
 *     approved content is ever written and applied to run commands (R2/R3).
 *
 * The session-approved state is FACTORY-OWNED, not module-level:
 * `createAgentEnv()` returns an object that owns one session state per
 * instance, and the extension creates exactly one instance at registration
 * time. Each unit test runs on a fresh instance, so there is no order-
 * dependence between tests, and the wired behavior is identical to keeping the
 * state in the registration layer.
 *
 * Dependency-free: node: built-ins and the local workspace-path.ts only (no
 * typebox, no pi host imports), so `bun test` can import it directly without
 * a boot harness.
 */

import { chmodSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { canonicalizeTarget, isInsideWorkspace } from "./workspace-path.ts";

/** 64 KiB: pathological env files are refused rather than accepted. */
export const MAX_AGENT_ENV_CHARS = 64 * 1024;

/** The env file the user approved for this session (issue #213 R3), and the
 *  path it was approved for. */
interface SessionEnvState {
	path: string;
	content: string;
}

export interface AgentEnv {
	/**
	 * Resolve the agent env file for a run, or null when it must not be applied.
	 * Fail closed (R1/R4): empty/unset path, a relative path, anything that
	 * resolves inside the untrusted workspace, or any resolution error means
	 * "no env for this command" — never an error surfaced to the agent.
	 */
	resolveAgentEnvPath(cwd: string): string | null;
	/**
	 * Build the script for one run command: the command itself, prefixed with
	 * the approved agent env file (if any).
	 */
	applyAgentEnv(cwd: string, command: string): string;
	/**
	 * Resolve the configured env path for the set_agent_env tool, throwing
	 * tool-facing errors when the path is unset, relative, workspace-resolvable,
	 * or unresolvable (fail closed, R1/R2).
	 */
	requireAgentEnvPath(cwd: string): string;
	/**
	 * The current on-disk content of the env file: "" when the file is missing,
	 * other read errors rethrown.
	 */
	readCurrentContent(envPath: string): Promise<string>;
	/**
	 * True when the given path+content IS the session-approved state: the exact
	 * content the user approved for this session.
	 */
	isSessionApproved(envPath: string, content: string): boolean;
	/**
	 * Write the approved env content (owner-only mode 0600) and record it as the
	 * session-approved env (R3: applied for the remainder of the session).
	 * Callers must obtain user approval (the coconut://set_agent_env dialog)
	 * before calling this — the writer itself never shows a dialog.
	 */
	writeApprovedContent(envPath: string, content: string): Promise<void>;
}

/**
 * Create one agent env file policy instance, owning one session-approved state
 * (the factory-owned state per the issue #248 decision 3).
 */
export function createAgentEnv(): AgentEnv {
	// Session state for the agent env (R3): the content the user last approved
	// for this session, and the path it was approved for. null until the first
	// use adopts the persisted file (which was itself approval-gated when it
	// was written).
	let session: SessionEnvState | null = null;

	function resolveAgentEnvPath(cwd: string): string | null {
		const envFile = process.env.COCONUT_AGENT_ENV ?? "";
		if (envFile === "" || !isAbsolute(envFile)) return null;
		try {
			const canonicalEnv = canonicalizeTarget(cwd, envFile);
			const canonicalWs = canonicalizeTarget(cwd, ".");
			if (isInsideWorkspace(canonicalEnv, canonicalWs)) return null;
			return canonicalEnv;
		} catch {
			return null;
		}
	}

	function requireAgentEnvPath(cwd: string): string {
		const envFile = process.env.COCONUT_AGENT_ENV ?? "";
		if (envFile === "") {
			throw new Error("set_agent_env: no agent env file is configured (COCONUT_AGENT_ENV is unset) — env persistence is unavailable; use absolute paths in commands instead.");
		}
		if (!isAbsolute(envFile)) {
			throw new Error("set_agent_env: refusing — COCONUT_AGENT_ENV must be an absolute path outside the workspace.");
		}
		let canonicalEnv: string;
		try {
			canonicalEnv = canonicalizeTarget(cwd, envFile);
			const canonicalWs = canonicalizeTarget(cwd, ".");
			if (isInsideWorkspace(canonicalEnv, canonicalWs)) {
				throw new Error("set_agent_env: refusing — the agent env path resolves inside the untrusted workspace.");
			}
		} catch (err) {
			if (err instanceof Error && err.message.startsWith("set_agent_env:")) throw err;
			throw new Error("set_agent_env: refusing — the agent env path cannot be resolved safely.");
		}
		return canonicalEnv;
	}

	function applyAgentEnv(cwd: string, command: string): string {
		const envPath = resolveAgentEnvPath(cwd);
		if (envPath === null) {
			session = null; // the configured path is unusable: drop any stale session state
			return command;
		}
		// Synchronous on purpose: applyAgentEnv runs on every run command, before
		// the process launches, and the file is small (capped at 64 KiB).
		let current: string;
		try {
			current = readFileSync(envPath, "utf8");
		} catch {
			return command; // missing/unreadable: run without env, never error (R4)
		}
		if (session === null || session.path !== envPath) {
			// First use this session (or the configured path changed): adopt the
			// persisted file — it was written through the approval-gated
			// set_agent_env channel, so its content was seen by the user when
			// approved.
			session = { path: envPath, content: current };
		}
		if (current !== session.content) {
			// The file changed out-of-band after approval: fail closed and run
			// WITHOUT the env rather than executing unseen content (R3).
			return command;
		}
		// POSIX single-quote escaping: inside single quotes the shell treats
		// every character literally except ' itself, which we close, escape and
		// reopen ('\''). Without this, `$`, backticks or a bare " in the path
		// would be interpreted inside the double quotes (`. "${envPath}"`) and a
		// path containing $(...) would execute.
		const quotedEnvPath = `'${envPath.replace(/'/g, `'\\''`)}'`;
		return `. ${quotedEnvPath} 2>/dev/null; ${command}`;
	}

	function isSessionApproved(envPath: string, content: string): boolean {
		return session !== null && session.path === envPath && session.content === content;
	}

	async function readCurrentContent(envPath: string): Promise<string> {
		try {
			return await readFile(envPath, "utf8");
		} catch (err) {
			if ((err as { code?: string } | undefined)?.code === "ENOENT") return "";
			throw err;
		}
	}

	async function writeApprovedContent(envPath: string, content: string): Promise<void> {
		await mkdir(dirname(envPath), { recursive: true, mode: 0o700 });
		await writeFile(envPath, content, "utf8");
		try {
			chmodSync(envPath, 0o600);
		} catch {
			// Best effort: the location (app config dir) and the approval gate
			// are the security boundary; the mode is defense in depth.
		}
		session = { path: envPath, content };
	}

	return {
		resolveAgentEnvPath,
		applyAgentEnv,
		requireAgentEnvPath,
		readCurrentContent,
		isSessionApproved,
		writeApprovedContent,
	};
}