import { useEffect, useRef } from 'react'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faChevronDown, faRotateRight, faFolder, faGear, faWindowRestore } from '@fortawesome/free-solid-svg-icons'
import { BackendClient } from '../backend'
import { Cmd } from '../protocol'
import type { AgentSummary } from '../protocol'
import { store, useUIState } from '../store'
import { useAuthStatus } from '../use-auth-status'
import { usePathFit } from '../use-path-fit'
import { ProviderModelPicker } from './provider-model-picker'
import { AutoApproveToggle } from './auto-approve-toggle'

/** Header row: agent name + agent/session controls, workspace path (click
 *  to change), settings gear. */
export function Header({ client }: { client: BackendClient }) {
  const agentName = useUIState((s) => s.agentName)
  const workspace = useUIState((s) => s.workspace)
  const isFullscreen = useUIState((s) => s.isFullscreen)
  const authStatus = useAuthStatus(client)
  const { spanRef: pathRef, display: pathDisplay } = usePathFit(workspace?.path ?? '', workspace?.homeDir)
  const inputRef = useRef<HTMLInputElement>(null)

  const fitName = () => {
    const el = inputRef.current
    if (el) el.size = Math.max(el.value.length, 4)
  }
  useEffect(fitName, [agentName])

  const commitName = () => {
    const name = inputRef.current?.value.trim() || 'Untitled Agent'
    if (name !== agentName) {
      store.setAgentNameLocal(name)
      void client.command(Cmd.AgentRename, { name })
    }
  }

  const pickWorkspace = () => {
    void client.command(Cmd.WorkspacePick, {})
  }

  const openAgents = async () => {
    const resp = await client.command<{ agents?: AgentSummary[] }>(Cmd.AgentList, {})
    if (resp.ok) store.openAgentPicker(resp.payload?.agents ?? [])
  }

  const resetSession = () => {
    void client.command(Cmd.AgentReset, {})
  }

  /** Open a brand-new window with nothing selected (choose-workspace
   *  empty state) — issue #106. */
  const openBlankWindow = () => {
    void client.command(Cmd.WindowNew, { fresh: true })
  }

  return (
    // pl-[76px]: the window's traffic-light buttons float over the top-left
    // (hidden titlebar). The strip itself drags the window (inherited from
    // the app root's drag-region); interactive elements opt out (no-drag).
    <div className={`flex items-center gap-2 pr-2 pt-1 pb-2 mb-1 ${isFullscreen ? 'pl-2' : 'pl-[76px]'}`}>
      <input
        ref={inputRef}
        defaultValue={agentName}
        key={agentName /* external renames reset the field */}
        spellCheck={false}
        aria-label="Agent name"
        onBlur={commitName}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        }}
        onInput={fitName}
        className="no-drag min-w-0 bg-transparent text-sm text-ink rounded-md px-1.5 py-0.5 border border-transparent hover:border-linestrong hover:bg-surface2 focus:border-linestrong focus:bg-surface2 outline-none transition-colors"
      />
      <button
        aria-label="Agents and sessions"
        title="Switch agent or open a previous session"
        onClick={openAgents}
        className="no-drag shrink-0 flex items-center justify-center leading-none px-2 py-1 rounded-md text-dim hover:text-ink hover:bg-surface2 transition-colors"
      >
        <FontAwesomeIcon icon={faChevronDown} className="inline-block" style={{ width: 10, height: 10 }} />
      </button>
      <button
        aria-label="New session"
        title="New session (current transcript stays on disk)"
        onClick={resetSession}
        className="no-drag shrink-0 flex items-center justify-center leading-none px-2 py-1 rounded-md text-dim hover:text-ink hover:bg-surface2 transition-colors"
      >
        <FontAwesomeIcon icon={faRotateRight} className="inline-block" style={{ width: 10, height: 10 }} />
      </button>
      <button
        aria-label="New window"
        title="Open a new window"
        onClick={openBlankWindow}
        className="no-drag shrink-0 flex items-center justify-center leading-none px-2 py-1 rounded-md text-dim hover:text-ink hover:bg-surface2 transition-colors"
      >
        <FontAwesomeIcon icon={faWindowRestore} className="inline-block" style={{ width: 10, height: 10 }} />
      </button>
      <span className="h-3.5 w-px bg-surface2 shrink-0" />
      <button
        onClick={pickWorkspace}
        title={workspace ? `${workspace.path} — click to change` : 'Choose a workspace folder'}
        className="no-drag flex items-center gap-2 min-w-[150px] rounded-md px-1.5 py-0.5 hover:bg-surface2 transition-colors group"
      >
        <FontAwesomeIcon icon={faFolder} className="inline-block shrink-0 text-faint group-hover:text-mute" style={{ width: 10, height: 10 }} />
        <span
          ref={pathRef}
          className="min-w-0 overflow-hidden whitespace-nowrap font-mono text-xs text-dim group-hover:text-mute"
        >
          {workspace ? pathDisplay : 'choose workspace…'}
        </span>
      </button>
      <div className="ml-auto flex items-center gap-1">
        <AutoApproveToggle />
        <ProviderModelPicker client={client} status={authStatus} />
        <button
          aria-label="Open settings"
          onClick={() => store.setSettingsOpen(true)}
          className="no-drag shrink-0 flex items-center justify-center leading-none px-2 py-1 rounded-lg text-dim hover:text-ink hover:bg-surface2 transition-colors"
        >
        <FontAwesomeIcon icon={faGear} className="inline-block" style={{ width: 12, height: 12 }} />
      </button>
      </div>
    </div>
  )
}

