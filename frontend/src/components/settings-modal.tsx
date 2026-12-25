import { useEffect, useState } from 'react'
import { BackendClient } from '../backend'
import { store, useUIState } from '../store'
import { BashCliPanel } from './bash-cli-panel'
import { ProviderPanel } from './provider/provider-panel'
import { UpdatesPanel } from './settings-updates'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faXmark } from '@fortawesome/free-solid-svg-icons'

type Panel = 'provider' | 'bash' | 'updates'

/**
 * Settings modal: sidebar layout (not tabs).
 *   Provider — structured provider/model/auth UI (default)
 *   Bash / CLI — structured command whitelist
 *   Updates  — stamped version + check/install/open-release (issue #103)
 */
export function SettingsModal({ client }: { client: BackendClient }) {
  const open = useUIState((s) => s.settingsOpen)
  const configurationWarning = useUIState((s) => s.configuration.warning)
  const configurationNotice = useUIState((s) => s.configuration.notice)
  const [panel, setPanel] = useState<Panel>('provider')

  // Default back to the Provider panel each time the modal opens.
  useEffect(() => {
    if (open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPanel('provider')
    }
  }, [open])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && open) store.setSettingsOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  if (!open) return null

  const close = () => store.setSettingsOpen(false)

  const navBtn = (id: Panel, label: string) => (
    <button
      onClick={() => setPanel(id)}
      className={`w-full text-left px-3 py-2 rounded-lg text-xs transition-colors ${
        panel === id ? 'bg-surface2 text-ink' : 'text-mute hover:text-ink hover:bg-surface2/60'
      }`}
    >
      {label}
    </button>
  )

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-base/70 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="no-drag w-full max-w-3xl h-[80vh] rounded-xl border border-line bg-surface shadow-2xl overflow-hidden flex">
        {/* Sidebar */}
        <div className="w-40 shrink-0 border-r border-line bg-base/40 p-2 flex flex-col gap-1">
          <div className="px-2 py-1.5 text-xs font-mono uppercase tracking-wider text-faint">settings</div>
          {navBtn('provider', 'Provider')}
          {navBtn('bash', 'Bash / CLI')}
          {navBtn('updates', 'Updates')}
          <div className="mt-auto px-2 py-1.5 text-xs leading-relaxed text-faint">
            credentials are stored by the backend and never shown here
          </div>
        </div>

        {/* Panel */}
        <div className="flex-1 min-w-0 min-h-0 flex flex-col">
          <div className="flex items-center justify-end px-3 py-1.5 border-b border-line/60 shrink-0">
            <button aria-label="Close settings" onClick={close} className="text-dim hover:text-ink transition-colors">
              <FontAwesomeIcon icon={faXmark} className="w-4 h-4" />
            </button>
          </div>
          <div className="flex-1 min-h-0 flex flex-col">
            {configurationWarning ? (
              <div role="alert" className="shrink-0 border-b border-warn/30 bg-warn/10 px-5 py-2 text-xs text-warn">
                {configurationWarning}
              </div>
            ) : null}
            {configurationNotice ? (
              <div className="shrink-0 border-b border-line/60 bg-surface2/40 px-5 py-2 text-xs text-mute">
                {configurationNotice}
              </div>
            ) : null}
            <div className="flex-1 min-h-0">
              {panel === 'provider' ? (
                <ProviderPanel client={client} />
              ) : panel === 'bash' ? (
                <BashCliPanel client={client} />
              ) : (
                <UpdatesPanel client={client} />
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
