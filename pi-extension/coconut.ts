/**
 * Coconut pi extension
 *
 * Agent-side enforcement + tooling layer for the Coconut desktop app.
 * Coconut runs the real `pi` coding agent as an RPC sidecar:
 *
 *   pi --mode rpc --no-extensions -e coconut.ts \
 *      --tools read,run,grep,find,ls,propose_edit,show_content,set_agent_env
 *
 * The Go backend renders its own UI and talks to pi over JSONL RPC, so ALL
 * user interaction here goes through the RPC-bridged extension-UI protocol
 * (ctx.ui.confirm → `extension_ui_request` / `extension_ui_response`).
 *
 * Approval wire contract (parsed by the Go backend — do not change lightly):
 *   - title:   "coconut://propose_edit" | "coconut://run"
 *   - message: stringified JSON including the pi toolCallId and a step-by-step
 *              `steps` breakdown of what the gated tool is doing (gated tools only)
 *   - reply:   extension_ui_response with { confirmed: true } approves;
 *              { confirmed: false } or { cancelled: true } dismisses/blocks.
 *
 * Pieces:
 *   1. propose_edit tool — the ONLY way the agent can create/modify files
 *      (built-in edit/write are not in --tools). Gated on user approval.
 *   2. show_content tool — ungated display channel into the app's content
 *      panel. Mode A (path+content): render a composed document. Mode B
 *      (file): render an existing file read directly from disk. The tool
 *      itself writes nothing; the backend persists shown documents into
 *      the agent's content library (.coconut/agents/<slug>/content/) so
 *      every session of the agent can re-open them.
 *   3. run tool — replaces the built-in bash tool with a registered tool that
 *      requires what/why; whitelisted commands run without approval, others
 *      open the coconut://run approval dialog. Commands are killed after 60s
 *      (timeoutSeconds overrides) so a hung command cannot block the session,
 *      and long-running servers must launch with background: true — fully
 *      detached, output to a log under .coconut/logs/.
 *   4. set_agent_env tool — the ONLY channel for persisting agent env setup
 *      (PATH additions etc.). The env file is app-managed inside the app
 *      config dir ($COCONUT_AGENT_ENV, keyed by workspace + agent slug) —
 *      never inside the workspace (issue #213). Every content change is
 *      shown to the user via the coconut://set_agent_env approval dialog and
 *      written only after approval; run commands only ever apply env content
 *      that matches what the user approved.
 *   5. tool_call hook hard-blocking built-in edit/write/apply_patch if a pi
 *      build ever activates them despite --tools.
 *   6. before_agent_start — appends the agent's custom system prompt
 *      (COCONUT_SYSTEM_PROMPT_FILE, re-read every prompt) plus the
 *      "Coconut environment" guidance.
 *   7. project_trust — always "no": the app isolates the agent from
 *      project-local pi settings/extensions.
 *
 * This file is the registration/wiring layer: schemas, the pi.registerTool
 * calls, and the pi.on hooks live here; the per-concern policies live in
 * flat sibling modules that coconut.ts wires together (each importable and
 * unit-testable on its own — see <module>.unit.test.ts): proposal-edit.ts
 * (edit application), run-exec.ts (command execution: 60s default timeout,
 * background detach, .coconut/logs/ log files), agent-env.ts (the agent env
 * file: path resolution, the session-approved state, the approval-gated
 * writer), plus the pre-existing hashline.ts, workspace-path.ts, and
 * bash-gating.ts. This file remains the only one importing
 * @earendil-works/pi-coding-agent and typebox.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
	type ExtensionAPI,
	withFileMutationQueue,
	createReadTool,
	createGrepTool,
	createFindTool,
	createLsTool,
} from "@earendil-works/pi-coding-agent";
// Canonicalize BEFORE any read, edit-validation, or write (issue #151): see
// workspace-path.ts for the full contract.
import { canonicalizeTarget } from "./workspace-path.ts";
// Hashline addressing — the hash column read shows and the resolver
// propose_edit uses. Shared with the Go backend through
// testdata/hashline_golden.json; see hashline.ts for the contract.
import { cleanPath, applyProposalEdits, annotateReadResult } from "./proposal-edit.ts";
// The `run` tool's command-execution policy (60s default timeout, background
// detach, .coconut/logs/ log files): see run-exec.ts. DEFAULT_RUN_TIMEOUT_SECONDS
// is referenced by the parameter schemas below, which must stay byte-identical
// to the behavior described there.
import { executeRun, DEFAULT_RUN_TIMEOUT_SECONDS } from "./run-exec.ts";
// The agent env-file policy (issue #213): path resolution, the session-approved
// state, and the approval-gated writer. createAgentEnv() owns one session state
// per instance; the extension creates exactly one instance at registration time
// and wires it into the `run` and `set_agent_env` tools. See agent-env.ts.
import { createAgentEnv, MAX_AGENT_ENV_CHARS } from "./agent-env.ts";
// The `run` tool's approval whitelist. Fail-closed: whitelisted commands skip
// the approval dialog, so anything that could smuggle in a second command
// (bare `&`, `$(`, backticks, `<`, `>`, newlines) is never whitelisted, and
// every whitelisted segment must match an exact-argv allowlist. See
// bash-gating.ts for the full rationale.
import { isWhitelistedCommand } from "./bash-gating.ts";
import { Type, type Static, type TArray, type TString } from "typebox";

// ---------------------------------------------------------------------------
// Shared tool-argument scaffolding
//
// Every registered tool requires the same argument trio (what/why/groupLabel —
// see COCONUT_GUIDANCE below) and every registration repeats the same
// prepareArguments skeleton; the four built-in-tool overrides additionally
// repeat the same strip-and-delegate wrapper. These helpers own that shared
// scaffolding, so a wording change or a fix to the defaulting logic happens
// in exactly one place and each registration contributes only its per-tool
// wording and defaults.
// ---------------------------------------------------------------------------

const GROUP_LABEL_DESCRIPTION = "Short label to group this call with related calls; defaults to _default if omitted.";

// The shared tool-argument fields, declared once and used two ways below: the
// runtime strip in withoutSharedArgs() removes exactly these keys, and that
// function's return type removes exactly these keys at the type level. Keeping
// both derived from this one list means the runtime and the type cannot drift.
const SHARED_ARG_KEYS = ["what", "why", "groupLabel"] as const;
type SharedArgKey = (typeof SHARED_ARG_KEYS)[number];

// The four built-in-tool overrides (read/grep/find/ls) share one what/why
// wording, defined here once; the four dedicated tools word theirs per tool
// (passed inline at their schemas below).
const BUILTIN_TOOL_WHAT = "Short summary of what this tool call does (shown to the user).";
const BUILTIN_TOOL_WHY = "Rationale for why this tool call is needed (shown to the user).";

// The wording a tool passes for its `steps` array (when it has one): the
// per-step sentence and the array-level sentence, each shown to the user on
// the approval card.
interface StepsWords {
	item: string;
	array: string;
}

// The two fragment types sharedArgFields() can return. A single inferred
// signature cannot express both: TypeScript reads the conditional spread as
// one object type with an OPTIONAL `steps` key, and TypeBox treats an
// optional-keyed property as a regular (required) one — so every composed
// schema would report a phantom `steps: unknown` whether or not the runtime
// fragment carries the key. Two overloads with distinct, explicitly declared
// return types make the type-level key set exactly the runtime key set, per
// call: a tool that declares steps wording sees the concrete array schema on
// a required `steps` key, and a tool without steps sees no `steps` key at
// all.
type SharedArgsWithSteps = {
	what: TString;
	why: TString;
	steps: TArray<TString>;
	groupLabel: TString;
};

type SharedArgsWithoutSteps = {
	what: TString;
	why: TString;
	groupLabel: TString;
};

/**
 * Compose the shared tool-argument fields — what/why, the optional steps
 * array, and groupLabel — as an ordered properties fragment for Type.Object.
 * The field structure (steps: an array of ≥1 string) and the shared
 * description live here exactly once; each tool passes its own wording.
 */
export function sharedArgFields(words: {
	what: string;
	why: string;
	steps: StepsWords;
}): SharedArgsWithSteps;
export function sharedArgFields(words: {
	what: string;
	why: string;
	steps?: undefined;
}): SharedArgsWithoutSteps;
export function sharedArgFields(words: {
	what: string;
	why: string;
	steps?: StepsWords;
}) {
	return {
		what: Type.String({ description: words.what }),
		why: Type.String({ description: words.why }),
		...(words.steps
			? {
					steps: Type.Array(Type.String({ description: words.steps.item }), {
						minItems: 1,
						description: words.steps.array,
					}),
			}
			: {}),
		groupLabel: Type.String({ description: GROUP_LABEL_DESCRIPTION }),
	};
}

/**
 * Returns a prepareArguments function that owns the shared skeleton: the
 * non-object guard and the groupLabel "_default" fallback. Each registration
 * contributes only its per-tool defaults via `toolDefaults`; the input object
 * is mutated in place and returned, exactly as the inline skeletons did.
 */
export function defaultingPrepareArguments(toolDefaults?: (input: Record<string, unknown>) => void) {
	return (args: unknown) => {
		if (!args || typeof args !== "object") return args;
		const input = args as Record<string, unknown>;
		toolDefaults?.(input);
		if (!input.groupLabel) input.groupLabel = "_default";
		return input;
	};
}

/**
 * Strip the shared tool-argument fields from the params before delegating to
 * a built-in tool (read/grep/find/ls), whose factory only ever sees its own
 * arguments. `extras` parameterizes tool-specific private fields to strip too
 * (read's `hashes`), so the strip list lives in exactly one place.
 *
 * The generic signature carries each tool's parameter type through the strip
 * rather than erasing it: the result is `T` minus the shared keys plus the
 * keys named in `extras`, which is exactly the set the runtime removes. So a
 * caller reading `rest.path` still sees `string` (and `rest.offset` still sees
 * `number | undefined`) instead of `unknown`, a stripped key such as read's
 * `hashes` is genuinely absent from the type, and handing the stripped params
 * to a built-in tool's `execute` stays type-checked — no `as string` /
 * `as number` casts to recover the types.
 */
export function withoutSharedArgs<
	T extends Record<string, unknown>,
	const E extends readonly string[] = readonly [],
>(params: T, extras?: E): Omit<T, SharedArgKey | E[number]> {
	const rest: Record<string, unknown> = { ...params };
	for (const key of [...SHARED_ARG_KEYS, ...(extras ?? [])]) {
		delete rest[key];
	}
	return rest as Omit<T, SharedArgKey | E[number]>;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const ProposeEditParamsSchema = Type.Object({
	path: Type.String({
		description: "Path of the file to modify, relative to the working directory or absolute.",
	}),
	...sharedArgFields({
		what: "Short summary of what the change does (shown to the user).",
		why: "Rationale for the change (shown to the user).",
		steps: {
			item: "One short plain-language step describing what this proposal does (shown to the user in the approval card).",
			array: "Step-by-step breakdown of what this change is doing — one short string per step, e.g. \"Read App.tsx\", \"Update the handler\", \"Verify the build\". Shown to the user in the approval card.",
		},
	}),
	edits: Type.Array(
		Type.Object({
			hash: Type.Optional(Type.String({ description: "Hash of the line to address, copied from read's hash column. Longer is fine (up to 12 chars) to disambiguate; the match is a prefix." })),
			endHash: Type.Optional(Type.String({ description: "Hash of the last line of an inclusive replacement range. Defaults to hash, i.e. a single line." })),
			insert: Type.Optional(Type.String({ description: "Insert beside the anchored line instead of replacing it: \"before\" or \"after\". Requires newText and cannot combine with endHash." })),
			oldText: Type.Optional(Type.String({ description: "Legacy exact-match anchor; use only when hash is omitted. Must match the current content exactly." })),
			newText: Type.String({ description: "Replacement text for the anchored lines; \"\" deletes them." }),
		}),
		{
			minItems: 1,
			description:
				"Edits to apply, in order. Prefer hashline edits: copy a line's hash from read's hash column into `hash` and give `newText` (`\"\"` deletes the line); `endHash` replaces an inclusive range, `insert` adds lines beside the anchor. A hash is a digest of the line's own content, so earlier edits in the same batch cannot shift it onto the wrong line. A stale or ambiguous hash is refused with an error — re-read the file (or lengthen the hash) instead of guessing. Legacy mode (omit `hash`, provide `oldText`) replaces the first exact occurrence; to create or fully overwrite a file, pass a single legacy edit with `oldText: \"\"` and `newText` set to the complete file content.",
		},
	),
});
export type ProposeEditParams = Static<typeof ProposeEditParamsSchema>;

const ShowContentParamsSchema = Type.Object({
	path: Type.Optional(
	Type.String({
		description: 'Document file name, e.g. "report.md". Becomes an entry in the agent\'s content library.',
	}),
	),
	content: Type.Optional(
		Type.String({ description: "Full document content (usually Markdown). Required unless file is set." }),
	),
	file: Type.Optional(
		Type.String({ description: "Path of an existing file to display (read directly from disk — no content needed)." }),
	),
	...sharedArgFields({
		what: "Short summary of what this document conveys (shown to the user).",
		why: "Rationale for why this document is being shown (shown to the user).",
	}),
	format: Type.Optional(
		Type.String({
			description: "Display format: 'markdown' (default) or 'html'. HTML is rendered in a sandboxed iframe without scripts.",
		}),
	),
});
export type ShowContentParams = Static<typeof ShowContentParamsSchema>;

const RunParamsSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute." }),
	timeoutSeconds: Type.Optional(
		Type.Number({
			description: `Kill the command after this many seconds (default ${DEFAULT_RUN_TIMEOUT_SECONDS}). Use for slow-but-legitimate commands; ignored with background: true.`,
		}),
	),
	background: Type.Optional(
		Type.Boolean({
			description: "Launch the command fully detached and return immediately (for long-running servers). Output is appended to a log under .coconut/logs/; follow it with read. Ignores timeoutSeconds.",
		}),
	),
	...sharedArgFields({
		what: "Short summary of what this command does (shown to the user for approval).",
		why: "Rationale for why this command is needed (shown to the user for approval).",
		steps: {
			item: "One short plain-language step describing what this command is doing (shown to the user in the approval card).",
			array: "Step-by-step breakdown of what this command is doing — one short string per step, e.g. \"Check the deps\", \"Run the tests\". Shown to the user in the approval card.",
		},
	}),
});
export type RunParams = Static<typeof RunParamsSchema>;

const SetAgentEnvParamsSchema = Type.Object({
	content: Type.String({
		description: "The COMPLETE new content of the agent env file (shell lines such as `export PATH=\"/usr/local/go/bin:$PATH\"`). It replaces the file wholesale — the user reviews the full content in the approval dialog before anything is applied.",
	}),
	...sharedArgFields({
		what: "Short summary of what this env change does (shown to the user for approval).",
		why: "Rationale for why this env change is needed (shown to the user for approval).",
		steps: {
			item: "One short plain-language step describing what this change is doing (shown to the user in the approval card).",
			array: "Step-by-step breakdown of what this change is doing — one short string per step, e.g. \"Add Go toolchain to PATH\". Shown to the user in the approval card.",
		},
	}),
});
export type SetAgentEnvParams = Static<typeof SetAgentEnvParamsSchema>;

// ---------------------------------------------------------------------------
// Built-in tool override schemas (read, grep, find, ls)
// Each extends the built-in tool's schema with required `what`/`why` fields.
// ---------------------------------------------------------------------------

const ReadSchemaWithWhatWhy = Type.Object({
	path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
		hashes: Type.Optional(Type.Boolean({ description: "Prefix each content line with the hash propose_edit addresses it by (default true). Pass false for raw file content." })),
	...sharedArgFields({ what: BUILTIN_TOOL_WHAT, why: BUILTIN_TOOL_WHY }),
});

const GrepSchemaWithWhatWhy = Type.Object({
	pattern: Type.String({ description: "The regex pattern to search for" }),
	path: Type.Optional(Type.String({ description: "Directory or file to search in (defaults to cwd)" })),
	glob: Type.Optional(Type.String({ description: "Glob pattern to filter files (e.g. '*.ts')" })),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search" })),
	literal: Type.Optional(Type.Boolean({ description: "Treat pattern as a literal string" })),
	context: Type.Optional(Type.Number({ description: "Number of context lines to show" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of results" })),
	...sharedArgFields({ what: BUILTIN_TOOL_WHAT, why: BUILTIN_TOOL_WHY }),
});

const FindSchemaWithWhatWhy = Type.Object({
	pattern: Type.String({ description: "Glob pattern to find files (e.g. '**/*.ts')" }),
	path: Type.Optional(Type.String({ description: "Directory to search in (defaults to cwd)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of results" })),
	...sharedArgFields({ what: BUILTIN_TOOL_WHAT, why: BUILTIN_TOOL_WHY }),
});

const LsSchemaWithWhatWhy = Type.Object({
	path: Type.Optional(Type.String({ description: "Directory to list (defaults to cwd)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of entries" })),
	...sharedArgFields({ what: BUILTIN_TOOL_WHAT, why: BUILTIN_TOOL_WHY }),
});

// ---------------------------------------------------------------------------
// System-prompt guidance
// ---------------------------------------------------------------------------

// Per-agent custom instructions: the backend points
// COCONUT_SYSTEM_PROMPT_FILE at <agent-dir>/system-prompt.md. The hook below
// fires per user prompt and re-reads the file each time, so edits apply to
// the next message with no sidecar restart. Pathological sizes are ignored
// rather than bloating the context window.
const MAX_CUSTOM_PROMPT_CHARS = 64 * 1024;

const COCONUT_GUIDANCE = `## Coconut environment

You are running inside the Coconut desktop app. Its environment differs from a stock pi setup:

- The built-in \`edit\` and \`write\` tools do NOT exist here. The ONLY way to create or modify files is the \`propose_edit\` tool.
- \`propose_edit\` blocks on explicit user approval before anything is written, so:
  - Gather context first with \`read\`, \`grep\`, \`find\`, \`ls\` (and read-only \`run\` commands) before proposing a change.
  - Propose complete, well-formed edits addressed by line hash: \`read\` prints a short hash in front of every line, and an edit is \`{ hash, newText }\` (\`newText: ""\` deletes the line, \`endHash\` spans a range, \`insert\` adds lines beside the anchor). Hashes identify lines by content, so a batch of edits cannot drift onto the wrong line the way line numbers do. An unknown or ambiguous hash is an error, never a guess: re-read the file and retry with the current hash, or lengthen it to disambiguate. Legacy exact-match edits (omit \`hash\`, provide \`oldText\`) still work and must match the current content exactly; a whole-file create stays a single legacy edit with \`oldText: ""\`. Give every proposal a clear \`what\` and \`why\` — the user reads them when deciding.
  - Never assume a proposal was approved; check the tool result.
  - If the user dismisses a proposal, do NOT retry the same edit. Stop and wait — the user will follow up in chat with what to change.
- Use \`show_content\` to display markdown documents (reports, plans, notes, summaries) in the user's content panel. It is NOT a file-writing tool: it creates no project files and modifies nothing — use \`propose_edit\` for anything that belongs in the project.
- When the user asks to be SHOWN something ("show me…", "let me see…", "display…") — or your reply would be a long document, table, list, or code block — render it with \`show_content\` instead of stating it inline. To show an existing file, pass \`file\` (you do not need to reproduce its contents); to render a document you compose, pass \`path\` + \`content\`. Keep the chat reply itself short (a sentence pointing at the panel); the panel is the reading surface, chat is the conversation.
- \`run\` is the shell-command tool (replacing \`bash\`). It requires \`what\` and \`why\` arguments so the user can approve commands with context. Curated read-only commands (ls, grep, cat, git status/diff/log/show, find with read-only predicates, etc.) run without approval — but only with options from each command's curated safe set; anything else (including write/exec-capable options like \`find -exec\` or \`git diff --output\`) opens an approval dialog. A command is killed after 60 seconds by default — for a slow-but-legitimate command pass \`timeoutSeconds\` (e.g. 180), and never run a long-running server in the foreground: pass \`background: true\` and the command launches detached, returning immediately with a log path under \`.coconut/logs/\` you can follow with \`read\`.
- Every tool call requires three fields: \`what\`, \`why\`, and \`groupLabel\`. \`what\` is a concise summary of the action and \`why\` is the rationale — the user reads both in the chat timeline. \`groupLabel\` is a **human-readable** label (e.g. "Search for todo auto-completion logic", "Implement changes to auto-completion logic") that groups independent tool calls that belong together — reading 3 files before editing them, or a read/edit/verify cycle. All calls with the same \`groupLabel\` string collapse into one expandable group in the chat timeline, making it easier for the user to review. It should concisely communicate the underlying intended outcome of the grouped tool calls.
- Env persistence goes through the \`set_agent_env\` tool, NEVER through files in the workspace. The agent env file is app-managed at \`$COCONUT_AGENT_ENV\` (in the app's config directory, keyed by workspace + agent — never inside the project). To persist PATH additions or other environment setup (e.g. \`export PATH="/usr/local/go/bin:$PATH"\`), call \`set_agent_env\` with the COMPLETE new file content: the user reviews the exact change in an approval dialog, and only approved content is applied to subsequent \`run\` commands for the rest of the session. Any content that differs from what the user approved is never applied, and if \`$COCONUT_AGENT_ENV\` is unset there is no env persistence — use absolute paths in commands instead.
`;

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	// Extra comma-separated bash whitelist argv prefixes from the environment
	// (COCONUT_BASH_WHITELIST). These are merged into the exact-argv allowlist
	// checked by isWhitelistedCommand (bash-gating.ts). The metacharacter gate
	// there applies regardless, so extra prefixes cannot re-open a silent-run
	// hole for commands containing `&`, `$(`, backticks, `<`, `>`, or newlines;
	// and the option-aware curation there (#150) means extras (including `*`)
	// cannot re-whitelist write/exec-capable invocations of default-allowlisted
	// commands (`find -exec`, `git diff --output`, `git branch -D`, ...),
	// including quoted/escaped options, path-qualified spellings
	// (`/usr/bin/git branch -D victim` — curation classifies by basename),
	// git global options before the subcommand (`git -C /tmp diff
	// --output=...`), and config injection (`git -c core.fsmonitor=... ...`,
	// which always gates). Shell expansion that reshapes argv after
	// tokenization (`git diff --unified=$IFS--output=...`, `find .
	// $IFS-delete`) also gates, and segment splitting is quote/escape-aware
	// down to ANSI-C `$'...'` strings, so a hidden real `;` (`echo
	// $'foo\''; touch x`) cannot masquerade as one inert segment. Known exec wrappers (`sh -c ...`,
	// `command`/`env`/`nohup find ...`, interpreters, `timeout`, `ssh`, ...) are
	// a best-effort blocklist that never matches extras or `*`; it is not
	// exhaustive, and `*` remains an explicit operator trust decision (README,
	// Limitations).
	const bashWhitelist = (process.env.COCONUT_BASH_WHITELIST ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);

	// -----------------------------------------------------------------------
	// 1. propose_edit — approval-gated file modification
	// -----------------------------------------------------------------------

	pi.registerTool({
		name: "propose_edit",
		label: "Propose Edit",
		description:
			"Propose a modification to a file. This is the ONLY way to create or modify files in this environment (built-in edit/write are unavailable). Every proposal is shown to the user and applied only if approved. Address edits with the hash that read prints in front of each line: { hash, newText } replaces that line, { hash, endHash, newText } replaces the inclusive range, { hash, insert: \"before\" | \"after\", newText } adds lines beside the anchor, and { hash, newText: \"\" } deletes it. A hash identifies a line by content, so it stays valid even when earlier edits in the same call shift line numbering; a stale or ambiguous hash fails with an error instead of editing the wrong line — re-read and retry. Legacy exact matching (omit hash, provide oldText) replaces the first occurrence and must match the current content exactly. To create or fully overwrite a file, pass a single legacy edit with oldText set to the empty string and newText set to the complete file content. Edits apply sequentially.",
		promptSnippet: "Propose file edits for user approval (the only file-modification channel)",
		promptGuidelines: [
			"Use propose_edit for EVERY file creation or modification; built-in edit/write tools are not available in this environment.",
			"Address each edit with the hash read prints in front of the line (`{ hash, newText }`); prefer that over legacy oldText. A hash identifies the line by content, so it cannot land on the wrong line after another edit shifts numbering. On an unknown-hash or ambiguity error, re-read the file and retry with a current hash (or a longer prefix of it) — never guess.",
		],
		parameters: ProposeEditParamsSchema,
		prepareArguments: defaultingPrepareArguments(),
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const path = cleanPath(params.path);
			// Canonicalize BEFORE any read, edit-validation, or write (issue #151):
			// absolute paths, `..` traversal, and symlinked targets/files resolve to
			// the file that will actually be touched. The canonical path is what the
			// approval card shows and what the write uses, so the user approves the
			// real target; out-of-workspace results are surfaced in full (the
			// frontend never auto-approves them).
			const absPath = canonicalizeTarget(ctx.cwd, path);
			const { what, why, steps, edits } = params;

			// Queue the entire read → confirm → apply → write window on the target
			// path so parallel tool calls cannot interleave mutations of one file.
			// (The per-file lock is held while the user decides; acceptable here
			// because approvals are the serialization point Coconut wants anyway.)
			return withFileMutationQueue(absPath, async () => {
				// An edit addresses lines by hash (hashline) or by exact text (legacy).
				const isLegacy = (edit: ProposeEditParams["edits"][number]) => edit.hash === undefined;
				const wholeFile = edits.length === 1 && isLegacy(edits[0]) && edits[0].oldText === "";

				if (!wholeFile && edits.some((e) => isLegacy(e) && e.oldText === "")) {
					throw new Error(
						`propose_edit: an empty oldText (whole-file create/overwrite) is only allowed as the sole legacy edit; got ${edits.length} edits.`,
					);
				}
				if (edits.some((e) => isLegacy(e) && e.oldText === undefined)) {
					throw new Error("propose_edit: every edit needs a hash from read's hash column, or (legacy) an oldText to match exactly.");
				}

				let current: string | null = null;
				try {
					current = await readFile(absPath, "utf8");
				} catch (err) {
					if ((err as { code?: string } | undefined)?.code !== "ENOENT") throw err;
				}

				if (current === null && !wholeFile) {
					throw new Error(
						`propose_edit: ${path} does not exist. To create it, pass a single edit with oldText "" and newText containing the full file content.`,
					);
				}

				// Resolve every anchor and apply the whole batch to an in-memory copy
				// BEFORE asking the user: a stale or ambiguous hash must fail here, not
				// after the user approved a diff that cannot actually be produced.
				if (current !== null && !wholeFile) {
					try {
						applyProposalEdits(current, edits);
					} catch (err) {
						throw new Error(`propose_edit: ${path} cannot be edited. Re-read the file and propose against its current content.\n${err instanceof Error ? err.message : String(err)}`);
					}
				}

				// Approval gate — wire contract with the Go backend. No timeout:
				// the request stays open until the user decides.
				// `path` on the wire is the canonical target, never the raw argument:
				// the backend renders its diff/title from it and the approval card
				// shows it in full.
				const approved = await ctx.ui.confirm(
					"coconut://propose_edit",
					JSON.stringify({ toolCallId, path: absPath, what, why, steps, edits }),
				);

				if (!approved) {
					return {
						content: [
							{
								type: "text",
								text: "The user dismissed this edit proposal without approving it. Do NOT retry the same edit; the user will follow up in chat with what to change.",
							},
						],
						details: { path: absPath, applied: false },
					};
				}

				const notes: string[] = [];
				let next: string;
				if (wholeFile) {
					next = edits[0].newText;
				} else {
					next = applyProposalEdits(current as string, edits, notes);
				}

				await mkdir(dirname(absPath), { recursive: true });
				await writeFile(absPath, next, "utf8");

				let text = `Applied ${edits.length} edit(s) to ${absPath}`;
				if (notes.length > 0) text += `\nNote: ${notes.join("; ")}.`;
				return {
					content: [{ type: "text", text }],
					details: { path: absPath, applied: true, ...(notes.length > 0 ? { notes } : {}) },
				};
			});
		},
	});

	// -----------------------------------------------------------------------
	// 2. show_content — display channel into the app's content panel.
	//    Ungated: it only displays a document and writes nothing itself;
	//    the backend persists shown documents into the agent's content
	//    library (.coconut/agents/<slug>/content/).
	// -----------------------------------------------------------------------

	pi.registerTool({
		name: "show_content",
		label: "Show Content",
		description:
			"Display a document (Markdown or HTML) to the user in the app's content panel. This is NOT a file-writing tool: it creates no project files and modifies nothing the user works on — it only displays the document. HTML is rendered in a sandboxed iframe without scripts. If the user asked you to create, write, or save a file, use propose_edit instead.",
		promptSnippet: "Display a markdown or HTML document in the user's content panel",
		promptGuidelines: [
			"Use show_content to display documents for the user to read (reports, plans, notes, summaries); it never creates project files — use propose_edit for anything that belongs in the project.",
			"When the user asks to be shown something, or your answer is a long document/list/table, render it with show_content and keep the chat reply to a one-line pointer.",
		],
		parameters: ShowContentParamsSchema,
		prepareArguments: defaultingPrepareArguments((input) => {
			if (!input.what) input.what = `Display document ${input.path ?? input.file ?? "content"}`;
			if (!input.why) input.why = "Showing content to the user as requested";
			if (!input.format) input.format = "markdown";
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			// Nothing to stage: the backend renders from these args — Mode A
			// (path+content) from the args themselves, Mode B (file) read off
			// disk by the backend — and persists the document into the agent's
			// content library.
			if (!params.file && !params.path) {
				throw new Error('show_content: pass "file" (existing file) or "path" + "content" (composed document)');
			}
			const label = params.file ?? params.path;
			// Keep the result tiny: the backend renders path/content from the
			// tool call arguments, not from this result.
			return {
				content: [{ type: "text", text: `displayed "${label}" in the user's content panel` }],
				details: { path: label },
			};
		},
	});

	// -----------------------------------------------------------------------
	// 3. run — approval-gated shell command
	//
	// Agent env application (issue #213): the run tool applies the app-managed
	// agent env file (COCONUT_AGENT_ENV, in the app config dir) — but ONLY when
	// every fail-closed check passes:
	//   - the path is absolute and does not resolve inside the (untrusted)
	//     workspace (a workspace-committed env file is never executed);
	//   - the file's current content matches the content the user approved in
	//     this session (set via set_agent_env, or persisted from an earlier
	//     session where it was approved the same way). Content that changed
	//     out-of-band is never sourced.
	// Nothing here ever errors the command out: if any check fails, the command
	// simply runs WITHOUT the persisted env (fail closed, R4).
	// -----------------------------------------------------------------------

	// The agent env policy (path resolution, the session-approved state, and the
	// approval-gated writer) lives in agent-env.ts. The factory instance owns one
	// session state (the content the user last approved for this session, and the
	// path it was approved for); the extension creates exactly one instance at
	// registration time and wires it into the `run` and `set_agent_env` tools.
	const agentEnv = createAgentEnv();

	pi.registerTool({
		name: "run",
		label: "Run",
		description:
			"Run a shell command. Whitelisted read-only commands (ls, grep, cat, git status, etc.) execute without approval; anything else opens the coconut://run approval dialog. Built-in bash is not available; use this tool instead. Commands are killed after 60s by default — pass timeoutSeconds for slow commands or background: true for long-running servers (detached; output in .coconut/logs/). Approved agent env setup (PATH additions etc.) is applied from the app-managed agent env file — change it only via set_agent_env, never via workspace files.",
		promptSnippet: "Run a shell command (approval-gated for non-whitelisted commands; 60s default timeout; timeoutSeconds and background escape hatches)",
		promptGuidelines: [
			"Use `run` for shell commands. Whitelisted read-only commands run without approval; others open an approval dialog. Commands are killed after 60s by default — pass timeoutSeconds for slow commands, or background: true for long-running servers (detached; output in .coconut/logs/).",
			"Always provide a clear `what` (what the command does) and `why` (why it's needed) so the user can approve with context.",
			"Persist env setup (PATH additions etc.) with `set_agent_env` — the env file is app-managed outside the workspace and only user-approved content is applied to run commands. Never try to edit an env file directly, and never expect workspace files to influence run commands.",
		],
		parameters: RunParamsSchema,
		prepareArguments: defaultingPrepareArguments(),
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const { command, what, why, steps, timeoutSeconds, background } = params;

			// Approval gate: only commands that pass the full fail-closed check in
			// bash-gating.ts skip this dialog; everything else asks the user.
			if (!isWhitelistedCommand(command, bashWhitelist)) {
				// Wire contract with the Go backend (see file header). No timeout.
				const approved = await ctx.ui.confirm(
					"coconut://run",
					JSON.stringify({ toolCallId, command, what, why, steps }),
				);
				if (!approved) {
					return {
						content: [
							{
								type: "text",
								text: "The user dismissed this command without approving it. Do NOT retry the same command; the user will follow up in chat with what to change.",
							},
						],
						details: { command, approved: false },
					};
				}
			}

			// Apply the approved agent env (issue #213): only the app-managed,
			// user-approved env file is ever sourced, and only when it resolves
			// OUTSIDE the untrusted workspace and its content still matches what
			// the user approved. Everything else runs the bare command (R4).
			const script = agentEnv.applyAgentEnv(ctx.cwd, command);

			// Execute the command (60s default timeout, background detach, log
			// files under .coconut/logs/) — see run-exec.ts.
			return executeRun({ command, script, cwd: ctx.cwd, timeoutSeconds, background });
		},
		});

	// -----------------------------------------------------------------------
	// 3b. set_agent_env — the ONLY channel for persisting agent env setup
	//     (issue #213).
	//
	// The agent env file lives in the app config dir (COCONUT_AGENT_ENV, set
	// by the backend at launch, keyed by workspace + agent slug) — never in
	// the workspace, where a hostile repository could commit one and every
	// whitelisted command would execute it. propose_edit cannot reach the
	// file (it is containment-bound to the workspace); this tool is the
	// dedicated approval-gated writer: the user sees the COMPLETE new content
	// in a coconut://set_agent_env dialog, and only approved content is ever
	// written (app-owned, mode 0600) and applied to run commands (R2/R3).
	// -----------------------------------------------------------------------

	pi.registerTool({
		name: "set_agent_env",
		label: "Set Agent Env",
		description:
			"Persist agent environment setup (e.g. PATH additions) in the app-managed agent env file. Pass the COMPLETE new file content; it replaces the file wholesale. This is approval-gated: the user reviews the exact content in a dialog before anything is applied, and only approved content affects subsequent run commands. The env file lives in the app config directory, outside the workspace — do NOT try to edit it via propose_edit or any workspace file.",
		promptSnippet: "Persist agent env setup (approval-gated; the only channel for the app-managed agent env file)",
		promptGuidelines: [
			"Use set_agent_env to persist env setup (PATH additions, exported variables) across commands in this session; it is the only channel for the app-managed agent env file, and every content change requires user approval.",
			"Pass the COMPLETE desired file content (existing lines plus your addition) — it replaces the file wholesale; read the current file first if you need to keep existing lines.",
		],
		parameters: SetAgentEnvParamsSchema,
		prepareArguments: defaultingPrepareArguments(),
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const { content, what, why, steps } = params;
			if (content.length > MAX_AGENT_ENV_CHARS) {
				throw new Error(`set_agent_env: content exceeds the ${MAX_AGENT_ENV_CHARS}-character limit.`);
			}

			// Fail closed (R1/R2): the env file must be an absolute path that does
			// NOT resolve inside the untrusted workspace. Anything else — unset,
			// relative, workspace-resolvable, unresolvable — is refused here and
			// never written (requireAgentEnvPath throws the tool-facing errors).
			const canonicalEnv = agentEnv.requireAgentEnvPath(ctx.cwd);

			const current = await agentEnv.readCurrentContent(canonicalEnv);
			// The identical-content shortcut only applies to content the USER has
			// already approved FOR THIS SESSION: the on-disk file must match the
			// proposal AND the session-approved state must match it too. If the
			// file was rewritten out-of-band (approved A tampered to B, then
			// set_agent_env(B) proposed), the on-disk content matching the
			// proposal proves nothing was ever approved — matching bytes on disk
			// must never launder an unapproved change into the session-approved
			// state without the user seeing it. Everything else goes through the
			// confirmation gate below.
			if (agentEnv.isSessionApproved(canonicalEnv, content) && current === content) {
				// True no-op: the file already holds the exact content the user
				// approved this session; nothing to change, no dialog.
				return {
					content: [{ type: "text", text: `Agent env already has this approved content (${canonicalEnv}); nothing changed.` }],
					details: { path: canonicalEnv, applied: false },
				};
			}

			// Approval gate (R3): the user sees the full new content on the wire
			// payload; nothing is written or applied until they approve. The Go
			// backend bridges this to the approval card (diff of old → new).
			// No timeout: the request stays open until the user decides.
			const approved = await ctx.ui.confirm(
				"coconut://set_agent_env",
				JSON.stringify({ toolCallId, path: canonicalEnv, content, what, why, steps }),
			);
			if (!approved) {
				return {
					content: [
						{
							type: "text",
							text: "The user dismissed this agent-env change without approving it. Do NOT retry the same change; the user will follow up in chat with what to adjust. The previously approved env content (if any) still applies.",
						},
					],
					details: { path: canonicalEnv, applied: false, approved: false },
				};
			}

			// Approved: write the app-managed env file (owner-only mode) and mark
			// this content as the session-approved env (R3: applied for the
			// remainder of the session) — see agent-env.ts.
			await agentEnv.writeApprovedContent(canonicalEnv, content);
			return {
				content: [{ type: "text", text: `Approved agent env content written to ${canonicalEnv}; it applies to subsequent run commands.` }],
				details: { path: canonicalEnv, applied: true },
			};
		},
		});

	// -----------------------------------------------------------------------
	// 3. Built-in tool overrides — add `what`/`why` to read, grep, find, ls
	// These register tools with the same name as pi's built-ins, replacing
	// their schema and execution. The execute functions delegate to the
	// built-in tool factories, preserving exact behavior (image detection,
	// ripgrep/fd, truncation, rendering) while enforcing what/why.
	// -----------------------------------------------------------------------

	pi.registerTool({
		name: "read",
		label: "Read",
		description: "Read the contents of a file with line offset and limit support. Each content line is prefixed with a short hash and a pipe (e.g. \"a3kf | text\"), except line 1 which shows the full digest as a calibration sample; that hash is the anchor propose_edit addresses lines by. Pass hashes:false to get raw content without the column.",
		promptSnippet: "Read file contents",
		promptGuidelines: [
			"Use read to examine files instead of cat or sed.",
			"Copy a line's hash from read's hash column into propose_edit's hash field — it is the anchor for edits and stays correct when earlier edits shift line numbers.",
		],
		parameters: ReadSchemaWithWhatWhy,
		prepareArguments: defaultingPrepareArguments((input) => {
			if (!input.what) input.what = `Read file contents for ${input.path ?? "file"}`;
			if (!input.why) input.why = "Examining file contents as part of the requested task";
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tool = createReadTool(ctx.cwd);
			const { hashes } = params;
			const rest = withoutSharedArgs(params, ["hashes"]);
			const result = await tool.execute(toolCallId, rest, signal, onUpdate);
			// The hash column is propose_edit's addressing scheme: one digest per
			// line, so an edit names the line it was read from instead of a line
			// number that an earlier edit may already have invalidated.
			return hashes === false ? result : annotateReadResult(result, ctx.cwd, rest.path, rest.offset);
		},
	});

	pi.registerTool({
		name: "grep",
		label: "Grep",
		description: "Search file contents for patterns (respects .gitignore).",
		promptSnippet: "Search file contents for patterns",
		promptGuidelines: ["Use grep to search file contents for patterns; it respects .gitignore."],
		parameters: GrepSchemaWithWhatWhy,
		prepareArguments: defaultingPrepareArguments((input) => {
			if (!input.what) input.what = `Search for pattern in files`;
			if (!input.why) input.why = "Searching file contents as part of the requested task";
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tool = createGrepTool(ctx.cwd);
			return tool.execute(toolCallId, withoutSharedArgs(params), signal, onUpdate);
		},
	});

	pi.registerTool({
		name: "find",
		label: "Find",
		description: "Find files by glob pattern (respects .gitignore).",
		promptSnippet: "Find files by glob pattern",
		promptGuidelines: ["Use find to locate files by name or glob pattern; it respects .gitignore."],
		parameters: FindSchemaWithWhatWhy,
		prepareArguments: defaultingPrepareArguments((input) => {
			if (!input.what) input.what = `Search for files matching pattern`;
			if (!input.why) input.why = "Locating files as part of the requested task";
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tool = createFindTool(ctx.cwd);
			return tool.execute(toolCallId, withoutSharedArgs(params), signal, onUpdate);
		},
	});

	pi.registerTool({
		name: "ls",
		label: "List",
		description: "List directory contents.",
		promptSnippet: "List directory contents",
		promptGuidelines: ["Use ls to list directory contents."],
		parameters: LsSchemaWithWhatWhy,
		prepareArguments: defaultingPrepareArguments((input) => {
			if (!input.what) input.what = "List directory contents";
			if (!input.why) input.why = "Examining directory structure as part of the requested task";
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const tool = createLsTool(ctx.cwd);
			return tool.execute(toolCallId, withoutSharedArgs(params), signal, onUpdate);
		},
	});

	// -----------------------------------------------------------------------
	// 4. tool_call hook — hard-block built-in file tools
	// -----------------------------------------------------------------------

	pi.on("tool_call", async (event) => {
		// Hard-block built-in file-mutation tools if a pi build ever activates
		// them despite the --tools allowlist: propose_edit is the only
		// sanctioned file-mutation channel.
		if (event.toolName === "edit" || event.toolName === "write" || event.toolName === "apply_patch") {
			return {
				block: true,
				reason:
					"Built-in file tools are disabled in this environment. Use propose_edit (approval-gated) for any file creation or modification.",
			};
		}

		return undefined;
	});

	// -----------------------------------------------------------------------
	// 5. System-prompt guidance
	// -----------------------------------------------------------------------

	pi.on("before_agent_start", async (event) => {
		let custom = "";
		const promptFile = process.env.COCONUT_SYSTEM_PROMPT_FILE;
		if (promptFile) {
			try {
				const text = (await readFile(promptFile, "utf8")).trim();
				if (text.length > 0 && text.length <= MAX_CUSTOM_PROMPT_CHARS) {
					custom = text;
				}
			} catch {
				// No prompt file (or unreadable): the agent runs stock.
			}
		}
		const parts = [event.systemPrompt];
		if (custom) {
			// Custom instructions precede the Coconut guidance so the
			// approval-gate rules keep the final, most salient position.
			parts.push(`## Agent instructions\n\n${custom}`);
		}
		parts.push(COCONUT_GUIDANCE);
		return { systemPrompt: parts.join("\n\n") };
	});

	// -----------------------------------------------------------------------
	// 6. Project trust
	// -----------------------------------------------------------------------

	// Coconut deliberately isolates the agent from project-local pi settings,
	// extensions, and skills (.pi/, .agents/) — untrusted repo content must not
	// be able to weaken the app's approval gates — so trust is always "no".
	pi.on("project_trust", async () => ({ trusted: "no" }));
}
