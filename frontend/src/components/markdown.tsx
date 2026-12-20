import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Browser } from '@wailsio/runtime'
import { isTrustedHttpUrl } from '../url-validation'

/** Markdown renderer styled to match the mockup's chat/content look.
 *  Tables are styled explicitly: Tailwind preflight zeroes border-width and
 *  padding on every element, so cell rules and cell padding must be set here
 *  (and a bare `border` utility would paint in currentColor — always pair it
 *  with a color). One token for every cell edge, because preflight forces
 *  border-collapse and mixed colors on adjacent edges collapse unpredictably. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={`select-text [font-size:var(--text-base)] text-mute leading-body max-w-[80ch] space-y-3 [overflow-wrap:anywhere] [&_p]:leading-body ${className ?? ''}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p className="space-y-3">{children}</p>,
          code: ({ children, className }) =>
            className ? (
              <code className={className}>{children}</code>
            ) : (
              <code className="inline-code">{children}</code>
            ),
          pre: ({ children }) => (
            <pre className="block-code">
              {children}
            </pre>
          ),
          ul: ({ children }) => <ul className="list-disc list-outside ml-4 space-y-1.5">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal list-outside ml-4 space-y-1.5">{children}</ol>,
          li: ({ children }) => <li>{children}</li>,
          h1: ({ children }) => <h1 className="text-xl font-semibold leading-tight text-ink">{children}</h1>,
          h2: ({ children }) => <h2 className="text-lg font-semibold leading-snug text-brownbright">{children}</h2>,
          h3: ({ children }) => <h3 className="text-md-lg font-semibold leading-snug text-ink">{children}</h3>,
          h4: ({ children }) => <h4 className="[font-size:var(--text-base)] font-medium leading-body text-ink">{children}</h4>,
          a: ({ children, href }) => (
            <a
              href={href}
              className="text-info hover:underline"
              rel="noreferrer"
              // A plain left-click opens the target in the user's default
              // browser. Modifier-key clicks (⌘/Ctrl, Shift, Alt) and non-left
              // buttons (middle-click to open a background tab) are left to the
              // browser/OS, so we only intercept a plain click (e.button === 0).
              onClick={(e) => {
                if (e.button !== 0) return
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                if (!href || !isTrustedHttpUrl(href)) return
                e.preventDefault()
                Browser.OpenURL(href).catch(() => {
                  /* not running under Wails (e.g. tests) — no browser to open */
                })
              }}
              // Links stay keyboard accessible: Enter opens the target in the
              // default browser. preventDefault stops the webview's native
              // (no-op) navigation; Browser.OpenURL does the real open. Unsafe
              // schemes are stopped here too.
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                if (href && isTrustedHttpUrl(href)) {
                  Browser.OpenURL(href).catch(() => {
                    /* not running under Wails (e.g. tests) — no browser to open */
                  })
                }
              }}
            >
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="overflow-x-auto overflow-hidden rounded-lg border border-linestrong">
              <table className="w-full text-xs">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-surface2 text-ink">{children}</thead>,
          th: ({ children }) => (
            <th className="border border-linestrong px-2 py-1 text-left font-medium align-top">{children}</th>
          ),
          td: ({ children }) => (
            <td className="border border-linestrong px-2 py-1 align-top">{children}</td>
          ),
          blockquote: ({ children }) => (
            <blockquote className="border-l-2 border-linestrong pl-3 text-mute italic">{children}</blockquote>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}
