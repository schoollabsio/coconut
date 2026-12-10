import { useEffect, useState } from 'react'
import { BackendClient } from '../../backend'
import { Cmd, type ThinkingGetResult } from '../../protocol'
import { store } from '../../store'

/**
 * The runtime thinking-level controls behind the header chip: the levels the
 * current model supports (fetched lazily per provider/model) and the one
 * command that sets the level live — no settings rewrite, no sidecar restart.
 * The store learns the live level from the agent.thinking.changed wire event,
 * not from this hook.
 */
export function useThinkingLevels(client: BackendClient, providerId: string, modelRef: string, configured: boolean) {
  // Levels are cached per provider/model key so a stale list is never shown
  // for a selection that was never fetched.
  const [cache, setCache] = useState<{ key: string; levels: string[] }>({ key: '', levels: [] })
  const key = providerId && modelRef ? `${providerId}/${modelRef}` : ''

  useEffect(() => {
    if (!configured || !key) return
    if (cache.key === key) return
    let cancelled = false
    void client
      .command<ThinkingGetResult>(Cmd.AgentThinkingGet, {})
      .then((resp) => {
        if (cancelled) return
        const levels = resp.ok && resp.payload ? resp.payload.levels ?? [] : []
        setCache({ key, levels })
      })
      .catch(() => {
        if (cancelled) return
        setCache({ key, levels: [] })
      })
    return () => {
      cancelled = true
    }
  }, [client, configured, key, cache.key])

  const setLevel = async (level: string) => {
    try {
      const resp = await client.command(Cmd.AgentThinkingSet, { level })
      if (!resp.ok) {
        store.pushNotification('error', resp.error?.message ?? 'thinking level update failed')
      }
      // Success: the backend re-seeds via agent.thinking.changed; nothing local to do.
    } catch (err) {
      store.pushNotification('error', String(err))
    }
  }

  return { levels: configured && cache.key === key ? cache.levels : [], setLevel }
}
