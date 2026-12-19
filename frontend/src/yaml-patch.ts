/**
 * yamlPatch — pure helpers for patching settings.yaml from structured UI
 * (no backend/React deps so it's unit-testable in Node).
 */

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

/** One custom provider as the UI edits it. */
export interface CustomProviderDraft {
  id: string
  name?: string
  baseUrl: string
  api: string
  apiKey?: string
  /** Extra headers; serialized one `Key: value` line each. */
  headers?: Record<string, string>
  /** Bare model entries: id + optional reasoning flag. */
  models?: { id: string; reasoning?: boolean }[]
}

/** Serialize one draft into the YAML lines of a providers: entry. */
export function serializeProviderEntry(entry: CustomProviderDraft): string[] {
  const lines = [`  ${yamlKey(entry.id)}:`]
  if (entry.name) lines.push(`    name: ${yamlString(entry.name)}`)
  lines.push(`    baseUrl: ${yamlString(entry.baseUrl)}`)
  lines.push(`    api: ${yamlString(entry.api)}`)
  if (entry.apiKey) lines.push(`    apiKey: ${yamlString(entry.apiKey)}`)
  const headers = Object.entries(entry.headers ?? {}).filter(([k]) => k.trim() !== '')
  if (headers.length > 0) {
    lines.push('    headers:')
    for (const [k, v] of headers) lines.push(`      ${yamlKey(k)}: ${yamlString(v)}`)
  }
  if (entry.models && entry.models.length > 0) {
    lines.push('    models:')
    for (const m of entry.models) {
      lines.push(`      - id: ${yamlString(m.id)}`)
      if (m.reasoning) lines.push('        reasoning: true')
    }
  }
  return lines
}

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
  const entryLines = serializeProviderEntry(entry)

  if (block === null) {
    // No live providers: block — append one. Ensure a clean boundary.
    const out = lines.slice()
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
    if (out.length > 0) out.push('')
    out.push('providers:', ...entryLines, '')
    return out.join('\n')
  }

  const entryRange = findEntryRange(lines, block, entry.id)
  if (entryRange !== null) {
    lines.splice(entryRange.start, entryRange.end - entryRange.start, ...entryLines)
  } else {
    // New entry: append at the end of the providers: block.
    lines.splice(block.end, 0, ...entryLines)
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
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') continue // blanks are tolerated inside
    if (!/^\s/.test(line)) {
      end = i
      break
    }
  }
  // Trim trailing blank lines out of the block.
  while (end > start + 1 && lines[end - 1].trim() === '') end--
  return { start, end }
}

/** The line range of the `  <id>:` entry inside the block (start..end, exclusive). */
function findEntryRange(lines: string[], block: BlockRange, id: string): { start: number; end: number } | null {
  const keyRe = new RegExp(`^  ${escapeRegExp(yamlKey(id))}:($|\\s)`)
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
    const line = lines[i]
    // A new entry starts at exactly two spaces; anything else indented
    // deeper (or blank) belongs to the current entry.
    if (/^ {2}\S/.test(line) || (/^\S/.test(line) && line.trim() !== '')) {
      end = i
      break
    }
  }
  while (end > start + 1 && lines[end - 1].trim() === '') end--
  return { start, end }
}

/** Count entry keys in the block (used to detect an emptied mapping). */
function countEntries(lines: string[], block: BlockRange): number {
  let n = 0
  for (let i = block.start + 1; i < block.end; i++) {
    if (/^ {2}\S/.test(lines[i]) && !lines[i].trim().startsWith('#')) n++
  }
  return n
}

/** Quote a YAML scalar only when it is not safely bare. A bare scalar may
 *  not contain `: ` (mapping indicator) or end with `:`; everything else
 *  outside the plain-safe charset gets JSON-quoted (valid YAML double
 *  quotes). */
function yamlString(v: string): string {
  const bare =
    /^[A-Za-z0-9_][A-Za-z0-9_ ./:+@=-]*$/.test(v) &&
    !v.includes(': ') &&
    !v.endsWith(':') &&
    !/^(true|false|null|yes|no|on|off|~)$/i.test(v)
  return bare ? v : JSON.stringify(v)
}

/** Quote a YAML mapping key only when it is not safely bare. */
function yamlKey(k: string): string {
  const bare = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(k)
  return bare ? k : JSON.stringify(k)
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
