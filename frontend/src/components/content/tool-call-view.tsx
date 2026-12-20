import type { ToolCall } from '../../protocol'

/** Bold the leading verb word of a step ("Rewrite", "Update") — same leading-verb treatment as the approval card. */
function stepWithLead(step: string) {
  const m = /^(\w[\w-]*)(\s.*)?$/.exec(step)
  if (!m) return <>{step}</>
  const [, verb, rest] = m
  return (
    <>
      <strong className="text-ink font-semibold">{verb}</strong>
      {rest ? <span>{rest}</span> : null}
    </>
  )
}
import { Field, Meta, Prose } from './fields'
import { formatToolStatus, toolStatusDotClass } from './tool-status'

/** Bash command — rendered verbatim, monospace, before the steps. */
function CommandSection({ isBash, command }: { isBash: boolean; command?: string }) {
  if (!isBash || !command) return null
  return (
    <Field label="Command">
      <pre className="border border-line bg-surface-2 rounded-lg p-3 font-mono text-xs text-ink whitespace-pre-wrap">{command}</pre>
    </Field>
  )
}

/** Final tool output — scrollable, select-text; shown only when present. */
function OutputSection({ output }: { output?: string }) {
  if (!output) return null
  return (
    <Field label="Output">
      <pre className="max-h-56 overflow-auto border border-line bg-surface-2 rounded-lg p-3 font-mono text-xs text-ink whitespace-pre select-text">{output}</pre>
    </Field>
  )
}

/**
 * Detail view for a focused tool call: everything the chat rail row truncates.
 * Optional fields render only when present, so a read/grep call and a
 * propose_edit call each show their own shape. The full diff is deliberately
 * NOT shown — it stays in the pinned view behind the view-diff link.
 */
export function ToolCallView({ call }: { call: ToolCall }) {
  const steps = call.steps ?? []
  const isBash = call.tool === 'run' || call.tool === 'bash'
  return (
    <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-4 select-text">
      <div className="flex flex-col gap-3 max-w-2xl w-full mx-auto">
        <div>
          <div className="text-xs text-faint uppercase tracking-wider">{call.tool}</div>
          <h2 className="mt-1 text-lg text-ink [overflow-wrap:anywhere]">{call.label}</h2>
          {call.path && <div className="mt-1 text-xs text-dim font-mono [overflow-wrap:anywhere]">{call.path}</div>}
        </div>

        {call.what && (
          <Field label="What">
            <Prose>{call.what}</Prose>
          </Field>
        )}

        {call.why && (
          <Field label="Why">
            <Meta>{call.why}</Meta>
          </Field>
        )}

        <CommandSection isBash={isBash} command={call.command} />

        {steps.length > 0 && (
          <Field label="Steps">
            <ol className="steps">
              {steps.map((step, i) => (
                <li key={i}>{stepWithLead(step)}</li>
              ))}
            </ol>
          </Field>
        )}

        {call.tool === 'propose_edit' && (
          <p className="text-xs text-faint italic">Diff available via the view-diff link on the tool call.</p>
        )}

        <OutputSection output={call.output} />

        <Field label="Status">
          <div className="flex items-center gap-2">
            <span className={`h-2 w-2 rounded-full ${toolStatusDotClass(call)}`} />
            <span className="text-base text-ink leading-relaxed">{formatToolStatus(call.status)}</span>
          </div>
        </Field>

        {call.groupLabel && (
          <Field label="Group label">
            <Meta>{call.groupLabel}</Meta>
          </Field>
        )}
      </div>
    </div>
  )
}