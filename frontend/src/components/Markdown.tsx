import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/** Markdown renderer styled to match the mockup's chat/content look.
 *  The container is a constrained prose column (65–80ch) with a single
 *  consistent block gap handled by the .react-markdown rules in index.css;
 *  block typography lives here. Tables are styled explicitly: Tailwind
 *  preflight zeroes border-width and padding on every element, so cell
 *  rules and cell padding must be set here (and a bare `border` utility
 *  would paint in currentColor — always pair it with a color). One token
 *  for every cell edge, because preflight forces border-collapse and mixed
 *  colors on adjacent edges collapse unpredictably. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={`select-text react-markdown max-w-[72ch] text-base text-mute leading-body ${className ?? ''}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p>{children}</p>,
          code: ({ children, className }) =>
            className ? (
              <code className={className}>{children}</code>
            ) : (
              <code className="inline-code">{children}</code>
            ),
          pre: ({ children }) => <pre className="code-block">{children}</pre>,
          ul: ({ children }) => <ul className="marker-list">{children}</ul>,
          ol: ({ children }) => <ol className="marker-list">{children}</ol>,
          li: ({ children }) => <li>{children}</li>,
          h1: ({ children }) => <h1 className="text-xl font-semibold text-ink leading-tight">{children}</h1>,
          h2: ({ children }) => <h2 className="text-lg font-semibold text-brownbright leading-tight">{children}</h2>,
          h3: ({ children }) => <h3 className="text-md font-semibold text-ink leading-tight">{children}</h3>,
          h4: ({ children }) => <h4 className="text-base font-medium text-ink leading-snug">{children}</h4>,
          a: ({ children, href }) => (
            <a href={href} className="text-info hover:underline" target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="overflow-x-auto rounded-lg border border-linestrong">
              <table className="w-full text-xs leading-snug">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-surface2 text-ink">{children}</thead>,
          th: ({ children }) => (
            <th className="border border-linestrong text-left align-top">{children}</th>
          ),
          td: ({ children }) => (
            <td className="border border-linestrong align-top">{children}</td>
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
