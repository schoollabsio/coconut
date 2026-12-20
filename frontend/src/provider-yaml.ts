/**
 * Reading side of the structured settings.yaml `providers:` block editing
 * (issue #105): the minimal-subset YAML parser behind readProviders. The
 * writing side (serialize/upsert/remove) lives in provider-yaml-write.ts;
 * yaml-patch.ts re-exports both so the structured-editing path has one home.
 *
 * The parser is a deliberate minimal subset of YAML: two-space entry keys,
 * scalar fields, a `headers:` map and a `models:` list — the shape the
 * Provider panel writes and the Advanced pane hand-edits. Unknown entry keys
 * are preserved verbatim (extraLines) so Advanced-pane fields round-trip
 * through panel edits without data loss.
 */

/** One model entry of a custom provider. Discovered/manual models persist as
 *  bare `{ id, reasoning: false }` (issue #105 decision 6); a pre-existing
 *  `reasoning: true` is preserved when the id survives an edit. Per-model
 *  fields the panel does not manage (contextWindow, name, modelOverrides, …)
 *  are preserved verbatim in extraLines so edits never drop them. */
export interface CustomProviderModel {
  id: string
  reasoning?: boolean
  /** Raw lines of the entry's unmanaged per-model fields (canonical indent),
   *  re-emitted verbatim after id/reasoning. */
  extraLines?: string[]
}

/** A parsed (or to-be-written) custom-provider entry. */
export interface CustomProviderDraft {
  id: string
  name?: string
  baseUrl?: string
  api?: string
  apiKey?: string
  authHeader?: boolean
  headers?: Record<string, string>
  models: CustomProviderModel[]
  /** Raw lines of entry keys this module does not manage — re-emitted
   *  verbatim after the managed fields so edits never drop them. */
  extraLines?: string[]
}

/** Entry keys the panel manages; anything else is extraLines passthrough. */
const MANAGED_KEYS = new Set(['name', 'baseUrl', 'api', 'apiKey', 'authHeader', 'headers', 'models'])

const isBlank = (l: string) => l.trim() === ''
const isComment = (l: string) => /^\s*#/.test(l)

interface ProvidersBlock {
  start: number
  end: number
}

interface EntryRange {
  id: string
  start: number
  /** Exclusive end of the entry's lines (may include trailing comments). */
  end: number
}

/** Locate the live top-level `providers:` block. `start` is the index of the
 *  `providers:` line, `end` the first subsequent top-level key line (or EOF).
 *  The template's commented `# providers:` does not count. */
export function findProvidersBlock(lines: string[]): ProvidersBlock | null {
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^providers:(\s*(#.*)?)$/.test(lines[i])) {
      start = i
      break
    }
    if (/^providers:\s*\S/.test(lines[i])) {
      // `providers: {...}` flow style or a value we do not parse — refuse
      // rather than emit a duplicate top-level key.
      throw new Error('settings.yaml has a providers: line this editor cannot parse — edit it in Settings → Advanced')
    }
  }
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]
    if (isBlank(l) || isComment(l)) continue
    if (!/^\s/.test(l)) {
      end = i
      break
    }
  }
  return { start, end }
}

/** Scan the providers block for two-space-indented entry keys. */
export function scanEntries(lines: string[], block: ProvidersBlock): EntryRange[] {
  const out: EntryRange[] = []
  for (let i = block.start + 1; i < block.end; i++) {
    const m = /^ {2}([^ #\t][^:#]*):\s*(#.*)?$/.exec(lines[i])
    if (m) out.push({ id: m[1].trim(), start: i, end: i + 1 })
  }
  for (let k = 0; k < out.length; k++) {
    out[k].end = k + 1 < out.length ? out[k + 1].start : block.end
  }
  return out
}

/** Strip an inline comment from a plain scalar value (quoted values keep
 *  everything — `#` inside quotes is literal). */
function stripInlineComment(v: string): string {
  const trimmed = v.trim()
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) return trimmed
  const hash = trimmed.indexOf(' #')
  return (hash >= 0 ? trimmed.slice(0, hash) : trimmed).trim()
}

/** Parse a scalar value: double- and single-quoted YAML scalars decode to
 *  their string content (single quotes un-double themselves: '' → '),
 *  everything else is taken as a plain scalar with any inline comment
 *  stripped. */
export function parseScalar(raw: string): string {
  const v = raw.trim()
  if (v.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"/.exec(v)
    if (m) {
      try {
        return JSON.parse(`"${m[1]}"`)
      } catch {
        /* fall through to plain */
      }
    }
  }
  if (v.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'/.exec(v)
    if (m) return m[1].replace(/''/g, "'")
  }
  return stripInlineComment(v)
}

/** `headers:` block lines → a map. */
function parseHeadersBlock(block: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const l of block.slice(1)) {
    const hm = /^ {6}([^:#]+):\s*(.*)$/.exec(l)
    if (hm) out[hm[1].trim()] = parseScalar(hm[2])
  }
  return out
}

/** `models:` block lines → model entries (list items at any indent ≥ 4).
 *  id and reasoning are managed (parsed into the entry, re-emitted from
 *  those values); every other per-model line — contextWindow, name,
 *  modelOverrides, comments — is kept verbatim in extraLines (re-anchored to
 *  the canonical indent) so panel edits never drop Advanced-pane fields. */
function parseModelsBlock(block: string[]): CustomProviderModel[] {
  const out: CustomProviderModel[] = []
  let cur: CustomProviderModel | null = null
  let extras: string[] = []
  let fieldIndent = -1
  const flush = () => {
    if (cur && cur.id.trim()) {
      if (extras.length > 0) cur.extraLines = extras
      out.push(cur)
    }
    cur = null
    extras = []
    fieldIndent = -1
  }
  for (const l of block) {
    const dash = /^(\s*)- /.exec(l)
    if (dash) {
      flush()
      cur = { id: '' }
      fieldIndent = dash[1].length + 2
      const kv = /^id:\s*(.*)$/.exec(l.trimStart().slice(2))
      if (kv) cur.id = parseScalar(kv[1])
      continue
    }
    if (!cur) continue
    const key = /^(\s*)([A-Za-z][A-Za-z0-9_-]*):/.exec(l)
    if (key && key[1].length === fieldIndent && (key[2] === 'id' || key[2] === 'reasoning')) {
      // Managed field: re-emitted from the parsed value, not the raw line.
      if (key[2] === 'reasoning') cur.reasoning = parseScalar(l.slice(key[1].length + key[2].length + 1)) === 'true'
      continue
    }
    extras.push(reanchor(l, fieldIndent, 8))
  }
  flush()
  return out
}

/** Shift a line's indent so fields stored at `from` land at `to` (deeper
 *  nested lines shift with it, keeping their relative structure). */
function reanchor(l: string, from: number, to: number): string {
  const delta = to - from
  if (delta === 0) return l
  const lead = l.length - l.trimStart().length
  if (delta > 0) return ' '.repeat(delta) + l
  return ' '.repeat(Math.max(0, lead + delta)) + l.slice(lead)
}

/** One entry's parse accumulation: the draft plus raw passthrough lines. */
interface EntryState {
  draft: CustomProviderDraft
  extra: string[]
  headers?: Record<string, string>
}

/** Route one parsed field into the entry state (managed or passthrough). */
function applyField(state: EntryState, key: string, value: string, block: string[]): void {
  if (!MANAGED_KEYS.has(key)) {
    state.extra.push(...block)
  } else if (key === 'headers') {
    state.headers = { ...state.headers, ...parseHeadersBlock(block) }
  } else if (key === 'models') {
    state.draft.models.push(...parseModelsBlock(block))
  } else if (key === 'name') {
    state.draft.name = parseScalar(value)
  } else if (key === 'baseUrl') {
    state.draft.baseUrl = parseScalar(value)
  } else if (key === 'api') {
    state.draft.api = parseScalar(value)
  } else if (key === 'apiKey') {
    state.draft.apiKey = parseScalar(value)
  } else if (key === 'authHeader') {
    state.draft.authHeader = parseScalar(value) === 'true'
  }
}

/** Parse one entry's lines into a draft (fields + raw extraLines for
 *  unmanaged keys). `start` is the entry-key line; `end` exclusive. */
export function parseEntry(lines: string[], start: number, end: number): CustomProviderDraft {
  const state: EntryState = { draft: { id: '', models: [] }, extra: [] }
  let i = start + 1
  while (i < end) {
    const m = /^ {4}([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(lines[i])
    if (!m) {
      i++
      continue
    }
    // The field's block: its value line plus deeper-indented lines (a
    // sequence may also sit at the key's own indent: `    - id:`).
    let j = i + 1
    while (j < end && !isBlank(lines[j]) && (/^\s{6,}/.test(lines[j]) || /^ {4}- /.test(lines[j]))) j++
    applyField(state, m[1], m[2], lines.slice(i, j))
    i = j
  }
  if (state.headers && Object.keys(state.headers).length > 0) state.draft.headers = state.headers
  if (state.extra.length > 0) state.draft.extraLines = state.extra
  return state.draft
}

/** Read every provider entry of the live `providers:` block (file order).
 *  Built-in ids under providers: are endpoint overrides, not custom
 *  providers — filter with builtinProviders (custom_provider.info) if the
 *  distinction matters. [] when there is no live providers block. */
export function readProviders(yaml: string): CustomProviderDraft[] {
  const lines = yaml.split('\n')
  const block = findProvidersBlock(lines)
  if (!block) return []
  return scanEntries(lines, block).map((e) => {
    const draft = parseEntry(lines, e.start, e.end)
    draft.id = e.id
    return draft
  })
}