import '../../styles/drawing.css';
import { type CSSProperties, type ReactNode, useState } from 'react';
import { providerLabel } from '../../lib/providerLabel.ts';
import type { AgentId, Kept } from './steps.tsx';

/* What a choice does, drawn beside it on 800 by 640. `su-spot` is where the mark of the program goes. */

const WORK: Record<AgentId, readonly [title: string, command: string]> = {
  'claude-code': ['Drop the legacy sessions table', 'psql shop -f drop_sessions.sql'],
  codex: ['Load the order history in pages', 'npm install keyset-pages'],
};

const WIRES = {
  one: ['M420 320 H292'],
  two: ['M420 176C350 176 360 292 292 292', 'M420 464C350 464 360 350 292 350'],
};

/** Each agent in its terminal, and whether Salidium hears when one asks. */
export function AgentsScene({
  agents,
  told,
}: {
  agents: readonly AgentId[];
  told: readonly AgentId[];
}) {
  const isOne = agents.length === 1;
  const wires = WIRES[isOne ? 'one' : 'two'];
  const of = (id: AgentId) => (told.includes(id) ? 'is-told' : undefined);
  return (
    <div className={isOne ? 'su-agents is-one' : 'su-agents'}>
      <svg className="su-wire" viewBox="0 0 800 640" aria-hidden="true" focusable="false">
        {agents.map((id, at) => (
          <g key={id} className={of(id)}>
            <path d={wires[at]} />
            <path className="go" d={wires[at]} />
            <path className="tell" d={wires[at]} />
          </g>
        ))}
      </svg>
      <i className="su-spot" />
      <ul className="su-got su-sheet">
        {agents.map((id) => (
          <li key={id} className={of(id)}>
            <b>{WORK[id][0]}</b>
            <span>
              <s>Working</s>
              <em>Asks for permission</em>
            </span>
          </li>
        ))}
      </ul>
      {agents.map((id) => (
        <div key={id} className="su-term su-sheet">
          <h3>{providerLabel(id)}</h3>
          <p>{WORK[id][0]}</p>
          <p>{WORK[id][1]}</p>
          <p className="ask">
            Run this command? <b>Yes</b> No
          </p>
        </div>
      ))}
    </div>
  );
}

/** What the Mac in the scene goes through, and how long each part stays. */
export const PHASES = [
  ['open', 1500],
  ['closed', 2300],
  ['off', 900],
  ['back', 2800],
] as const;
export type Phase = (typeof PHASES)[number][0];

/** A computer: the window closes, the agent works on, and the computer starts again. */
export function BackgroundScene({
  phase,
  atLogin,
  command,
  children,
}: {
  phase: Phase;
  atLogin: boolean;
  command: string;
  /** The window of the program */
  children: ReactNode;
}) {
  const isThere = phase === 'closed' || (phase === 'back' && atLogin);
  const [now] = useState(() => new Date());
  return (
    <div className="su-mac" data-phase={phase}>
      <div className="su-bar">
        <i className="su-spot" />
        <span>
          {now.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}
        </span>
        <span>{now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>
      </div>
      <div className={`su-term su-sheet ${phase === 'off' || phase === 'back' ? 'is-away' : ''}`}>
        <h3>Claude Code</h3>
        <p>Fix double charges on checkout retry</p>
        <p className="late">Edit ChargeService.ts</p>
        <p className="late">Edit RetryWorker.ts</p>
        <p className="late">118 tests passed</p>
      </div>
      <div className={`su-term su-sheet ${phase === 'back' && !atLogin ? '' : 'is-away'}`}>
        <p>
          {command}
          <i className="caret" />
        </p>
      </div>
      {children}
      <p className={isThere ? 'su-tell is-there' : 'su-tell'}>Recording</p>
      <div className="su-dark" />
    </div>
  );
}

const SESSIONS = [
  'Fix double charges on checkout retry',
  'Move product images to the CDN',
  'Add a coupon field to checkout',
  'Reorder the settings tabs',
  'Cache the product list in Redis',
  'Move the search box to the new field',
  'Correct the refund notice in the cart',
  'Fix the flaky cart total test',
  'Limit login attempts',
  'Load the order history in pages',
  'Find every query without a limit',
  'Show the tax for each product',
  'Fix logout in a second tab',
  'Send invoices by mail',
  'Close the menu with Escape',
  'Book refunds on the same day',
  'Store all times in UTC',
  'Update the build tools',
  'Print invoices as PDF',
  'Sort orders by date',
  'Warn before a cart expires',
  'Retry failed webhooks',
  'Name the test database',
  'Translate the receipts',
  'Draw the new logo',
  'Start the repository',
];

/** How many of the sheets are so old, and where the word for it stands. */
const AGES = [
  ['Today', 0, 0],
  ['30 Days', 30, 4],
  ['90 Days', 90, 10],
  ['1 Year', 365, 19],
] as const;
const depthOf = (kept: Kept) =>
  kept === 'forever'
    ? SESSIONS.length
    : (AGES.find(([, days]) => days === kept)?.[2] ?? SESSIONS.length);

/** Every sheet is one session, the oldest at the far end. */
export function HistoryScene({ kept }: { kept: Kept }) {
  const depth = depthOf(kept);
  return (
    <div className="su-deep">
      {SESSIONS.map((title, at) => (
        <div
          key={title}
          className={at < depth ? 'su-page' : 'su-page is-gone'}
          style={{ '--i': at } as CSSProperties}
        >
          <b>{title}</b>
          {at === 0 && (
            <>
              <i className="su-spot" />
              <p>
                Customers were charged twice because checkout and the retry worker each created a
                charge for the same order.
              </p>
              <ul>
                <li>ChargeService sends a key made from the order.</li>
                <li>RetryWorker uses that service.</li>
                <li>118 tests passed.</li>
              </ul>
            </>
          )}
        </div>
      ))}
      {AGES.map(([word, days, at]) => (
        <time
          key={word}
          className={days === kept ? 'is-end' : kept !== 'forever' && days > kept ? 'is-gone' : ''}
          style={{ '--i': Math.max(0, at - 1) } as CSSProperties}
        >
          {word}
        </time>
      ))}
    </div>
  );
}

const Part = ({ isHow, cells }: { isHow?: boolean; cells: readonly string[] }) => (
  <section className={isHow ? 'dg-part is-how' : 'dg-part'}>
    <h2>{isHow ? 'How' : 'Why'}</h2>
    <ol className="dg-cells is-then">
      {cells.map((cell) => (
        <li key={cell}>{cell}</li>
      ))}
    </ol>
  </section>
);

const Added = ({ isOpen, children }: { isOpen: boolean; children: ReactNode }) => (
  <div className={isOpen ? 'su-more is-open' : 'su-more'}>
    <div>{children}</div>
  </div>
);

/** The page of a session, and what a model adds to it. */
export const ExplainScene = ({ cadence }: { cadence: 'off' | 'session' | 'turn' }) => (
  <div className="su-read su-sheet">
    <i className="su-spot" />
    <h3>Fix double charges on checkout retry</h3>
    <Added isOpen={cadence !== 'off'}>
      <Part cells={['Checkout and the retry worker each made a charge', 'Customers paid twice']} />
      <Part isHow cells={['One key made from the order', 'Stripe charges it once']} />
    </Added>
    <p>
      Customers were charged twice because checkout and the retry worker each created a charge for
      the same order. Both now send Stripe the same key, so it is charged once.
    </p>
    <p className="ask">Does a refund use the key too?</p>
    <Added isOpen={cadence === 'turn'}>
      <Part isHow cells={['Refunds go through the same service', 'They send the same key']} />
    </Added>
    <p>Yes. Refunds go through the same service, so a second try does not pay back twice.</p>
  </div>
);
