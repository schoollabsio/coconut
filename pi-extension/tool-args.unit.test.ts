/**
 * tool-args.unit.test.ts — `bun test pi-extension/tool-args.unit.test.ts`
 *
 * Direct unit coverage of the shared tool-argument helpers exported from
 * coconut.ts (issue #256): the schema-composition helper (sharedArgFields),
 * the prepareArguments factory (defaultingPrepareArguments), and the
 * strip-before-delegate helper behind the four built-in-tool overrides
 * (withoutSharedArgs).
 *
 * The helpers live in coconut.ts because it is the sole importer of typebox
 * and @earendil-works/pi-coding-agent, so this suite mocks those two packages
 * the same way the boot-based suites do (neither is installed for this test
 * job) and then imports the REAL helpers. Under the mocked typebox,
 * `Type.String(opts)` records as `{ kind: "String", args: [opts] }`, which is
 * what these tests assert against: the composition must produce exactly the
 * same construction calls (same kinds, same option objects, same key order)
 * the inline per-tool schemas produced before the refactor.
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, mock, test } from "bun:test";

// --- Stubs for the extension's external imports (registered before import) ---

/** Calls recorded from the fake built-in tool factories, for the delegation tests. */
const builtinCalls: Array<{ tool: string; toolCallId: string; params: Record<string, unknown> }> = [];

/**
 * The fake built-in tools all return this fixed text. The read-override tests
 * below write a file whose only line is this same text, so annotateReadResult
 * genuinely matches and re-prefixes it with the hash column.
 */
const FAKE_FILE_LINE = "hello";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
	builtinCalls.length = 0;
});

function fakeBuiltinTool(name: string) {
	return {
		execute: async (toolCallId: string, params: Record<string, unknown>) => {
			builtinCalls.push({ tool: name, toolCallId, params });
			return { content: [{ type: "text", text: FAKE_FILE_LINE }] };
		},
	};
}

mock.module("@earendil-works/pi-coding-agent", () => ({
	withFileMutationQueue: async (_path: string, fn: () => Promise<unknown>) => fn(),
	createReadTool: () => fakeBuiltinTool("read"),
	createGrepTool: () => fakeBuiltinTool("grep"),
	createFindTool: () => fakeBuiltinTool("find"),
	createLsTool: () => fakeBuiltinTool("ls"),
}));

mock.module("typebox", () => ({
	Type: new Proxy({} as Record<string, unknown>, {
		get: (_target, prop: string) => (...args: unknown[]) => ({ kind: prop, args }),
	}),
}));

// Imported AFTER the mocks are registered. The helpers live in coconut.ts
// (the sole importer of typebox), so their types are declared here against the
// mocked shape rather than the real typebox types.
interface SchemaFragment {
	kind: string;
	args: unknown[];
}

const coconut = (await import("./coconut.ts")) as {
	default: (pi: unknown) => void;
	// Mirrors the real overloaded signature: the fragment type carries the
	// `steps` key only when the caller declares steps wording, so the type
	// here distinguishes the with-steps and without-steps key sets exactly
	// like the real signature does.
	sharedArgFields: {
		(words: { what: string; why: string; steps: { item: string; array: string } }): {
			what: SchemaFragment;
			why: SchemaFragment;
			steps: SchemaFragment;
			groupLabel: SchemaFragment;
		};
		(words: { what: string; why: string; steps?: undefined }): {
			what: SchemaFragment;
			why: SchemaFragment;
			groupLabel: SchemaFragment;
		};
	};
	defaultingPrepareArguments: (toolDefaults?: (input: Record<string, unknown>) => void) => (args: unknown) => unknown;
	// Mirrors the real generic signature: the result is the caller's own
	// parameter type minus the shared keys plus the keys named in `extras`, so
	// these tests type against the same shape the delegate wrappers see.
	withoutSharedArgs: <
		T extends Record<string, unknown>,
		const E extends readonly string[] = readonly [],
	>(
		params: T,
		extras?: E,
	) => Omit<T, "what" | "why" | "groupLabel" | E[number]>;
};
const { sharedArgFields, defaultingPrepareArguments, withoutSharedArgs } = coconut;
const coconutExtension = coconut.default;

const GROUP_LABEL_DESCRIPTION = "Short label to group this call with related calls; defaults to _default if omitted.";

interface RegisteredTool {
	name: string;
	parameters: { kind: string; args: [Record<string, SchemaFragment>] };
	prepareArguments: (args: unknown) => unknown;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<unknown>;
}

/** Register the extension into a fake pi and return the tools it registered. */
function registerAll(): Map<string, RegisteredTool> {
	const tools = new Map<string, RegisteredTool>();
	coconutExtension({
		registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		on: () => undefined,
	} as never);
	return tools;
}

/** The properties record of a tool's parameters schema, under the mocked typebox. */
function propertiesOf(tool: RegisteredTool): Record<string, SchemaFragment> {
	const [props] = tool.parameters.args;
	return props;
}

/** The description carried by a constructed schema fragment (its single options arg). */
function descriptionOf(fragment: { args: unknown[] }): string {
	const [options] = fragment.args as [{ description?: string }];
	return options?.description ?? "";
}

// --- sharedArgFields: schema composition ---

describe("sharedArgFields", () => {
	test("composes what/why/steps/groupLabel in a fixed order with the tool's wording", () => {
		const fields = sharedArgFields({ what: "W", why: "Y", steps: { item: "I", array: "A" } });
		expect(Object.keys(fields)).toEqual(["what", "why", "steps", "groupLabel"]);
		expect(fields.what).toEqual({ kind: "String", args: [{ description: "W" }] });
		expect(fields.why).toEqual({ kind: "String", args: [{ description: "Y" }] });
		expect(fields.steps).toEqual({
			kind: "Array",
			args: [{ kind: "String", args: [{ description: "I" }] }, { minItems: 1, description: "A" }],
		});
		expect(fields.groupLabel).toEqual({ kind: "String", args: [{ description: GROUP_LABEL_DESCRIPTION }] });
	});

	test("omits steps entirely when the tool has none", () => {
		const fields = sharedArgFields({ what: "W", why: "Y" });
		expect(Object.keys(fields)).toEqual(["what", "why", "groupLabel"]);
		expect("steps" in fields).toBe(false);
	});

	test("the groupLabel description is defined exactly once", () => {
		const withSteps = sharedArgFields({ what: "W", why: "Y", steps: { item: "I", array: "A" } });
		const withoutSteps = sharedArgFields({ what: "W", why: "Y" });
		const groupLabelArg = (f: Record<string, { args: unknown[] }>) => f.groupLabel.args[0] as { description: string };
		expect(groupLabelArg(withSteps as never).description).toBe(GROUP_LABEL_DESCRIPTION);
		expect(groupLabelArg(withoutSteps as never).description).toBe(GROUP_LABEL_DESCRIPTION);
	});
});

// --- defaultingPrepareArguments: the shared prepareArguments skeleton ---

describe("defaultingPrepareArguments", () => {
	test("non-object input passes through unchanged (object guard)", () => {
		const prepare = defaultingPrepareArguments();
		expect(prepare(null)).toBe(null);
		expect(prepare(undefined)).toBe(undefined);
		expect(prepare("str")).toBe("str");
		expect(prepare(42)).toBe(42);
	});

	test("arrays are objects: the groupLabel fallback lands on them, in place", () => {
		const input: unknown[] = ["a"];
		const prepared = defaultingPrepareArguments()(input) as unknown[] & { groupLabel?: string };
		expect(prepared).toBe(input); // mutated in place, same reference — as the inline skeletons did
		expect(prepared.groupLabel).toBe("_default");
	});

	test("applies the shared groupLabel fallback and mutates the input in place", () => {
		const input: Record<string, unknown> = { command: "echo hi" };
		const prepared = defaultingPrepareArguments()(input) as Record<string, unknown>;
		expect(prepared).toBe(input);
		expect(prepared.groupLabel).toBe("_default");
		expect(prepared.command).toBe("echo hi");
	});

	test("an explicit groupLabel is never overwritten; a falsy one is", () => {
		expect((defaultingPrepareArguments()({ groupLabel: "lbl" }) as Record<string, unknown>).groupLabel).toBe("lbl");
		expect((defaultingPrepareArguments()({ groupLabel: "" }) as Record<string, unknown>).groupLabel).toBe("_default");
	});

	test("per-tool defaults apply only to missing keys and never clobber provided ones", () => {
		const prepare = defaultingPrepareArguments((input) => {
			if (!input.what) input.what = `default what for ${input.path ?? "nothing"}`;
			if (!input.why) input.why = "default why";
			if (!input.format) input.format = "markdown";
		});
		expect(prepare({})).toEqual({
			what: "default what for nothing",
			why: "default why",
			format: "markdown",
			groupLabel: "_default",
		});
		expect(
			prepare({ path: "a.ts", what: "mine", why: "reasons", format: "html", groupLabel: "lbl" }),
		).toEqual({ path: "a.ts", what: "mine", why: "reasons", format: "html", groupLabel: "lbl" });
	});
});

// --- withoutSharedArgs: the strip-before-delegate helper ---

describe("withoutSharedArgs", () => {
	test("strips what/why/groupLabel and keeps every other key", () => {
		const result = withoutSharedArgs({ path: "a.ts", offset: 2, what: "w", why: "y", groupLabel: "g" });
		expect(result).toEqual({ path: "a.ts", offset: 2 });
		expect(Object.keys(result)).toEqual(["path", "offset"]);
	});

	test("the extras parameter strips tool-specific private fields too", () => {
		const result = withoutSharedArgs({ path: "a.ts", hashes: false, what: "w" }, ["hashes"]);
		expect(result).toEqual({ path: "a.ts" });
		expect("hashes" in result).toBe(false);
	});

	test("does not mutate the input: returns a fresh object", () => {
		const input: Record<string, unknown> = { path: "a.ts", what: "w", why: "y", groupLabel: "g" };
		const result = withoutSharedArgs(input);
		expect(result).not.toBe(input);
		expect(input).toEqual({ path: "a.ts", what: "w", why: "y", groupLabel: "g" });
	});

	test("a stripped key is removed even when its value is undefined; kept keys survive undefined values", () => {
		// Mirrors rest-destructuring semantics: the strip list removes the KEY
		// (even an undefined-valued one), while unlisted keys are passed through.
		const result = withoutSharedArgs({ what: undefined, path: "a.ts", offset: undefined }, ["hashes", "why"]);
		expect("what" in result).toBe(false);
		expect("why" in result).toBe(false);
		expect("hashes" in result).toBe(false);
		expect(result).toEqual({ path: "a.ts", offset: undefined });
		expect("offset" in result).toBe(true);
	});
});

// --- Registered tools: composition and defaults through the real registration path ---

describe("registered tools: composed schemas", () => {
	test("all 8 tools compose the shared what/why/groupLabel fields with the shared groupLabel description", () => {
		const tools = registerAll();
		expect([...tools.keys()].sort()).toEqual(
			["find", "grep", "ls", "propose_edit", "read", "run", "set_agent_env", "show_content"].sort(),
		);
		for (const tool of tools.values()) {
			const props = propertiesOf(tool);
			expect(Object.keys(props)).toContain("what");
			expect(Object.keys(props)).toContain("why");
			expect(descriptionOf(props.groupLabel)).toBe(GROUP_LABEL_DESCRIPTION);
		}
	});

	test("the dedicated tools word what/why per tool and carry a steps array", () => {
		const tools = registerAll();
		const expected: Record<string, [string, string, string, string]> = {
			propose_edit: [
				"Short summary of what the change does (shown to the user).",
				"Rationale for the change (shown to the user).",
				"One short plain-language step describing what this proposal does (shown to the user in the approval card).",
				"Step-by-step breakdown of what this change is doing — one short string per step, e.g. \"Read App.tsx\", \"Update the handler\", \"Verify the build\". Shown to the user in the approval card.",
			],
			show_content: [
				"Short summary of what this document conveys (shown to the user).",
				"Rationale for why this document is being shown (shown to the user).",
				"",
				"",
			],
			run: [
				"Short summary of what this command does (shown to the user for approval).",
				"Rationale for why this command is needed (shown to the user for approval).",
				"One short plain-language step describing what this command is doing (shown to the user in the approval card).",
				"Step-by-step breakdown of what this command is doing — one short string per step, e.g. \"Check the deps\", \"Run the tests\". Shown to the user in the approval card.",
			],
			set_agent_env: [
				"Short summary of what this env change does (shown to the user for approval).",
				"Rationale for why this env change is needed (shown to the user for approval).",
				"One short plain-language step describing what this change is doing (shown to the user in the approval card).",
				"Step-by-step breakdown of what this change is doing — one short string per step, e.g. \"Add Go toolchain to PATH\". Shown to the user in the approval card.",
			],
		};
		for (const [name, [what, why, stepItem, stepArray]] of Object.entries(expected)) {
			const props = propertiesOf(tools.get(name)!);
			expect(descriptionOf(props.what)).toBe(what);
			expect(descriptionOf(props.why)).toBe(why);
			if (stepItem === "") {
				expect("steps" in props).toBe(false);
			} else {
				const steps = props.steps as { kind: string; args: unknown[] };
				expect(steps.kind).toBe("Array");
				const [item, options] = steps.args as [{ description: string }, { minItems: number; description: string }];
				expect(item).toEqual({ kind: "String", args: [{ description: stepItem }] });
				expect(options).toEqual({ minItems: 1, description: stepArray });
			}
		}
	});

	test("the four built-in-tool overrides share one what/why wording and carry no steps", () => {
		const tools = registerAll();
		for (const name of ["read", "grep", "find", "ls"]) {
			const props = propertiesOf(tools.get(name)!);
			expect(descriptionOf(props.what)).toBe("Short summary of what this tool call does (shown to the user).");
			expect(descriptionOf(props.why)).toBe("Rationale for why this tool call is needed (shown to the user).");
			expect("steps" in props).toBe(false);
		}
		// Each override keeps its own private fields ahead of the shared fragment.
		expect(Object.keys(propertiesOf(tools.get("read")!))).toEqual([
			"path",
			"offset",
			"hashes",
			"what",
			"why",
			"groupLabel",
		]);
		expect(Object.keys(propertiesOf(tools.get("grep")!))).toEqual([
			"pattern",
			"path",
			"glob",
			"ignoreCase",
			"literal",
			"context",
			"limit",
			"what",
			"why",
			"groupLabel",
		]);
		expect(Object.keys(propertiesOf(tools.get("find")!))).toEqual([
			"pattern",
			"path",
			"limit",
			"what",
			"why",
			"groupLabel",
		]);
		expect(Object.keys(propertiesOf(tools.get("ls")!))).toEqual([
			"path",
			"limit",
			"what",
			"why",
			"groupLabel",
		]);
	});
});

describe("registered tools: prepareArguments defaults through the real registration path", () => {
	test("propose_edit, run, and set_agent_env only add the groupLabel fallback", () => {
		const tools = registerAll();
		for (const name of ["propose_edit", "run", "set_agent_env"]) {
			expect(tools.get(name)!.prepareArguments({})).toEqual({ groupLabel: "_default" });
			expect(tools.get(name)!.prepareArguments({ groupLabel: "lbl" })).toEqual({ groupLabel: "lbl" });
		}
	});

	test("show_content defaults what/why/format from its own fields", () => {
		const prepare = registerAll().get("show_content")!.prepareArguments;
		expect(prepare({})).toEqual({
			what: "Display document content",
			why: "Showing content to the user as requested",
			format: "markdown",
			groupLabel: "_default",
		});
		expect((prepare({ path: "report.md" }) as Record<string, unknown>).what).toBe("Display document report.md");
		expect((prepare({ file: "notes.html" }) as Record<string, unknown>).what).toBe("Display document notes.html");
		expect((prepare({ path: "a.md", file: "b.md" }) as Record<string, unknown>).what).toBe("Display document a.md");
		expect((prepare({ what: "mine" }) as Record<string, unknown>).what).toBe("mine");
	});

	test("read, grep, find, and ls default what/why from their own fields", () => {
		const tools = registerAll();
		expect((tools.get("read")!.prepareArguments({}) as Record<string, unknown>).what).toBe(
			"Read file contents for file",
		);
		expect((tools.get("read")!.prepareArguments({ path: "a.ts" }) as Record<string, unknown>).what).toBe(
			"Read file contents for a.ts",
		);
		expect((tools.get("read")!.prepareArguments({ path: "a.ts", hashes: false }) as Record<string, unknown>).hashes).toBe(
			false,
		);
		expect((tools.get("grep")!.prepareArguments({}) as Record<string, unknown>).what).toBe(
			"Search for pattern in files",
		);
		expect((tools.get("grep")!.prepareArguments({}) as Record<string, unknown>).why).toBe(
			"Searching file contents as part of the requested task",
		);
		expect((tools.get("find")!.prepareArguments({}) as Record<string, unknown>).what).toBe(
			"Search for files matching pattern",
		);
		expect((tools.get("find")!.prepareArguments({}) as Record<string, unknown>).why).toBe(
			"Locating files as part of the requested task",
		);
		expect((tools.get("ls")!.prepareArguments({}) as Record<string, unknown>).what).toBe("List directory contents");
		expect((tools.get("ls")!.prepareArguments({}) as Record<string, unknown>).why).toBe(
			"Examining directory structure as part of the requested task",
		);
	});
});

// --- Registered tools: the strip-and-delegate wrapper ---

describe("registered tools: strip-and-delegate execute wrapper", () => {
	test("read, grep, find, and ls pass only their own arguments to the built-in tool", async () => {
		const tools = registerAll();
		const ctx = { cwd: "/tmp" };
		const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
			// read strips the shared fields PLUS its own `hashes` extra.
			["read", { path: "a.ts", offset: 2, hashes: false, what: "w", why: "y", groupLabel: "g" }, { path: "a.ts", offset: 2 }],
			// The other overrides strip only the shared trio; any extra keys they
			// happen to receive pass through untouched, as before the refactor.
			["grep", { pattern: "foo", limit: 5, what: "w", why: "y", groupLabel: "g" }, { pattern: "foo", limit: 5 }],
			["find", { pattern: "*.ts", what: "w", why: "y", groupLabel: "g" }, { pattern: "*.ts" }],
			["ls", { path: "sub", limit: 3, what: "w", why: "y", groupLabel: "g" }, { path: "sub", limit: 3 }],
		];
		for (const [name, params, expected] of cases) {
			builtinCalls.length = 0;
			const result = await tools.get(name)!.execute(`call_${name}`, params, undefined, undefined, ctx);
			expect(builtinCalls).toHaveLength(1);
			expect(builtinCalls[0].tool).toBe(name);
			expect(builtinCalls[0].toolCallId).toBe(`call_${name}`);
			// The shared fields never reach the built-in tool.
			expect(builtinCalls[0].params).toEqual(expected);
			expect(result).toEqual({ content: [{ type: "text", text: FAKE_FILE_LINE }] });
		}
	});

	test("read delegates the raw result when hashes is explicitly false, and annotates it otherwise", async () => {
		// A real file on disk whose only line matches the fake tool's output, so
		// annotateReadResult genuinely addresses and re-prefixes it.
		const dir = mkdtempSync(join(realpathSync(tmpdir()), "coconut-read-"));
		tempDirs.push(dir);
		writeFileSync(join(dir, "a.ts"), `${FAKE_FILE_LINE}\n`);
		const tools = registerAll();
		const ctx = { cwd: dir };

		// hashes omitted → the built-in result comes back with the hash column.
		const annotated = (await tools
			.get("read")!
			.execute("call_annotated", { path: "a.ts", what: "w", why: "y", groupLabel: "g" }, undefined, undefined, ctx)) as {
			content: { text: string }[];
		};
		expect(annotated.content[0].text).toContain(`│${FAKE_FILE_LINE}`);

		// hashes: false → the raw built-in result comes back untouched.
		const raw = (await tools
			.get("read")!
			.execute("call_raw", { path: "a.ts", hashes: false, what: "w", why: "y", groupLabel: "g" }, undefined, undefined, ctx)) as {
			content: { text: string }[];
		};
		expect(raw.content[0].text).toBe(FAKE_FILE_LINE);

		// Both calls reached the built-in tool with only its own arguments.
		expect(builtinCalls.map((call) => call.params)).toEqual([{ path: "a.ts" }, { path: "a.ts" }]);
	});
});