/**
 * proposal-edit.ts — the edit-application logic behind the propose_edit tool.
 *
 * Two concerns, one module:
 *
 *   1. applyProposalEdits — applies a whole propose_edit batch sequentially to
 *      an in-memory copy of the file, so the extension can dry-run a proposal
 *      (resolve every anchor) BEFORE asking the user to approve it. Hashline
 *      anchors resolve against the file as it stands at that point in the
 *      batch, which is what keeps them pointing at the same line after an
 *      earlier edit inserts or deletes above them.
 *   2. annotateReadResult — prefixes a built-in read result with the hash
 *      column propose_edit anchors to, computed from the FILE (never from the
 *      output), so pi's appended "[Showing lines …]" notices never look like
 *      anchors.
 *
 * The string helpers both need (cleanPath, toAbsolute, countOccurrences,
 * replaceFirst, preview) live alongside, since they are only ever used here.
 *
 * Dependency-free: node: built-ins and the local hashline.ts only (no typebox,
 * no pi host imports), so `bun test` can import it directly without a boot
 * harness — the same pattern bash-gating.ts and workspace-path.ts follow.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { applyHashlineEdit, withHashColumn } from "./hashline.ts";

/** One edit from a propose_edit batch (the typebox schema in coconut.ts
 *  produces exactly this shape; declared here so this module stays
 *  typebox-free). */
export interface ProposalEdit {
	hash?: string;
	endHash?: string;
	insert?: string;
	oldText?: string;
	newText: string;
}

// Some models prefix path arguments with "@"; built-in tools strip it, so do we.
export function cleanPath(p: string): string {
	return p.startsWith("@") ? p.slice(1) : p;
}

export function toAbsolute(cwd: string, p: string): string {
	return isAbsolute(p) ? p : resolve(cwd, p);
}

export function countOccurrences(haystack: string, needle: string): number {
	let count = 0;
	let idx = 0;
	while (true) {
		idx = haystack.indexOf(needle, idx);
		if (idx === -1) return count;
		count++;
		idx += needle.length;
	}
}

// Slice-based replacement so `$`-patterns in `replacement` stay literal
// (String.replace would interpret "$&", "$1", ...).
export function replaceFirst(haystack: string, needle: string, replacement: string): string {
	const idx = haystack.indexOf(needle);
	if (idx === -1) return haystack;
	return haystack.slice(0, idx) + replacement + haystack.slice(idx + needle.length);
}

export function preview(s: string, max = 80): string {
	const oneLine = s.replace(/\n/g, "\\n");
	return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`;
}

/**
 * Apply a whole propose_edit batch sequentially and return the resulting text.
 * Hashline anchors resolve against the file as it stands at that point in the
 * batch, which is what keeps them pointing at the same line after an earlier
 * edit inserts or deletes above them. Legacy exact-match edits behave as
 * before. Throws on the first anchor that cannot be resolved, so callers can
 * dry-run a proposal before asking the user to approve it.
 */
export function applyProposalEdits(content: string, edits: ProposalEdit[], notes: string[] = []): string {
	let next = content;
	for (let i = 0; i < edits.length; i++) {
		const edit = edits[i];
		if (edit.hash !== undefined) {
			next = applyHashlineEdit(
				next,
				{ hash: edit.hash, endHash: edit.endHash, insert: edit.insert, newText: edit.newText },
				i + 1,
			);
			continue;
		}

		const oldText = edit.oldText as string;
		const occurrences = countOccurrences(next, oldText);
		if (occurrences === 0) throw new Error(`edit #${i + 1}: oldText not found: "${preview(oldText)}"`);
		if (occurrences > 1) notes.push(`edit #${i + 1}: oldText occurred ${occurrences} times; replaced the first occurrence only`);
		next = replaceFirst(next, oldText, edit.newText);
	}
	return next;
}

/**
 * Prefix a built-in read result with the hash column propose_edit anchors to.
 *
 * The column is computed from the FILE, not from the output: only output lines
 * that verbatim match the file's own lines get a hash, so pi's appended
 * "[Showing lines …]" notices never look like anchors and an offset read still
 * numbers its lines by their real position. When the file cannot be re-read
 * (missing, unreadable, replaced mid-call) the result passes through
 * unannotated — a worse lookup, never a wrong one.
 */
export async function annotateReadResult(result: unknown, cwd: string, path: unknown, offset = 1): Promise<unknown> {
	if (!result || typeof result !== "object") return result;
	const items = (result as { content?: unknown }).content;
	if (!Array.isArray(items) || typeof path !== "string" || path === "") return result;
	let fileContent: string;
	try {
		fileContent = await readFile(toAbsolute(cwd, cleanPath(path)), "utf8");
	} catch {
		return result;
	}
	const startLine = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 1;
	let annotated = false;
	const next = items.map((item) => {
		if (!item || typeof item !== "object") return item;
		const entry = item as { type?: string; text?: unknown };
		if (entry.type !== "text" || typeof entry.text !== "string") return item;
		annotated = true;
		return { ...entry, text: withHashColumn(entry.text, fileContent, startLine) };
	});
	return annotated ? { ...(result as object), content: next } : result;
}