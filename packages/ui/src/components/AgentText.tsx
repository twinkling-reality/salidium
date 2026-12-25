import { lastExchange, type SessionView } from '@salidium/core';
import type { ReactNode } from 'react';
import { type TextBlock, textBlocks, textParts, withVisibleTurns } from '../lib/agentText.ts';
import { cleanSessionTitle, timeOfDay } from '../lib/format.ts';

type Item = Extract<TextBlock, { kind: 'item' }>;

/** What a block holds never changes while it is on the page, so its place names it. */
const keyed = <T,>(list: readonly T[], show: (one: T, key: string) => ReactNode) =>
  list.map((one, at) => show(one, String(at)));

function Words({ text }: { text: string }) {
  return keyed(textParts(text), (part, key) => {
    if (part.kind === 'code') return <code key={key}>{part.text}</code>;
    if (part.kind === 'bold')
      return (
        <strong key={key}>
          <Words text={part.text} />
        </strong>
      );
    // The address stands in the text and opens nothing: an agent wrote it.
    if (part.kind === 'link')
      return (
        <span key={key}>
          <Words text={part.text} />
          {part.to !== part.text && ` (${part.to})`}
        </span>
      );
    return part.text;
  });
}

function Block({ block }: { block: Exclude<TextBlock, Item> }) {
  switch (block.kind) {
    case 'heading':
      return (
        <h3>
          <Words text={block.text} />
        </h3>
      );
    case 'code':
      return (
        <>
          {block.name && (
            <p>
              <code>{block.name}</code>
            </p>
          )}
          <pre>{block.text}</pre>
        </>
      );
    case 'rule':
      return <hr />;
    case 'quote':
      return (
        <blockquote>
          <Words text={block.text} />
        </blockquote>
      );
    case 'table':
      return (
        <div className="agent-text-wide">
          <table>
            {block.head && (
              <thead>
                <tr>
                  {keyed(block.head, (cell, key) => (
                    <th key={key}>
                      <Words text={cell} />
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {keyed(block.rows, (row, line) => (
                <tr key={line}>
                  {keyed(row, (cell, key) => (
                    <td key={key}>
                      <Words text={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'text':
      return (
        <p>
          <Words text={block.text} />
        </p>
      );
  }
}

/** The words of an agent, whole, with its headings, lists, tables and code set as such. */
export function AgentText({ text }: { text: string }) {
  const groups: Array<Item[] | Exclude<TextBlock, Item>> = [];
  for (const block of textBlocks(withVisibleTurns(text))) {
    const last = groups.at(-1);
    if (block.kind !== 'item') groups.push(block);
    else if (Array.isArray(last)) last.push(block);
    else groups.push([block]);
  }
  return (
    <div className="agent-text">
      {keyed(groups, (group, key) =>
        Array.isArray(group) ? (
          <ul key={key}>
            {keyed(group, (item, at) => (
              <li key={at} data-depth={item.depth || undefined}>
                <span className="agent-text-mark">{/\d/.test(item.mark) ? item.mark : '•'}</span>
                <span>
                  <Words text={item.text} />
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <Block key={key} block={group} />
        ),
      )}
    </div>
  );
}

/** What the person asked for last and what the agent answered last, in their own words, as recorded. */
export function LastExchange({ view }: { view: SessionView }) {
  const { request, answer } = lastExchange(view);
  const { whatNow } = view.report;
  const open = request !== undefined && (!answer || answer.earlier);
  const time = (at: string | undefined) =>
    at && <span className="exchange-time mono num">{timeOfDay(at)}</span>;
  return (
    <>
      {request && (
        <section className="exchange is-request" aria-label="Last request">
          <h2 className="exchange-label">Last request {time(request.at)}</h2>
          <p className="exchange-request">{withVisibleTurns(request.text)}</p>
        </section>
      )}
      {open && (
        <p className="exchange-open">
          No answer to this request is recorded{view.strip.status === 'working' ? ' yet' : ''}.
        </p>
      )}
      {open && whatNow?.author === 'agent' && (
        <p className="ev-brief-now">
          <span className="ev-brief-now-label">Latest update</span>
          <span>{withVisibleTurns(cleanSessionTitle(whatNow.text))}</span>
        </p>
      )}
      {answer && (
        <section className="exchange" aria-label="Last answer">
          <h2 className="exchange-label">
            {answer.earlier ? 'Answer to an earlier request' : 'Last answer'} {time(answer.at)}
          </h2>
          <AgentText text={answer.text} />
        </section>
      )}
    </>
  );
}
