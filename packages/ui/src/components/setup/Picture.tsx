import '../../styles/page.css';
import '../../styles/list.css';
import '../../styles/record.css';
import type { ReactNode } from 'react';
import { Icon } from '../Icon.tsx';

/* The program with made-up work in it. Nobody hears or presses it, so nothing in it acts. */

type Row = readonly [title: string, when?: string, why?: string, isBad?: 'bad'];

const NEEDED: readonly Row[] = [
  ['Fix double charges on checkout retry', '13m', '2 files changed after the tests'],
  ['Move product images to the CDN', '31m', '3 tests failed', 'bad'],
  ['Add a coupon field to checkout', '54m', '“Should a coupon cover shipping too?”'],
  ['Reorder the settings tabs', '1h', 'You stopped it'],
];

const PROJECTS: ReadonlyArray<readonly [name: string, rows: readonly Row[]]> = [
  [
    'web',
    [
      ['Move the search box to the new field'],
      ['Correct the refund notice in the cart', '3h'],
      ['Fix the flaky cart total test', '5h'],
      ['Load the order history in pages', '1d'],
      ['Fix logout in a second tab', '1d'],
    ],
  ],
  [
    'api',
    [
      ['Cache the product list in Redis'],
      ['Limit login attempts', '6h'],
      ['Find every query without a limit', '1d'],
    ],
  ],
  ['checkout', [['Show the tax for each product', '1d']]],
];

const CHANGED: ReadonlyArray<readonly [at: string, name: string, size?: string, how?: string]> = [
  ['13:06', 'ChargeService.ts', '+42 −12'],
  ['13:07', 'RetryWorker.ts', '+3 −19'],
  ['13:07', '118 tests passed', undefined, 'is-check'],
  ['13:08', 'payments.md', '+18 −2', 'is-late'],
  ['13:10', '__mocks__/stripe.ts', '+6 −6', 'is-late'],
  ['13:10', 'Committed'],
];

const POINTS: ReadonlyArray<readonly [file: string, what: string]> = [
  [
    'src/payments/ChargeService.ts',
    'sends a key made from the order with every charge and refund.',
  ],
  ['src/checkout/RetryWorker.ts', 'uses that service and no longer calls Stripe itself.'],
  ['docs/payments.md', 'describes how retries work now.'],
];

function Group({ name, rows, needs }: { name: string; rows: readonly Row[]; needs?: boolean }) {
  return (
    <section className="sp-group">
      <h2>
        <span className="sp-group-title">{name}</span>
      </h2>
      <ul>
        {rows.map(([title, when, why, isBad], at) => (
          <li className={needs ? 'sp-row sp-needs' : 'sp-row'} key={title}>
            {/* biome-ignore lint/a11y/useValidAnchor: the picture of a link, which nobody can reach. */}
            <a aria-current={(needs && at === 0) || undefined}>
              <span className="sp-row-title">{title}</span>
              {when ? <span className="sp-row-time">{when}</span> : <span className="sp-works" />}
              {why && <span className={isBad ? 'sp-row-why is-bad' : 'sp-row-why'}>{why}</span>}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

const IconOf = ({ children }: { children: ReactNode }) => (
  <span className="sp-icon">{children}</span>
);

const List = () => (
  <div className="sp-nav sp-beside">
    <div className="sp-top sp-bar">
      <span className="sp-logo">Salidium</span>
      <IconOf>
        <Icon name="panel" />
      </IconOf>
      <IconOf>
        <Icon name="settings" />
      </IconOf>
    </div>
    <div className="sp-find">
      <Icon name="search" />
      <input placeholder="Search" disabled />
    </div>
    <div className="sp-beside-scroll">
      <div className="sp-rows">
        <Group name="Needs You" rows={NEEDED} needs />
        {PROJECTS.map(([name, rows]) => (
          <Group key={name} name={name} rows={rows} />
        ))}
      </div>
    </div>
  </div>
);

const Words = () => (
  <div className="sp-pane">
    <div className="sp-main sp-session session-content">
      <div className="sp-read">
        <div className="sp-hero">
          {/* The mark of the setup lies here. */}
          <i className="sp-hero-mark su-spot" />
          <p className="sp-hero-title">Fix double charges on checkout retry</p>
          <p className="sp-where">
            <span className="su-folder">
              <Icon name="map" /> checkout
            </span>
            <span>Claude Code</span>
            <span>13:03 to 13:10</span>
          </p>
        </div>
        <div className="sp-asked">
          <p className="sp-request">
            Some customers are charged twice when checkout retries, and support has to refund by
            hand. Fix it, and update the docs and the Stripe mock.
          </p>
        </div>
        <div className="sp-review-answer">
          <div className="sp-part">
            <p>
              Customers were charged twice because checkout and the retry worker each created a
              charge for the same order. Both now send Stripe the same key for an order, so it is
              charged once.
            </p>
          </div>
          <div className="sp-part">
            <h3>What changed</h3>
            <ul>
              {POINTS.map(([file, what]) => (
                <li key={file}>
                  <div className="sp-point">
                    <span className="sp-mark" />
                    <p>
                      <span className="sp-name">{file}</span> {what}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
          <div className="sp-part">
            <h3>Still open</h3>
            <p>
              This does not refund customers who were already charged twice. Someone has to look for
              those orders in Stripe.
            </p>
          </div>
        </div>
      </div>
    </div>
  </div>
);

const FINDING = '2 files changed after the tests passed.';

const Recorded = ({ isSlim }: { isSlim: boolean }) => (
  <div className="sp-recorded sp-record sp-facts">
    <div className="sp-top sp-bar sp-record-top">
      {isSlim && (
        <>
          <IconOf>
            <Icon name="panel" />
          </IconOf>
          <span className="sp-finding sp-finding-press">
            <span>{FINDING}</span>
            <Icon name="down" />
          </span>
        </>
      )}
      <IconOf>
        <Icon name="more" />
      </IconOf>
    </div>
    {!isSlim && (
      <div className="sp-track">
        <div className="sp-track-in">
          <p className="sp-finding">{FINDING}</p>
          {CHANGED.map(([at, name, size, how]) => (
            <div className={how ? `sp-ln ${how}` : 'sp-ln'} key={name}>
              <span className="sp-ln-time">{at}</span> <span className="sp-ln-name">{name}</span>{' '}
              {size && <span className="sp-ln-size">{size}</span>}
            </div>
          ))}
        </div>
      </div>
    )}
  </div>
);

/** A session as it stands in the program. `isSlim`: as in a narrow window. */
export const Picture = ({ isSlim }: { isSlim: boolean }) => (
  <div className="sp-shell">
    {isSlim ? <Recorded isSlim /> : <List />}
    <Words />
    {!isSlim && <Recorded isSlim={false} />}
  </div>
);
