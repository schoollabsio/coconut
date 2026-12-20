/**
 * run-gate.test.ts — `bun test pi-extension/run-gate.test.ts`
 *
 * Execute-level coverage of the `run` tool's approval gate (#149, #150): the
 * gate as wired in coconut.ts, driven through the real tool registration with
 * a fake pi ExtensionAPI and a mock ctx.ui.confirm.
 *
 * The bypass payloads are never executed: ctx.ui.confirm always answers
 * "dismissed", so a gated command must not run — the tests assert the marker
 * files a buggy gate would create are absent. The only commands that actually
 * execute are benign (pwd/echo/printf/touch/find/ls inside a temp dir), used
 * to prove the silent path and the approved path behave. The write/exec-capable
 * #150 payloads (`find -exec`, `git diff --output`, `git branch -D`) are only
 * ever dismissed, never approved, so nothing destructive can run.
 *
 * pi-coding-agent and typebox are not installed for pi-extension's bun:test
 * job (no lockfile there), so both are mocked; the gate logic itself is the
 * real, unmocked code path.
 */

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Mock the pi host package: the gate tests never call these factories; the
// file-mutation queue is only needed by propose_edit (not exercised here).
const anyTool = () => ({ execute: async () => ({ content: [], details: {} }) });
mock.module("@earendil-works/pi-coding-agent", () => ({
	withFileMutationQueue: (_path: string, fn: () => unknown) => fn(),
	createReadTool: anyTool,
	createGrepTool: anyTool,
	createFindTool: anyTool,
	createLsTool: anyTool,
}));

// Mock typebox: schemas are built at import time but never executed against
// in these tests (execute receives params directly). A self-returning proxy
// covers Type.Object/String/Array/Optional/Boolean/Number.
const anyType: any = new Proxy(function () {}, {
	get: () => anyType,
	apply: () => anyType,
	construct: () => ({}),
});
mock.module("typebox", () => ({ Type: anyType }));

// COCONUT_BASH_WHITELIST is read when the extension registers; set it before
// importing coconut.ts so the run tool sees the extra prefixes "printf",
// "git", and "command" (the latter two deliberately reproduce the #167 review
// round-2 scenario in which narrow extras that name a default command / a
// wrapper must not re-open the silent-run hole).
process.env.COCONUT_BASH_WHITELIST = "printf,git,command";

type ConfirmCall = { title: string; message: string };

function makeCtx(cwd: string, confirmAnswer: boolean, confirmCalls: ConfirmCall[]) {
	return {
		cwd,
		ui: {
			confirm: async (title: string, message: string) => {
				confirmCalls.push({ title, message });
				return confirmAnswer;
			},
		},
	};
}

const runParams = (command: string) => ({
	command,
	what: `test: ${command}`,
	why: "unit test of the approval gate",
	steps: ["run a test command"],
});

describe("run tool approval gate (execute level, #149)", () => {
	let tools: Record<string, any>;
	let cwd: string;
	let register: () => void;

	beforeAll(async () => {
		cwd = mkdtempSync(join(tmpdir(), "coconut-run-gate-"));
		tools = {};
		const fakePi = {
			registerTool: (tool: any) => {
				tools[tool.name] = tool;
			},
			on: () => {},
		};
		const mod = await import("./coconut.ts");
		register = mod.default as unknown as () => void;
		register(fakePi as any);
	});

	afterAll(() => {
		rmSync(cwd, { recursive: true, force: true });
		delete process.env.COCONUT_BASH_WHITELIST;
	});

	test("bypass payload `ls & touch <marker>` gates; on dismissal it does NOT run", async () => {
		const marker = join(cwd, "bypass-amp.marker");
		const calls: ConfirmCall[] = [];
		const result = await tools.run.execute(
			"tc1",
			runParams(`ls & touch ${marker}`),
			new AbortController().signal,
			() => {},
			makeCtx(cwd, false, calls),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].title).toBe("coconut://run"); // wire contract unchanged
		const payload = JSON.parse(calls[0].message);
		expect(payload.command).toBe(`ls & touch ${marker}`);
		expect(payload.toolCallId).toBe("tc1");
		expect(result.details.approved).toBe(false);
		expect(existsSync(marker)).toBe(false); // the gate held — nothing ran
	});

	test("bypass payload `echo $(touch <marker>)` gates; on dismissal it does NOT run", async () => {
		const marker = join(cwd, "bypass-subst.marker");
		const calls: ConfirmCall[] = [];
		const result = await tools.run.execute(
			"tc2",
			runParams(`echo $(touch ${marker})`),
			new AbortController().signal,
			() => {},
			makeCtx(cwd, false, calls),
		);
		expect(calls).toHaveLength(1);
		expect(result.details.approved).toBe(false);
		expect(existsSync(marker)).toBe(false);
	});

	test("legitimate whitelisted command runs silently (no confirm dialog)", async () => {
		const calls: ConfirmCall[] = [];
		const result = await tools.run.execute(
			"tc3",
			runParams("echo coconut-gate-ok"),
			new AbortController().signal,
			() => {},
			makeCtx(cwd, false, calls), // confirm would answer "no", but must not be called
		);
		expect(calls).toHaveLength(0); // whitelisted path never reaches the approver
		expect(result.details.approved).toBe(true);
		expect(result.details.exitCode).toBe(0);
		expect((result.content[0] as any).text).toContain("coconut-gate-ok");
	});

	test("non-whitelisted benign command routes through the dialog (approval-required path)", async () => {
		const marker = join(cwd, "needs-approval.marker");
		const calls: ConfirmCall[] = [];
		const declined = await tools.run.execute(
			"tc4",
			runParams(`touch ${marker}`),
			new AbortController().signal,
			() => {},
			makeCtx(cwd, false, calls),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].title).toBe("coconut://run");
		expect(declined.details.approved).toBe(false);
		expect(existsSync(marker)).toBe(false);

		// The same command runs once the user approves.
		const calls2: ConfirmCall[] = [];
		const approved = await tools.run.execute(
			"tc5",
			runParams(`touch ${marker}`),
			new AbortController().signal,
			() => {},
			makeCtx(cwd, true, calls2),
		);
		expect(calls2).toHaveLength(1);
		expect(approved.details.approved).toBe(true);
		expect(approved.details.exitCode).toBe(0);
		expect(existsSync(marker)).toBe(true);
		rmSync(marker, { force: true });
	});

	test("COCONUT_BASH_WHITELIST extra prefix runs silently, but cannot carry metacharacters", async () => {
		// "printf" was whitelisted via COCONUT_BASH_WHITELIST at registration.
		const silent: ConfirmCall[] = [];
		const ok = await tools.run.execute(
			"tc6",
			runParams("printf coconut-gate-extra"),
			new AbortController().signal,
			() => {},
			makeCtx(cwd, false, silent),
		);
		expect(silent).toHaveLength(0);
		expect(ok.details.exitCode).toBe(0);
		expect((ok.content[0] as any).text).toContain("coconut-gate-extra");

		// The extra prefix must not re-open the silent-run hole.
		const marker = join(cwd, "extra-subst.marker");
		const gated: ConfirmCall[] = [];
		const declined = await tools.run.execute(
			"tc7",
			runParams(`printf $(touch ${marker})`),
			new AbortController().signal,
			() => {},
			makeCtx(cwd, false, gated),
		);
		expect(gated).toHaveLength(1);
		expect(declined.details.approved).toBe(false);
		expect(existsSync(marker)).toBe(false);
	});

	// #150: write/exec-capable options of default-allowlisted commands must
	// reach the approval dialog. These payloads are NEVER executed — confirm
	// always answers "dismissed" and the tests assert the side effects a
	// buggy gate would have produced are absent.
	test("write/exec-capable options of allowlisted commands hit the dialog and do NOT run on dismissal", async () => {
		const marker = join(cwd, "find-exec.marker");
		const outFile = join(cwd, "diff-output.txt");
		const payloads = [
			`find . -exec touch ${marker} \\;`,
			`git diff --output=${outFile}`,
			"git branch -D victim", // destructive: classified via the dialog, never executed
			"git branch --delete victim",
			`find . -delete`,
		];
		for (const [i, command] of payloads.entries()) {
			const calls: ConfirmCall[] = [];
			const result = await tools.run.execute(
				`tc150-${i}`,
				runParams(command),
				new AbortController().signal,
				() => {},
				makeCtx(cwd, false, calls), // dismiss: the payload must not run
			);
			expect(calls).toHaveLength(1); // reached ctx.ui.confirm
			expect(calls[0].title).toBe("coconut://run"); // wire contract unchanged
			expect(JSON.parse(calls[0].message).command).toBe(command);
			expect(result.details.approved).toBe(false);
		}
		expect(existsSync(marker)).toBe(false); // find -exec never ran
		expect(existsSync(outFile)).toBe(false); // git diff --output never wrote
	});

	test("legitimate curated invocations still run silently end-to-end", async () => {
		// The cwd is a scratch temp dir; `find`/`ls` over it are benign.
		for (const [i, command] of ["find . -name '*.md'", "ls -la"].entries()) {
			const calls: ConfirmCall[] = [];
			const result = await tools.run.execute(
				`tc150-ok-${i}`,
				runParams(command),
				new AbortController().signal,
				() => {},
				makeCtx(cwd, false, calls), // confirm would answer "no", but must not be called
			);
			expect(calls).toHaveLength(0);
			expect(result.details.exitCode).toBe(0);
		}
	});

	// PR #167 review regression: quoted / backslash-escaped write/exec options
	// used to bypass the find curation — tokenizeSegment left the quote on the
	// token, the classifier saw a non-`-` operand, and the shell de-quoted the
	// option at execution time. These payloads hit the dialog; on dismissal
	// nothing runs, asserted via the marker/victim files a buggy gate would
	// have touched. They are NEVER executed.
	test("quoted/escaped write/exec options of `find` hit the dialog and do NOT run on dismissal", async () => {
		const marker = join(cwd, "quoted-find-exec.marker");
		const victim = join(cwd, "quoted-find-victim.txt");
		const payloads = [
			`find . "-exec" touch ${marker} \\;`,
			`find . \\ -exec touch ${marker} \\;`,
			`find . '-delete'`,
			`find . \\ -delete`,
			'find . "-exec" "rm" "-rf" / \\;',
			'git branch "-D" victim',
			'git diff "--output=/tmp/quoted-diff-output.txt"',
		];
		for (const [i, command] of payloads.entries()) {
			const calls: ConfirmCall[] = [];
			const result = await tools.run.execute(
				`tc167-${i}`,
				runParams(command),
				new AbortController().signal,
				() => {},
				makeCtx(cwd, false, calls), // dismiss: the payload must not run
			);
			expect(calls).toHaveLength(1); // reached ctx.ui.confirm
			expect(calls[0].title).toBe("coconut://run"); // wire contract unchanged
			expect(JSON.parse(calls[0].message).command).toBe(command);
			expect(result.details.approved).toBe(false);
		}
		expect(existsSync(marker)).toBe(false); // quoted find -exec never ran
	});

	test("legitimate quoted find invocations still run silently end-to-end", async () => {
		// De-quoting must not break innocent quoting: these are benign over the
		// scratch temp dir and must never reach the approver.
		for (const [i, command] of [`find . "-name" "*.md"`, "find . '-type' f"].entries()) {
			const calls: ConfirmCall[] = [];
			const result = await tools.run.execute(
				`tc167-ok-${i}`,
				runParams(command),
				new AbortController().signal,
				() => {},
				makeCtx(cwd, false, calls), // confirm would answer "no", but must not be called
			);
			expect(calls).toHaveLength(0);
			expect(result.details.exitCode).toBe(0);
		}
	});

	// PR #167 review round 2, findings 1-2: git global options before the
	// subcommand and exec wrappers used to slip past the curation whenever
	// extras matched. The run tool is registered here with COCONUT_BASH_WHITELIST
	// = "printf,git,command" — extras that name a default command and a wrapper —
	// so these payloads reproduce the exact bypass scenario end-to-end. They are
	// NEVER executed: confirm answers "dismissed", and the marker/output files a
	// buggy gate would have produced are asserted absent.
	test("git global options and exec wrappers hit the dialog even with extras present", async () => {
		const marker = join(cwd, "wrapped-exec.marker");
		const outFile = join(cwd, "global-diff-output.txt");
		const payloads = [
			`git -C ${cwd} diff --output=${outFile}`,
			`git --no-pager diff --output=${outFile}`,
			`git -c core.pager=cat diff --output=${outFile}`,
			`command touch ${marker}`,
			`command find . -delete`,
			`sh -c 'touch ${marker}'`,
		];
		for (const [i, command] of payloads.entries()) {
			const calls: ConfirmCall[] = [];
			const result = await tools.run.execute(
				`tc167r2-${i}`,
				runParams(command),
				new AbortController().signal,
				() => {},
				makeCtx(cwd, false, calls), // dismiss: the payload must not run
			);
			expect(calls).toHaveLength(1); // reached ctx.ui.confirm
			expect(calls[0].title).toBe("coconut://run"); // wire contract unchanged
			expect(JSON.parse(calls[0].message).command).toBe(command);
			expect(result.details.approved).toBe(false);
		}
		expect(existsSync(marker)).toBe(false); // wrapped inner commands never ran
		expect(existsSync(outFile)).toBe(false); // git diff --output never wrote
	});

	// PR #167 review round 4: (1) `$IFS` field splitting / brace expansion let
	// expansion-carrying tokens pose as inert find operands while the shell
	// expanded them into `-delete`/`-exec` words, and (2) the naive segment
	// splitter broke on an ESCAPED `\;` — a literal find argument — splitting
	// `find . \; echo -exec …` into an inert `find . \` segment plus an inert
	// `echo …` segment. Both classes of payload hit the dialog; confirm answers
	// "dismissed" and the marker/victim files a buggy gate would have produced
	// are asserted absent. They are NEVER executed.
	test("expansion and escaped-separator find payloads hit the dialog and do NOT run on dismissal", async () => {
		const marker = join(cwd, "round4-find-exec.marker");
		const victim = join(cwd, "round4-find-victim.txt");
		// A real file for a `find -delete` to destroy if the gate ever slipped.
		writeFileSync(victim, "victim\n");
		const payloads = [
			"find . $IFS-delete",
			"find . ${IFS}-exec touch " + marker + " \\;",
			"find . ${IFS}-delete",
			"find . {,-}delete",
			"find . \\; echo -exec touch " + marker + " \\;",
			"find . \\; echo -delete",
			"find . ';' -delete",
		];
		for (const [i, command] of payloads.entries()) {
			const calls: ConfirmCall[] = [];
			const result = await tools.run.execute(
				`tc167r4-${i}`,
				runParams(command),
				new AbortController().signal,
				() => {},
				makeCtx(cwd, false, calls), // dismiss: the payload must not run
			);
			expect(calls).toHaveLength(1); // reached ctx.ui.confirm
			expect(calls[0].title).toBe("coconut://run"); // wire contract unchanged
			expect(JSON.parse(calls[0].message).command).toBe(command);
			expect(result.details.approved).toBe(false);
		}
		expect(existsSync(marker)).toBe(false); // smuggled find -exec never ran
		expect(existsSync(victim)).toBe(true); // smuggled find -delete never deleted
		rmSync(victim, { force: true });
	});

	test("escaped separator inside an inert command still runs silently end-to-end", async () => {
		// `echo a \; b` is ONE harmless echo for the shell; the escape-aware
		// splitter must not break it into gated pieces.
		const calls: ConfirmCall[] = [];
		const result = await tools.run.execute(
			"tc167r4-ok",
			runParams("echo escaped \\; still-one-command"),
			new AbortController().signal,
			() => {},
			makeCtx(cwd, false, calls), // confirm would answer "no", but must not be called
		);
		expect(calls).toHaveLength(0);
		expect(result.details.approved).toBe(true);
		expect(result.details.exitCode).toBe(0);
		expect((result.content[0] as any).text).toContain("still-one-command");
	});

	test("round-5 payloads (git expansion injection, ANSI-C separator hiding) hit the dialog and do NOT run on dismissal", async () => {
		const marker = join(cwd, "round5.marker");
		const outFile = join(cwd, "round5-output.txt");
		// These exact payloads were verified to execute the smuggled write
		// when the gate let them through (round-5 review): bash field-splits
		// `--unified=$IFS--output=<f>` into `--output=<f>`, and `echo
		// $'foo\''; touch <m>` contains a REAL `;` for the shell. They are
		// only ever dismissed here, never approved, so nothing can run.
		const payloads = [
			`git diff --unified=$IFS--output=${outFile}`,
			"git branch --sort=$IFS-D victim", // destructive: classified via the dialog, never executed
			`echo $'foo\\''; touch ${marker}`,
			`echo $'x\\''; find . -delete`,
		];
		for (const [i, command] of payloads.entries()) {
			const calls: ConfirmCall[] = [];
			const result = await tools.run.execute(
				`tc167r5-${i}`,
				runParams(command),
				new AbortController().signal,
				() => {},
				makeCtx(cwd, false, calls), // dismiss: the payload must not run
			);
			expect(calls).toHaveLength(1); // reached ctx.ui.confirm
			expect(calls[0].title).toBe("coconut://run"); // wire contract unchanged
			expect(JSON.parse(calls[0].message).command).toBe(command);
			expect(result.details.approved).toBe(false);
		}
		expect(existsSync(marker)).toBe(false); // smuggled touch never ran
		expect(existsSync(outFile)).toBe(false); // smuggled --output never wrote
	});

	test("legitimate ANSI-C quoting still runs silently end-to-end", async () => {
		// `echo $'plain'; pwd` — the splitter tracks the $'...' span, sees the
		// real `;`, and both segments (echo, pwd) are inert: silent run.
		const calls: ConfirmCall[] = [];
		const result = await tools.run.execute(
			"tc167r5-ok",
			runParams("echo $'plain'; pwd"),
			new AbortController().signal,
			() => {},
			makeCtx(cwd, false, calls), // confirm would answer "no", but must not be called
		);
		expect(calls).toHaveLength(0);
		expect(result.details.approved).toBe(true);
		expect(result.details.exitCode).toBe(0);
	});

	// PR #167 review round 7 (blocking finding): an unquoted glob in a find
	// PREDICATE-VALUE position pathname-expands into however many words the
	// shell matches; the extras land in expression position where find parses
	// them as actions. The review verified end-to-end that with files `!-exec`
	// and `-exec` in cwd, `find . -name *-exec touch <marker> \;` expands to
	// `-name !-exec -exec touch <marker> ;` and EXECUTES the smuggled command
	// while the round-6 gate whitelisted it. The payload files are created here
	// so a regressed gate would provably run; the payloads themselves are only
	// ever DISMISSED, so nothing can execute — the marker/victim assertions
	// prove the gate held.
	test("round-7 value-position glob payloads hit the dialog and do NOT run on dismissal", async () => {
		const marker = join(cwd, "round7-value-glob.marker");
		const victim = join(cwd, "round7-value-glob-victim.txt");
		// Filenames a malicious repo can perfectly well contain: with these
		// present, `*-exec` expands to `!-exec -exec` (LC_ALL=C ordering) and
		// `*-delete` to `!-delete -delete`, smuggling the action word into
		// find's expression position after the value is consumed.
		writeFileSync(join(cwd, "!-exec"), "");
		writeFileSync(join(cwd, "-exec"), "");
		writeFileSync(join(cwd, "!-delete"), "");
		writeFileSync(join(cwd, "-delete"), "");
		writeFileSync(victim, "victim\n");
		const payloads = [
			`find . -name *-exec touch ${marker} \\;`,
			"find . -name *-delete",
			`find . -path *-exec echo ${marker} \\;`,
			"find . -name ?-delete",
			"find . -maxdepth *-delete",
		];
		for (const [i, command] of payloads.entries()) {
			const calls: ConfirmCall[] = [];
			const result = await tools.run.execute(
				`tc167r7-${i}`,
				runParams(command),
				new AbortController().signal,
				() => {},
				makeCtx(cwd, false, calls), // dismiss: the payload must not run
			);
			expect(calls).toHaveLength(1); // reached ctx.ui.confirm
			expect(calls[0].title).toBe("coconut://run"); // wire contract unchanged
			expect(JSON.parse(calls[0].message).command).toBe(command);
			expect(result.details.approved).toBe(false);
		}
		expect(existsSync(marker)).toBe(false); // smuggled find -exec never ran
		expect(existsSync(victim)).toBe(true); // smuggled find -delete never deleted
	});

	test("quoted glob predicate values still run silently end-to-end (round-7 quote-aware scope)", async () => {
		// The fix is raw-token quote-aware, NOT a blanket value gate: quoted
		// `'*.md'` / `"*.MD"` patterns and the escaped `\*-exec` are literal
		// find arguments and must never reach the approver — even with the
		// `!-exec`/`-exec` payload files present, quoting keeps the word inert
		// for the shell.
		for (const [i, command] of [
			"find . -name '*.md' -print",
			'find . -iname "*.MD"',
			"find . -name \\*-exec",
		].entries()) {
			const calls: ConfirmCall[] = [];
			const result = await tools.run.execute(
				`tc167r7-ok-${i}`,
				runParams(command),
				new AbortController().signal,
				() => {},
				makeCtx(cwd, false, calls), // confirm would answer "no", but must not be called
			);
			expect(calls).toHaveLength(0);
			expect(result.details.approved).toBe(true);
			expect(result.details.exitCode).toBe(0);
		}
		expect(existsSync(join(cwd, "round7-value-glob.marker"))).toBe(false);
	});
});