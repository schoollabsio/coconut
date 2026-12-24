import { useState } from 'react'
import { BackendClient } from '../backend'
import { Cmd } from '../protocol'
import { useUIState } from '../store'

export function BashCliPanel({ client }: { client: BackendClient }) {
  const configuration = useUIState((s) => s.configuration)
  const [text, setText] = useState(() => configuration.bashWhitelist.join('\n'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const environment = configuration.environmentWhitelist ?? []

  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      const entries = text.split('\n').map((line) => line.trim()).filter(Boolean)
      const resp = await client.command(Cmd.ConfigurationWhitelistSave, { entries })
      if (!resp.ok) setError(resp.error?.message ?? 'failed to save command whitelist')
    } catch (err) {
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="h-full overflow-auto p-4 space-y-3">
      <div>
        <h2 className="text-sm font-medium text-ink">Command whitelist</h2>
        <p className="mt-1 text-xs text-faint">Commands allowed to run without approval, one per line.</p>
      </div>
      <textarea
        aria-label="Allowed commands"
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={12}
        className="w-full rounded-lg border border-line bg-base px-3 py-2 font-mono text-xs text-ink outline-none focus:border-accent/60"
        placeholder={'ls\ncat'}
      />
      {environment.length > 0 && (
        <div className="rounded-lg border border-line p-3 text-xs text-faint">
          <div className="text-mute">Runtime-only from COCONUT_BASH_WHITELIST</div>
          <div className="mt-1 font-mono">{environment.join(', ')}</div>
        </div>
      )}
      {error && <div className="text-xs text-danger">{error}</div>}
      <button
        onClick={() => void save()}
        disabled={busy}
        className="rounded-lg bg-accent px-3 py-1.5 text-xs text-onaccent hover:bg-accenthover disabled:opacity-50"
      >
        {busy ? 'Saving…' : 'Save whitelist'}
      </button>
    </section>
  )
}
