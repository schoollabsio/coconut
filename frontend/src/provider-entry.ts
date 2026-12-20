/**
 * Serialization of structured `providers:` entries (issue #105): the UI's
 * CustomProviderDraft → YAML lines for one entry. Split out of yaml-patch.ts
 * to stay under the per-file max-lines ratchet; kept as small helpers so no
 * function approaches the complexity limit.
 */

/** One custom provider as the UI edits it. `authHeader`/`extra`/model `raw`
 *  carry entry fields the form does not surface, so a structured save
 *  round-trips the WHOLE entry instead of silently dropping passthrough
 *  keys (the backend captures them in ProviderSettings.AuthHeader/.Extra
 *  and the raw models: maps). */
export interface CustomProviderDraft {
  id: string
  name?: string
  baseUrl: string
  api: string
  apiKey?: string
  /** false disables the Authorization header; undefined = backend default. */
  authHeader?: boolean
  /** Extra headers; serialized one `Key: value` line each. */
  headers?: Record<string, string>
  /** Unknown entry keys (ProviderSettings.Extra) — serialized verbatim. */
  extra?: Record<string, unknown>
  /** Bare model entries: id + optional reasoning flag; `raw` is the
   *  entry's original model map, keeping per-model keys (name,
   *  contextWindow, …) alive across edits. */
  models?: { id: string; reasoning?: boolean; raw?: Record<string, unknown> }[]
}

/** Serialize one draft into the YAML lines of a providers: entry. `indent`
 *  is the entry-key indent of the live providers: block (so an upsert into a
 *  hand-edited 4-space block stays valid YAML); fields sit two deeper. */
export function serializeProviderEntry(entry: CustomProviderDraft, indent: string): string[] {
  const field = indent + '  ' // one level under the entry key
  const lines = [`${indent}${yamlKey(entry.id)}:`]
  if (entry.name) lines.push(`${field}name: ${yamlString(entry.name)}`)
  lines.push(`${field}baseUrl: ${yamlString(entry.baseUrl)}`)
  lines.push(`${field}api: ${yamlString(entry.api)}`)
  if (entry.apiKey) lines.push(`${field}apiKey: ${yamlString(entry.apiKey)}`)
  if (entry.authHeader !== undefined) lines.push(`${field}authHeader: ${entry.authHeader}`)
  lines.push(...headerLines(entry.headers ?? {}, field))
  lines.push(...extraLines(entry.extra ?? {}, field))
  if (entry.models && entry.models.length > 0) {
    lines.push(`${field}models:`)
    for (const m of entry.models) lines.push(...modelLines(m, field))
  }
  return lines
}

function headerLines(headers: Record<string, string>, field: string): string[] {
  const entries = Object.entries(headers).filter(([k]) => k.trim() !== '')
  if (entries.length === 0) return []
  const lines = [`${field}headers:`]
  for (const [k, v] of entries) lines.push(`${field}  ${yamlKey(k)}: ${yamlString(v)}`)
  return lines
}

/** Unknown entry keys (ProviderSettings.Extra) pass through verbatim so a
 *  UI save never drops advanced pi fields the form doesn't know about. */
function extraLines(extra: Record<string, unknown>, field: string): string[] {
  const lines: string[] = []
  for (const [k, v] of Object.entries(extra)) {
    if (k.trim() !== '') lines.push(`${field}${yamlKey(k)}: ${yamlValue(v)}`)
  }
  return lines
}

function modelLines(m: { id: string; reasoning?: boolean; raw?: Record<string, unknown> }, field: string): string[] {
  const lines = [`${field}  - id: ${yamlString(m.id)}`]
  // Raw per-model keys first (id/reasoning are serialized explicitly);
  // they carry name/contextWindow/anything pi accepts through the edit.
  for (const [k, v] of Object.entries(m.raw ?? {})) {
    if (k !== 'id' && k !== 'reasoning') lines.push(`${field}    ${yamlKey(k)}: ${yamlValue(v)}`)
  }
  if (m.reasoning) lines.push(`${field}    reasoning: true`)
  return lines
}

/** Shapes a bare YAML scalar would resolve to a NON-string (yaml.v3 parses
 *  `- id: 123` as an int, and the backend then rejects the save). Values
 *  matching these are always quoted. */
function yamlNonString(v: string): boolean {
  return (
    /^[-+]?(0x[0-9a-fA-F]+|0o[0-7]+)$/.test(v) || // hex / octal ints
    /^[-+]?[0-9][0-9_]*(\.[0-9_]*)?([eE][-+]?[0-9_]+)?$/.test(v) || // decimal int/float
    /^[-+]?\.[0-9_]+([eE][-+]?[0-9_]+)?$/.test(v) || // .5-style floats
    /^[-+]?\.(inf|nan)$/i.test(v) // float specials
  )
}

/** Quote a YAML scalar only when it is not safely bare. A bare scalar may
 *  not contain `: ` (mapping indicator) or end with `:`; values matching a
 *  YAML int/float/bool shape get JSON-quoted (valid YAML double quotes) so
 *  they re-parse as strings — a numeric model id like "123" must not become
 *  an int. Everything else outside the plain-safe charset gets quoted too. */
function yamlString(v: string): string {
  const bare =
    /^[A-Za-z0-9_][A-Za-z0-9_ ./:+@=-]*$/.test(v) &&
    !v.includes(': ') &&
    !v.endsWith(':') &&
    !/^(true|false|null|yes|no|on|off|~)$/i.test(v) &&
    !yamlNonString(v)
  return bare ? v : JSON.stringify(v)
}

/** Quote a YAML mapping key only when it is not safely bare. */
export function yamlKey(k: string): string {
  const bare = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(k)
  return bare ? k : JSON.stringify(k)
}

/** Serialize a passthrough value (Extra / raw model maps, round-tripped
 *  from the backend's JSON) back to YAML. Scalars keep their native
 *  spelling; structured values fall back to JSON flow style, which YAML
 *  re-parses into the same shape. */
function yamlValue(v: unknown): string {
  if (typeof v === 'string') return yamlString(v)
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (v === null) return 'null'
  return JSON.stringify(v)
}