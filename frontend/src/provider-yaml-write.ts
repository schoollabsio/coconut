/**
 * Writing side of the structured settings.yaml `providers:` block editing
 * (issue #105): entry serialization plus the upsert/remove patches over the
 * live YAML — the same line-based approach as yaml-patch.ts's
 * withProviderModel, so comments and unrelated entries survive untouched.
 * Reading lives in provider-yaml.ts; yaml-patch.ts re-exports both.
 */
import { findProvidersBlock, scanEntries, type CustomProviderDraft, type CustomProviderModel } from './provider-yaml'

/** Serialize a scalar: bare when it is unambiguously safe, else a JSON
 *  double-quoted string (which YAML also accepts). */
export function yamlScalar(v: string): string {
  if (v === '') return '""'
  if (/^[A-Za-z0-9_][A-Za-z0-9_.:/@+~=.-]*$/.test(v)) return v
  return JSON.stringify(v)
}

/** Walk a replacement end backwards past blank/comment lines so trailing
 *  commentary is not swallowed by an entry rewrite. */
function trimTrailing(lines: string[], end: number): number {
  let e = end
  while (e > 0 && (lines[e - 1].trim() === '' || /^\s*#/.test(lines[e - 1]))) e--
  return e
}

/** `headers:` map → block lines (empty when there are no headers). */
function serializeHeaders(headers: Record<string, string>): string[] {
  const keys = Object.keys(headers)
  if (keys.length === 0) return []
  const out = ['    headers:']
  for (const k of keys) out.push(`      ${yamlScalar(k)}: ${yamlScalar(headers[k])}`)
  return out
}

/** Models → block lines. Each entry carries an explicit reasoning flag —
 *  discovered models persist as { id, reasoning: false } (issue #105). */
function serializeModels(models: CustomProviderModel[]): string[] {
  if (models.length === 0) return []
  const out = ['    models:']
  for (const m of models) {
    out.push(`      - id: ${yamlScalar(m.id)}`)
    out.push(`        reasoning: ${m.reasoning ?? false}`)
  }
  return out
}

/** Serialize one entry (two-space indent, canonical field order, then any
 *  preserved extraLines). */
export function serializeProviderEntry(entry: CustomProviderDraft): string[] {
  const lines = [`  ${entry.id}:`]
  if (entry.name) lines.push(`    name: ${yamlScalar(entry.name)}`)
  if (entry.baseUrl) lines.push(`    baseUrl: ${yamlScalar(entry.baseUrl)}`)
  if (entry.api) lines.push(`    api: ${yamlScalar(entry.api)}`)
  if (entry.apiKey) lines.push(`    apiKey: ${yamlScalar(entry.apiKey)}`)
  if (entry.authHeader !== undefined) lines.push(`    authHeader: ${entry.authHeader}`)
  lines.push(...serializeHeaders(entry.headers ?? {}))
  lines.push(...serializeModels(entry.models))
  if (entry.extraLines) lines.push(...entry.extraLines)
  return lines
}

/** Validate a custom-provider id for the providers: block. */
export function isValidProviderId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)
}

/** Upsert a custom-provider entry into the live YAML's `providers:` block.
 *  An existing entry (matched by id) is rewritten in place — unmanaged keys
 *  survive via entry.extraLines — otherwise the entry is appended to the
 *  block (or the block itself is appended at the end of the file). Comments
 *  and other entries are never touched. Throws on an invalid id or an
 *  unparseable providers: line. */
export function upsertProvider(yaml: string, entry: CustomProviderDraft): string {
  if (!isValidProviderId(entry.id)) {
    throw new Error(`invalid provider id ${JSON.stringify(entry.id)} — use letters, digits, dot, dash or underscore`)
  }
  const entryLines = serializeProviderEntry(entry)
  const lines = yaml.split('\n')
  const block = findProvidersBlock(lines)
  if (!block) {
    let out = yaml
    if (!out.endsWith('\n')) out += '\n'
    return out + '\nproviders:\n' + entryLines.join('\n') + '\n'
  }
  const entries = scanEntries(lines, block)
  const existing = entries.find((e) => e.id === entry.id)
  if (existing) {
    const end = trimTrailing(lines, existing.end)
    return [...lines.slice(0, existing.start), ...entryLines, ...lines.slice(end)].join('\n')
  }
  const at = entries.length > 0 ? trimTrailing(lines, entries[entries.length - 1].end) : block.start + 1
  return [...lines.slice(0, at), ...entryLines, ...lines.slice(at)].join('\n')
}

/** Remove a provider entry. Removing the last entry also removes the
 *  now-empty `providers:` block. Returns the YAML unchanged when the entry
 *  (or the block) does not exist. */
export function removeProvider(yaml: string, id: string): string {
  const lines = yaml.split('\n')
  const block = findProvidersBlock(lines)
  if (!block) return yaml
  const entries = scanEntries(lines, block)
  const existing = entries.find((e) => e.id === id)
  if (!existing) return yaml
  if (entries.length === 1) {
    return [...lines.slice(0, block.start), ...lines.slice(block.end)].join('\n')
  }
  const end = trimTrailing(lines, existing.end)
  return [...lines.slice(0, existing.start), ...lines.slice(end)].join('\n')
}