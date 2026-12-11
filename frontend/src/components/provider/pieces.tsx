/**
 * Small shared pieces of the settings → Provider pane. Presentation only: no
 * store reads, no commands — everything arrives as props.
 */
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faChevronDown, faSpinner } from '@fortawesome/free-solid-svg-icons'
import type { AuthProviderStatus } from '../../protocol'

/** Providers are labelled by pi's display name, falling back to the id. */
export function providerName(p: AuthProviderStatus): string {
  return p.name && p.name !== p.id ? p.name : p.id
}

/** The credential card's one-line feedback (key saved, signed out, …). */
export interface CredentialMessage {
  level: 'ok' | 'err'
  text: string
}

export function Label({ children }: { children: React.ReactNode }) {
  return <div className="text-xs font-mono uppercase tracking-wider text-faint">{children}</div>
}

export function Chevron() {
  return (
    <FontAwesomeIcon icon={faChevronDown} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-dim" />
  )
}

export function Spinner() {
  return (
    <FontAwesomeIcon icon={faSpinner} className="w-3 h-3 animate-spin" />
  )
}

/** Where the credential came from, or an explicit "not signed in". */
export function StatusChip({ p }: { p: AuthProviderStatus }) {
  if (p.configured) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-accent/10 border border-accent/30 px-2 py-0.5 text-xs text-accent">
        <span className="w-1.5 h-1.5 rounded-full bg-accent" />
        {p.source || p.type || 'signed in'}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line px-2 py-0.5 text-xs text-dim">
      <span className="w-1.5 h-1.5 rounded-full bg-faint" />
      not signed in
    </span>
  )
}
