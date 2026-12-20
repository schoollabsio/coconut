/**
 * yamlPatch — pure helpers for patching settings.yaml from structured UI
 * (no backend/React deps so it's unit-testable in Node).
 */

import { serializeProviderEntry, yamlKey, type CustomProviderDraft } from './provider-entry'

// Custom-provider drafts live in provider-entry.ts (max-lines ratchet);
// re-exported so consumers keep importing them from './yaml-patch'.
export type { CustomProviderDraft } from './provider-entry'

/** Rewrite the top-level provider:/model: lines of settings.yaml.
 *
 *  Anchored to line start, so indented entries under a live `providers:`
 *  block are untouched; `^provider:` cannot match `providers:` (the colon
 *  must come right after the name), nor `# provider:` (comment lines are
 *  only matched by their own branch). When a model is chosen and only a
 *  commented `# model:` line exists (the shipped template), it is
 *  uncommented rather than duplicated. When NO model is chosen (null), a
 *  live `model:` line is commented out — there is no "provider default"
 *  escape hatch, so a stale pick (possibly from another provider) must not
 *  linger; choosing a model later revives the commented line.
 */
export function withProviderModel(yaml: string, provider: string, model: string | null): string {
  let out = yaml
  if (/^provider:[^\n]*/m.test(out)) {
    out = out.replace(/^provider:[^\n]*/m, `provider: ${provider}`)
  } else if (/^#\s*provider:[^\n]*/m.test(out)) {
    out = out.replace(/^#\s*provider:[^\n]*/m, `provider: ${provider}`)
  } else {
    out = `provider: ${provider}\n` + out
  }
  if (model) {
    if (/^model:[^\n]*/m.test(out)) {
      out = out.replace(/^model:[^\n]*/m, `model: ${model}`)
    } else if (/^#\s*model:[^\n]*/m.test(out)) {
      out = out.replace(/^#\s*model:[^\n]*/m, `model: ${model}`)
    } else {
      out = out.replace(/^provider:[^\n]*/m, (m) => `${m}\nmodel: ${model}`)
    }
  } else {
    out = out.replace(/^model:[^\n]*/m, (m) => `# ${m}`)
  }
  return out
}

/** Read the live top-level provider:/model: lines of settings.yaml.
 *
 *  Inverse of withProviderModel: commented lines (`# model:`) and indented
 *  entries under a providers: block are ignored; blank values read as null.
 *  The model is returned raw — it may be provider-prefixed or carry a
 *  `:thinking` suffix (see modelRef.stripModelRef for matching it against
 *  bare model ids).
 */
export function readProviderModel(yaml: string): { provider: string | null; model: string | null } {
  const value = (name: string): string | null => {
    const m = new RegExp(`^${name}:[^\\n]*`, 'm').exec(yaml)
    if (!m) return null
    const v = m[0].slice(name.length + 1).trim()
    return v === '' ? null : v
  }
  return { provider: value('provider'), model: value('model') }
}

// ---------------------------------------------------------------------------
// Custom providers (issue #105): structured upsert/remove against the
// live `providers:` block. The shape mirrors what the backend parses
// (internal/core/settings.go ProviderSettings) and what writeModelsJSON
// translates into pi's models.json. Comments outside the touched entry
// survive — the patch only rewrites the lines of the entry being
// upserted or removed.
// ---------------------------------------------------------------------------

/**
 * Insert or replace the `  <id>:` entry under the top-level `providers:`
 * mapping. When no live providers: block exists (the shipped template has
 * it fully commented out), the block is appended at the end. Replacing an
 * existing entry rewrites exactly its lines — sibling entries and any
 * comments outside the entry are untouched.
 */
export function upsertProvider(yaml: string, entry: CustomProviderDraft): string {
  const lines = yaml.split('\n')
  const block = findProvidersBlock(lines)

  if (block === null) {
    // No live providers: block — append one. Ensure a clean boundary.
    const out = lines.slice()
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
    if (out.length > 0) out.push('')
    out.push('providers:', ...serializeProviderEntry(entry, '  '), '')
    return out.join('\n')
  }

  const entryRange = findEntryRange(lines, block, entry.id)
  // Serialize at the block's own entry indent so the result stays one
  // consistent mapping level (hand-edited files may use 4 spaces).
  const serialized = serializeProviderEntry(entry, block.indent)
  if (entryRange !== null) {
    lines.splice(entryRange.start, entryRange.end - entryRange.start, ...serialized)
  } else {
    // New entry: append at the end of the providers: block.
    lines.splice(block.end, 0, ...serialized)
  }
  return lines.join('\n')
}

/**
 * Remove the `  <id>:` entry from the providers: mapping. When the block
 * is left without any entries, the `providers:` line goes too — an empty
 * mapping is valid but noise. Returns the yaml unchanged when the entry
 * (or the block) does not exist.
 */
export function removeProvider(yaml: string, id: string): string {
  const lines = yaml.split('\n')
  const block = findProvidersBlock(lines)
  if (block === null) return yaml
  const entryRange = findEntryRange(lines, block, id)
  if (entryRange === null) return yaml
  lines.splice(entryRange.start, entryRange.end - entryRange.start)

  // Block now empty? Drop the providers: header line as well.
  const remaining = findProvidersBlock(lines)
  if (remaining !== null && countEntries(lines, remaining) === 0) {
    lines.splice(remaining.start, 1)
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Internals — line scanning only; no YAML parser (matches the file's
// existing regex-patch approach; the backend remains the validator).
// ---------------------------------------------------------------------------

interface BlockRange {
  /** Index of the `providers:` line. */
  start: number
  /** Index one past the last line of the block (exclusive end). */
  end: number
  /** Whitespace prefix of the block's entry keys (defaults to two spaces).
   *  Hand-edited files may indent entries differently; matching and
   *  serializing must follow the block's own indent or an upsert would
   *  append a duplicate key at the wrong level. */
  indent: string
}

/** Locate the live top-level `providers:` mapping (comments don't count). */
function findProvidersBlock(lines: string[]): BlockRange | null {
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^providers:(\s|$)/.test(lines[i])) {
      start = i
      break
    }
  }
  if (start === -1) return null
  const indent = detectEntryIndent(lines, start + 1)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '' || isCommentLine(line)) continue // tolerated inside
    if (!/^\s/.test(line)) {
      end = i
      break
    }
  }
  // Trim trailing blank lines out of the block.
  while (end > start + 1 && lines[end - 1].trim() === '') end--
  return { start, end, indent }
}

/** Whitespace prefix of the block's first live entry key — the entry indent.
 *  Hand-edited files may indent entries differently (4 spaces, tab); a
 *  block with no live entries falls back to the conventional two spaces.
 *  `from` is the line after `providers:`. */
function detectEntryIndent(lines: string[], from: number): string {
  for (let i = from; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '' || isCommentLine(line)) continue
    if (!/^\s/.test(line)) return '  ' // no live entries
    const m = /^([ \t]+)/.exec(line)
    return m ? m[1] : '  '
  }
  return '  '
}

/** Does this line start an entry key at the block's indent level? */
function startsEntry(line: string, indent: string): boolean {
  return line.startsWith(indent) && /^\S/.test(line.slice(indent.length))
}

/** The line range of the `<indent><id>:` entry inside the block (start..end,
 *  exclusive). */
function findEntryRange(lines: string[], block: BlockRange, id: string): { start: number; end: number } | null {
  const keyRe = new RegExp(`^${escapeRegExp(block.indent)}${escapeRegExp(yamlKey(id))}:($|\\s)`)
  let start = -1
  for (let i = block.start + 1; i < block.end; i++) {
    if (keyRe.test(lines[i])) {
      start = i
      break
    }
  }
  if (start === -1) return null
  let end = block.end
  for (let i = start + 1; i < block.end; i++) {
    if (endsEntry(lines[i], lines, i, block)) {
      end = i
      break
    }
  }
  while (end > start + 1 && lines[end - 1].trim() === '') end--
  return { start, end }
}

/** Does the line at `i` end the current entry? A new entry key at the
 *  block's indent does — and so does a comment, but ONLY when a new entry
 *  key follows: YAML ignores comments, so a comment otherwise belongs to
 *  the current entry, and cutting there would orphan the entry's tail into
 *  the next entry (duplicate mapping keys on save). */
function endsEntry(line: string, lines: string[], i: number, block: BlockRange): boolean {
  if (isCommentLine(line)) return nextEntryKey(lines, i + 1, block) !== -1
  return startsEntry(line, block.indent) || (/^\S/.test(line) && line.trim() !== '')
}

/** Index of the next live entry-key line at the block indent after `from`,
 *  or -1 when none follows (before the block ends). */
function nextEntryKey(lines: string[], from: number, block: BlockRange): number {
  for (let i = from; i < block.end; i++) {
    const line = lines[i]
    if (line.trim() === '' || isCommentLine(line)) continue
    if (startsEntry(line, block.indent)) return i
    return -1
  }
  return -1
}

function isCommentLine(line: string): boolean {
  return /^\s*#/.test(line)
}

/** Count entry keys in the block (used to detect an emptied mapping). */
function countEntries(lines: string[], block: BlockRange): number {
  let n = 0
  for (let i = block.start + 1; i < block.end; i++) {
    if (startsEntry(lines[i], block.indent) && !isCommentLine(lines[i])) n++
  }
  return n
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
