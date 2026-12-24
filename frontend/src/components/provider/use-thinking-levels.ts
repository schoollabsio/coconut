import { useCallback, useEffect, useRef, useState } from 'react'
import { BackendClient } from '../../backend'
import { Cmd, Ev, type BackendMessage, type ThinkingGetResult } from '../../protocol'
import { store } from '../../store'

type ThinkingStatus = 'idle' | 'loading' | 'ready' | 'error'
type ThinkingCache = { key: string; status: ThinkingStatus; levels: string[]; error: string }
type ThinkingResult = { levels: string[]; error: '' } | { levels: null; error: string }

const INVALIDATING_EVENTS = new Set<string>([
  Ev.SessionRestored,
  Ev.WorkspaceChanged,
  Ev.AgentReset,
  Ev.AgentStarted,
  Ev.SidecarLost,
  Ev.SettingsChanged,
  Ev.AgentModelChanged,
])

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((level) => typeof level === 'string')
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}

async function fetchThinkingLevels(client: BackendClient): Promise<ThinkingResult> {
  try {
    const resp = await client.command<ThinkingGetResult>(Cmd.AgentThinkingGet, {})
    if (!resp.ok) {
      return { levels: null, error: resp.error?.message || 'thinking levels request failed' }
    }
    const levels = resp.payload?.levels
    if (!isStringArray(levels)) {
      return { levels: null, error: 'invalid thinking levels response' }
    }
    return { levels, error: '' }
  } catch (err) {
    return { levels: null, error: errorMessage(err) }
  }
}

function selectThinkingLevels(cache: ThinkingCache, configured: boolean, key: string) {
  const active = configured && key !== '' && cache.key === key
  const status: ThinkingStatus = !configured || !key ? 'idle' : !active || cache.status === 'idle' ? 'loading' : cache.status
  return {
    levels: active && cache.status === 'ready' ? cache.levels : [],
    status,
    error: active ? cache.error : '',
  }
}

/**
 * Fetches the levels for the selected provider/model. Successful lists are
 * cached per key; failures stay retryable instead of being cached as an empty
 * model capability list. The live level itself remains store-driven by
 * agent.thinking.changed.
 */
export function useThinkingLevels(client: BackendClient, providerId: string, modelRef: string, configured: boolean) {
  const key = providerId && modelRef ? `${providerId}/${modelRef}` : ''
  const [revision, setRevision] = useState(0)
  const [cache, setCache] = useState<ThinkingCache>({ key: '', status: 'idle', levels: [], error: '' })
  const cacheRef = useRef(new Map<string, string[]>())
  const requestRef = useRef(0)

  const invalidate = useCallback(() => {
    requestRef.current += 1
    cacheRef.current.clear()
    setCache((current) => ({ ...current, status: 'loading', levels: [], error: '' }))
    setRevision((value) => value + 1)
  }, [])

  useEffect(() => {
    return client.onMessage((msg: BackendMessage) => {
      if (msg.type === 'event' && INVALIDATING_EVENTS.has(msg.name)) invalidate()
    })
  }, [client, invalidate])

  useEffect(() => {
    if (!configured || !key) return
    const requestID = ++requestRef.current
    let cancelled = false
    const load = async () => {
      if (cancelled || requestID !== requestRef.current) return
      const cached = cacheRef.current.get(key)
      if (cached) {
        setCache({ key, status: 'ready', levels: cached, error: '' })
        return
      }
      setCache({ key, status: 'loading', levels: [], error: '' })
      const result = await fetchThinkingLevels(client)
      if (cancelled || requestID !== requestRef.current) return
      if (result.levels === null) {
        setCache({ key, status: 'error', levels: [], error: result.error })
        return
      }
      cacheRef.current.set(key, result.levels)
      setCache({ key, status: 'ready', levels: result.levels, error: '' })
    }
    // Start in a microtask: effect setup must not synchronously cascade renders.
    void Promise.resolve().then(load)
    return () => {
      cancelled = true
      requestRef.current += 1
    }
  }, [client, configured, key, revision])

  const retry = useCallback(() => {
    if (!key) return
    requestRef.current += 1
    cacheRef.current.delete(key)
    setCache({ key, status: 'loading', levels: [], error: '' })
    setRevision((value) => value + 1)
  }, [key])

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

  return { ...selectThinkingLevels(cache, configured, key), retry, setLevel }
}
