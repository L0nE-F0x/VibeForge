import { memo, useMemo } from "react";
import { call } from "../api.js";
import { proseBlocks, proseSpans, type ProseBlock } from "../prose.js";

function Spans({ text }: { text: string }) {
  return (
    <>
      {proseSpans(text).map((span, index) =>
        span.kind === "code" ? (
          <code key={index}>{span.text}</code>
        ) : span.kind === "bold" ? (
          <strong key={index}>{span.text}</strong>
        ) : span.kind === "link" ? (
          <button key={index} type="button" className="prose-link" title={span.href} onClick={() => void call("app.openExternal", span.href)}>
            {span.text}
          </button>
        ) : (
          span.text
        ),
      )}
    </>
  );
}

function Block({ block }: { block: ProseBlock }) {
  if (block.kind === "head") return <div className={`prose-head${block.level > 2 ? " small" : ""}`}><Spans text={block.text} /></div>;
  if (block.kind === "code") return <pre>{block.text}</pre>;
  if (block.kind === "rule") return <hr />;
  if (block.kind === "quote") return <blockquote><Spans text={block.text} /></blockquote>;
  if (block.kind === "table")
    return (
      <div className="prose-table">
        <table>
          <thead>
            <tr>
              {block.head.map((cell, index) => (
                <th key={index}><Spans text={cell} /></th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, at) => (
              <tr key={at}>
                {row.map((cell, index) => (
                  <td key={index}><Spans text={cell} /></td>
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
            <span className="prose-item"><Spans text={item.text} /></span>
          </li>
        ))}
      </ul>
    );
  return <p><Spans text={block.text} /></p>;
}

/** A CLI's answer, its Markdown drawn as text to read (see prose.ts). */
export const Prose = memo(function Prose({ text }: { text: string }) {
  const blocks = useMemo(() => proseBlocks(text), [text]);
  return (
    <div className="prose selectable">
      {blocks.map((block, index) => (
        <Block key={index} block={block} />
      ))}
    </div>
  );
});
