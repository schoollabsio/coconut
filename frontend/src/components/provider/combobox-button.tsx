import { chipClass, dotClass } from './chip-utils'

/**
 * The composer's provider/model chip: one "<provider> / <model>" button that
 * opens the filterable combobox. The button stays disabled while a selection
 * is in flight. Kept as a separate component so the parent stays a thin
 * composer shell.
 */
export function ComboboxButton({
  buttonRef,
  onClick,
  disabled,
  expanded,
  configured,
  activeModel,
  modelLabel,
  modelTooltip,
  provider,
}: {
  buttonRef: React.RefObject<HTMLButtonElement | null>
  onClick: () => void
  disabled: boolean
  expanded: boolean
  configured: boolean
  activeModel: string
  modelLabel: string
  modelTooltip: string
  provider: string
}) {
  return (
    <button
      ref={buttonRef}
      onClick={onClick}
      disabled={disabled}
      aria-haspopup="listbox"
      aria-expanded={expanded}
      aria-controls="provider-model-listbox"
      title={`Model: ${modelTooltip || 'unset'} — click to switch provider or model`}
      className={chipClass(disabled)}
    >
      <span className={dotClass(configured)} />
      <span className="whitespace-nowrap font-mono text-xs text-mute">
        {provider}
        <span className="text-faint"> / </span>
        <span className={configured && !activeModel ? 'text-warn' : ''}>{modelLabel}</span>
      </span>
    </button>
  )
}
