import { memo, useMemo } from "react";
import { call } from "../api.js";
import { proseBlocks, proseSpans, type ProseBlock } from "../prose.js";

function Spans({ text, onLink }: { text: string; onLink?: (url: string) => void }) {
  return (
    <>
      {proseSpans(text).map((span, index) =>
        span.kind === "code" ? (
          <code key={index}>{span.text}</code>
        ) : span.kind === "bold" ? (
          <strong key={index}>{span.text}</strong>
        ) : span.kind === "link" ? (
          <button
            key={index}
            type="button"
            className="prose-link"
            title={span.href}
            onClick={() => (onLink ? onLink(span.href) : void call("app.openExternal", span.href))}
          >
            {span.text}
          </button>
        ) : (
          span.text
        ),
      )}
    </>
  );
}

function Block({ block, onLink }: { block: ProseBlock; onLink?: (url: string) => void }) {
  if (block.kind === "head") return <div className={`prose-head${block.level > 2 ? " small" : ""}`}><Spans text={block.text} onLink={onLink} /></div>;
  if (block.kind === "code") return <pre>{block.text}</pre>;
  if (block.kind === "rule") return <hr />;
  if (block.kind === "quote") return <blockquote><Spans text={block.text} onLink={onLink} /></blockquote>;
  if (block.kind === "table")
    return (
      <div className="prose-table">
        <table>
          <thead>
            <tr>
              {block.head.map((cell, index) => (
                <th key={index}><Spans text={cell} onLink={onLink} /></th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, at) => (
              <tr key={at}>
                {row.map((cell, index) => (
                  <td key={index}><Spans text={cell} onLink={onLink} /></td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  if (block.kind === "list")
    return (
      <ul>
        {block.items.map((item, index) => (
          <li key={index} style={item.depth ? { marginLeft: item.depth * 18 } : undefined}>
            <span className={item.n || item.done !== undefined ? "prose-n" : "prose-dot"} aria-hidden>
              {item.done !== undefined ? (item.done ? "☑" : "☐") : item.n ? `${item.n}.` : ""}
            </span>
            <span className="prose-item"><Spans text={item.text} onLink={onLink} /></span>
          </li>
        ))}
      </ul>
    );
  return <p><Spans text={block.text} onLink={onLink} /></p>;
}

/** A CLI's answer, its Markdown drawn as text to read (see prose.ts). */
export const Prose = memo(function Prose({ text, onLink }: { text: string; onLink?: (url: string) => void }) {
  const blocks = useMemo(() => proseBlocks(text), [text]);
  return (
    <div className="prose selectable">
      {blocks.map((block, index) => (
        <Block key={index} block={block} onLink={onLink} />
      ))}
    </div>
  );
});
