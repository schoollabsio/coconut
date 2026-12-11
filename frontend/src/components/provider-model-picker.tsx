import { useEffect, useState } from 'react'
import { BackendClient } from '../backend'
import {
  Cmd,
  type AuthModel,
  type AuthStatusResult,
} from '../protocol'
import { store, useUIState } from '../store'
import { ModelMenu, ProviderMenu, ThinkingMenu } from './provider/picker-menu'
import { useThinkingLevels } from './provider/use-thinking-levels'
import { providerName } from './provider/pieces'
import {
  activeSelection,
  chipClass,
  chipLabels,
  dotClass,
  modelClass,
  modelTitle,
  saveSelection,
} from './provider/chip-utils'

/**
 * Header chip: "<provider> / <model> / <thinking>" for the live session. The
 * provider half lists signed-in providers (switching clears the model so the
 * user re-picks for the new provider), the model half lists the active
 * provider's models and the thinking half lists the live model's levels —
 * applied in place, no sidecar restart. Provider and model apply immediately
 * via settings.save and track the live session through auth.status, which
 * useAuthStatus refreshes on every settings.changed.
 */
export function ProviderModelPicker({ client, status }: { client: BackendClient; status: AuthStatusResult | null }) {
  const models = useUIState((s) => s.auth.models)
  const modelsFor = useUIState((s) => s.auth.modelsFor)
  const thinkingLevel = useUIState((s) => s.thinkingLevel)
  const [open, setOpen] = useState<'none' | 'provider' | 'model' | 'thinking'>('none')
  const [busy, setBusy] = useState(false)

  const { activeId, active, configured, activeModel } = activeSelection(status)
  const activeModels = modelsFor === activeId ? models : []

  const { levels: thinkingLevels, setLevel: setThinkingLevel } = useThinkingLevels(client, activeId, activeModel, configured)

  // Warm the model cache for the active provider so the chip can show the
  // friendly model name and the popover opens with the list ready.
  useEffect(() => {
    if (!activeId || !configured || store.state.auth.modelsFor === activeId) return
    let cancelled = false
    void client
      .command<{ models: AuthModel[] }>(Cmd.AuthModels, { provider: activeId })
      .then((resp) => {
        if (cancelled) return
        store.setAuthModels(resp.ok && resp.payload ? (resp.payload.models ?? []) : [], activeId)
      })
      .catch(() => {
        /* popover falls back to its empty state */
      })
    return () => {
      cancelled = true
    }
  }, [client, activeId, configured, modelsFor])

  // Escape closes the popover (backdrop click handled inline below).
  useEffect(() => {
    if (open === 'none') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen('none')
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  const apply = async (provider: string, model: string | null) => {
    if (busy) return
    setBusy(true)
    setOpen('none')
    try {
      await saveSelection(client, provider, model)
    } catch (err) {
      store.pushNotification('error', String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!active) {
    return (
      <button
        onClick={() => store.setSettingsOpen(true)}
        title="No provider configured — open Settings → Provider"
        className="no-drag flex items-center gap-1.5 rounded-md px-2 py-1 hover:bg-surface2 transition-colors"
      >
        <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-faint" />
        <span className="whitespace-nowrap font-mono text-[10px] text-faint">no provider</span>
      </button>
    )
  }

  const { currentModelId, modelLabel } = chipLabels(activeModel, activeId, activeModels)
  const signedIn = (status?.providers ?? [])
    .filter((p) => p.configured)
    .sort((a, b) => providerName(a).localeCompare(providerName(b)))

  const toggle = (which: 'provider' | 'model' | 'thinking') => setOpen((cur) => (cur === which ? 'none' : which))

  const renderPopoverMenu = () => {
    if (open === 'provider') {
      return (
        <ProviderMenu
          providers={signedIn}
          activeId={activeId}
          onPick={(id) => void apply(id, null)}
          onClose={() => setOpen('none')}
          onManage={() => {
            setOpen('none')
            store.setSettingsOpen(true)
          }}
        />
      )
    }
    if (open === 'thinking') {
      return (
        <ThinkingMenu
          levels={thinkingLevels}
          currentLevel={thinkingLevel}
          onPick={(lv) => {
            setOpen('none')
            void setThinkingLevel(lv)
          }}
        />
      )
    }
    return (
      <ModelMenu
        providerLabel={providerName(active)}
        models={activeModels}
        loading={modelsFor !== activeId}
        currentModelId={currentModelId}
        onPick={(id) => void apply(activeId, id)}
      />
    )
  }

  return (
    <div className="no-drag relative min-w-0">
      <div className={chipClass(busy)}>
        <span className={dotClass(configured)} />
        <button
          onClick={() => toggle('provider')}
          disabled={busy}
          title="Switch provider (signed-in list)"
          className="whitespace-nowrap font-mono text-[10px] text-mute hover:text-ink rounded px-0.5 -mx-0.5 transition-colors"
        >
          {providerName(active)}
        </button>
        <span className="whitespace-nowrap font-mono text-[10px] text-faint">/</span>
        <button
          onClick={() => toggle('model')}
          disabled={busy || !configured}
          title={modelTitle(configured, currentModelId)}
          className={modelClass(!!activeModel)}
        >
          {modelLabel}
        </button>
        <ThinkingSegment
          levels={thinkingLevels}
          currentLevel={thinkingLevel}
          disabled={busy || !configured}
          onPick={() => toggle('thinking')}
        />
      </div>

      {open !== 'none' && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen('none')} />
          <div className="absolute right-0 top-full z-50 mt-1 w-64 max-h-80 overflow-y-auto rounded-lg border border-line bg-base py-1 shadow-xl">
            {renderPopoverMenu()}
          </div>
        </>
      )}
    </div>
  )
}

/** Third chip segment: the live thinking level — hidden when the model has none. */
function ThinkingSegment({ levels, currentLevel, disabled, onPick }: { levels: string[]; currentLevel: string; disabled: boolean; onPick: () => void }) {
  if (levels.length === 0) return null
  return (
    <>
      <span className="font-mono text-[10px] text-faint">/</span>
      <button
        onClick={onPick}
        disabled={disabled}
        title={`Thinking: ${currentLevel || 'unset'} — click to change`}
        className="font-mono text-[10px] text-mute hover:text-ink rounded px-0.5 -mx-0.5 transition-colors disabled:text-faint"
      >
        {currentLevel || '…'}
      </button>
    </>
  )
}
