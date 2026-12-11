import { useLayoutEffect, useRef, useState } from 'react'
import { collapseHomeDir, fitPathToWidth } from './path-display'

/**
 * usePathFit — lay out a workspace path, middle-truncated to fit the space
 * the header gives it.
 *
 * The span is laid out with min-w-0 so it keeps the row's leftover width and
 * shrinks as the window narrows; a ResizeObserver re-fits on every size
 * change. The probe is an offscreen span styled like the real one (same
 * computed font) so the truncation is about measured pixels, not character
 * guesses. The path's home prefix is collapsed before it is measured.
 *
 * Returns the span ref (attach it to the path span) and the display string.
 */
export function usePathFit(path: string, homeDir?: string) {
  const spanRef = useRef<HTMLSpanElement>(null)
  const collapsed = collapseHomeDir(path, homeDir ?? '')
  const [display, setDisplay] = useState(collapsed)

  useLayoutEffect(() => {
    const el = spanRef.current
    if (!el) return
    const probe = document.createElement('span')
    probe.style.position = 'absolute'
    probe.style.visibility = 'hidden'
    probe.style.whiteSpace = 'pre'
    probe.style.padding = '0'
    probe.style.margin = '0'
    probe.style.display = 'inline-block'
    const computed = getComputedStyle(el)
    probe.style.fontFamily = computed.fontFamily
    probe.style.fontSize = computed.fontSize
    probe.style.fontWeight = computed.fontWeight
    probe.style.letterSpacing = computed.letterSpacing
    document.body.appendChild(probe)
    const measure = (s: string) => {
      probe.textContent = s
      return probe.offsetWidth
    }
    const apply = () => {
      const available = el.clientWidth
      setDisplay(available > 0 ? fitPathToWidth(collapsed, available, measure) : collapsed)
    }
    apply()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(apply) : null
    observer?.observe(el)
    return () => {
      observer?.disconnect()
      probe.remove()
    }
  }, [collapsed])

  return { spanRef, display }
}
