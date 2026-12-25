/*
 * The made-up sessions of the demo: what a small shop asked its agents in one week.
 *
 * They are ordinary requests, and each answer says only what the steps before it show. One is
 * different on purpose: in "Fix double charges on checkout retry" the agent writes that all tests
 * pass, although a file changed after they ran. That is what the page is for, and its picture has to
 * show it.
 *
 * What stands on a page about these sessions, and in which group of the list they are, is not
 * written here. The product works it out from the events.
 */
import { FILES } from './demo-files.mjs';
import { Recording } from './demo-recording.mjs';

const OPUS = 'claude-opus-5';
const SONNET = 'claude-sonnet-5';
const CODEX = { program: 'codex', model: 'gpt-5.6', app: 'codex_cli_rs' };

/** What Vitest prints at the end. */
const vitest = (files, tests, seconds) => `
 Test Files  ${files} passed (${files})
      Tests  ${tests} passed (${tests})
   Duration  ${seconds}s
`;
const committed = (sha, message, files, added, removed) =>
  `[main ${sha}] ${message}\n ${files} files changed, ${added} insertions(+), ${removed} deletions(-)`;

/** The session that the pictures open, for which `demo-daemon.mjs` answers the address. */
export const MAIN = 'checkout';

const doubleCharges = (is) =>
  is({ slug: MAIN, project: 'checkout', title: 'Fix double charges on checkout retry', app: 'cli' })
    .asks(
      'Some customers are charged twice when checkout retries, and support has to refund by hand. Fix it, and update the docs and the Stripe mock.',
    )
    .searches('charges.create')
    .reads('src/payments/ChargeService.ts')
    .reads('src/checkout/RetryWorker.ts')
    .says(
      'Found it: the checkout request and the retry worker both create a charge for the same order. A lock on the order would be gone by the time the worker runs, so both get one key per order instead.',
    )
    .waits(2)
    .edits('src/payments/ChargeService.ts', FILES.checkout['src/payments/ChargeService.ts'])
    .waits(1)
    .edits('src/checkout/RetryWorker.ts', FILES.checkout['src/checkout/RetryWorker.ts'])
    .runs('Run all tests', 'pnpm vitest run', vitest(46, 118, 6.41))
    .waits(1)
    .edits('docs/payments.md', FILES.checkout['docs/payments.md'])
    .waits(1)
    .edits('src/payments/__mocks__/stripe.ts', FILES.checkout['src/payments/__mocks__/stripe.ts'])
    .runs(
      'Commit the change',
      'git commit -am "Charge each order once"',
      committed('4f2c1ab', 'Charge each order once', 4, 69, 39),
      { seconds: 1 },
    )
    .answers(
      `
Customers were charged twice because checkout and the retry worker each created a charge for the same order. Both now send Stripe the same key for an order, so it is charged once.

**What changed**

- \`src/payments/ChargeService.ts\` sends a key made from the order with every charge and refund.
- \`src/checkout/RetryWorker.ts\` uses that service and no longer calls Stripe itself.
- \`docs/payments.md\` describes how retries work now.
- \`src/payments/__mocks__/stripe.ts\` returns the first charge again when it gets the same key.

**How I checked it**

All tests pass. The change is committed as \`4f2c1ab\`.

**Still open**

This does not refund customers who were already charged twice. Someone has to look for those orders in Stripe.
`,
    )
    .isExplained({
      model: OPUS,
      what: {
        summary: 'Some customers were charged twice when checkout retried a payment.',
        currently: null,
      },
      why: {
        summary: 'Two paths could charge the same order, and neither checked the other.',
        lanes: [
          { title: 'Checkout request', steps: ['Times out, then retries', 'Creates a charge'] },
          { title: 'Retry worker', steps: ['Picks the same order up', 'Creates another charge'] },
        ],
        chain: [
          'Two charges for one order',
          'Stripe accepts both',
          'The card is billed twice',
          'Support refunds it by hand',
        ],
      },
      how: {
        summary: 'One key per order, sent with every charge.',
        root: 'ChargeService.ts',
        steps: [
          'Make a key from the order',
          'Send it with the charge',
          'Stripe returns the first charge',
          'The worker uses the same service',
        ],
      },
      approachChange: null,
    });

const productImages = (is) =>
  is({ slug: 'images', project: 'web', title: 'Move product images to the CDN', app: 'cli' })
    .asks('Serve product images from the CDN instead of the app server.')
    .searches('resolveUrl')
    .reads('src/images/resolveUrl.ts')
    .waits(1)
    .edits('src/images/resolveUrl.ts', FILES.web['src/images/resolveUrl.ts'])
    .edits('src/images/Picture.tsx', FILES.web['src/images/Picture.tsx'])
    .runs(
      'Run all tests',
      'pnpm vitest run',
      `
 ❯ src/images/resolveUrl.test.ts (7 tests | 3 failed) 212ms
   × signs the address of a private image
   × lets a signed address expire after an hour
   × refuses a private image without a signature

 Test Files  1 failed | 37 passed (38)
      Tests  3 failed | 208 passed (211)
   Duration  8.02s
`,
      { code: 1, seconds: 9 },
    )
    .answers(
      `
Product images load from the CDN now, in three widths. Private images do not work yet, so this is not ready to ship.

Three tests in \`src/images/resolveUrl.test.ts\` fail:

- signs the address of a private image
- lets a signed address expire after an hour
- refuses a private image without a signature

The CDN needs its own signing key for private images, and this project has none. I left the tests as they are.
`,
    );

const sessionsTable = (is) =>
  is({
    slug: 'sessions-table',
    project: 'api',
    title: 'Drop the legacy sessions table',
    app: 'cli',
  })
    .asks('The old sessions table is unused now. Remove it.')
    .searches('sessions')
    .reads('migrations/0031_token_table.sql')
    .says('Only old migrations still name the table, so I am writing one that drops it.')
    .adds('migrations/0043_drop_sessions.sql', FILES.api['migrations/0043_drop_sessions.sql'])
    .runs('Run all tests', 'pnpm vitest run', vitest(29, 164, 9.7), { seconds: 11 })
    .asksToRun('Apply the migration to the staging database', 'pnpm db:migrate --env staging');

const coupons = (is) =>
  is({ slug: 'coupons', project: 'checkout', title: 'Add a coupon field to checkout', app: 'cli' })
    .asks('Add a coupon code field to checkout and take the discount off the total.')
    .reads('src/checkout/Totals.ts')
    .reads('src/checkout/CheckoutForm.tsx')
    .waits(2)
    .edits('src/checkout/Totals.ts', [14, 3])
    .edits('src/checkout/CheckoutForm.tsx', [31, 2])
    .adds('src/checkout/Totals.coupon.test.ts', [44, 0])
    .runs('Run all tests', 'pnpm vitest run', vitest(47, 124, 6.8))
    .answers(
      `
Checkout has a coupon field, and a valid code takes the discount off the total. All 124 tests pass, six of them are new.

The discount applies to the products only. Should a coupon cover shipping too?
`,
    );

const settingsTabs = (is) =>
  is({ slug: 'tabs', project: 'web', title: 'Reorder the settings tabs', app: 'claude-vscode' })
    .asks('Put Billing first in the settings and Notifications last.')
    .reads('src/settings/tabs.ts')
    .edits('src/settings/tabs.ts', [4, 4])
    .isStopped();

const productCache = (is) =>
  is({ slug: 'cache', project: 'api', title: 'Cache the product list in Redis', app: 'cli' })
    .asks('The product list query runs on every page. Cache it.')
    .reads('src/catalog/productList.ts')
    .says('Each shop gets its own key, so that one cannot read the list of another.')
    .waits(1)
    .edits('src/catalog/productList.ts', [22, 5])
    .adds('src/catalog/productCache.ts', [38, 0])
    .startsToRun('Run all tests', 'pnpm vitest run');

const searchBox = (is) =>
  is({
    slug: 'search',
    project: 'web',
    title: 'Move the search box to the new field',
    app: 'claude-vscode',
  })
    .asks('Move the search box onto the new input component.')
    .reads('src/search/SearchBox.tsx')
    .edits('src/search/SearchBox.tsx', [17, 11])
    .runs(
      'Run the tests of the search box',
      'pnpm vitest run src/search/SearchBox.test.tsx',
      vitest(1, 9, 1.2),
      { seconds: 2 },
    )
    .reads('src/search/SearchPage.tsx');

const refundNotice = (is) =>
  is({
    slug: 'refund-notice',
    project: 'web',
    title: 'Correct the refund notice in the cart',
    app: 'claude-vscode',
    model: SONNET,
  })
    .asks('Refunds take five working days, but the cart says three. Correct it.')
    .searches('working days')
    .edits('src/cart/notices.ts', FILES.web['src/cart/notices.ts'])
    .answers(
      'The cart now says that a refund takes five working days. It is one line in `src/cart/notices.ts`. I did not run the tests for it.',
    );

const cartTotal = (is) =>
  is({ slug: 'cart-total', project: 'web', title: 'Fix the flaky cart total test', app: 'cli' })
    .asks('The cart total test fails now and then in CI. Find out why and fix it.')
    .reads('src/cart/total.test.ts')
    .reads('src/cart/total.ts')
    .waits(3)
    .edits('src/cart/total.test.ts', [6, 2])
    .runs('Run all tests', 'pnpm vitest run', vitest(38, 205, 7.9), { seconds: 9 })
    .answers(
      `
The test compared two dates that were read a moment apart, so it failed when midnight fell between them. It now uses one fixed date.

I changed only the test. All 205 tests pass.
`,
    );

const loginLimit = (is) =>
  is({ slug: 'login-limit', project: 'api', title: 'Limit login attempts', app: 'cli' })
    .asks(
      'Somebody is trying passwords against the login. Allow ten attempts per hour and address.',
    )
    .reads('src/auth/login.ts')
    .waits(2)
    .adds('src/auth/attempts.ts', [41, 0])
    .edits('src/auth/login.ts', [9, 1])
    .adds('src/auth/attempts.test.ts', [52, 0])
    .runs('Run all tests', 'pnpm vitest run', vitest(29, 164, 9.4), { seconds: 11 })
    .runs('Check the types', 'pnpm tsc --noEmit', '', { seconds: 6 })
    .runs('Stage the new files', 'git add src/auth', '', { seconds: 1 })
    .runs(
      'Commit the change',
      'git commit -m "Limit login attempts per address"',
      committed('c81d02e', 'Limit login attempts per address', 3, 102, 1),
      { seconds: 1 },
    )
    .answers(
      `
After ten failed attempts within an hour, an address gets no further answer from the login until the hour is over. The tests and the type check pass, and the change is committed as \`c81d02e\`.

**Still open**

People behind one shared address, for example in an office, share the ten attempts.
`,
    );

const orderHistory = (is) =>
  is({ slug: 'order-history', project: 'web', title: 'Load the order history in pages', ...CODEX })
    .asks('The order history loads all orders at once. Load 20 at a time.')
    .runs(
      '',
      'rg -n "useOrders" src',
      'src/orders/OrderHistory.tsx:14:  const orders = useOrders();',
    )
    .waits(2)
    .edits('src/orders/useOrders.ts', [27, 8])
    .edits('src/orders/OrderHistory.tsx', [19, 6])
    .runs('', 'pnpm vitest run', vitest(38, 205, 8.3), { seconds: 9 })
    .runs('', 'pnpm eslint src/orders', '', { seconds: 4 })
    .answers(
      `
The order history loads 20 orders and has a button for the next 20.

- \`useOrders\` asks for one page at a time.
- The list keeps its place when more orders arrive.

The tests and the linter pass. I did not try it in a browser.
`,
    );

const unboundedQueries = (is) =>
  is({ slug: 'queries', project: 'api', title: 'Find every query without a limit', app: 'cli' })
    .asks('Some list endpoints read a whole table. Find them and put a limit on each.')
    .says(
      'There are three areas to read. Each one goes to its own agent, and I collect the results.',
    )
    .starts('orders', 'Read the orders endpoints')
    .starts('catalog', 'Read the catalog endpoints')
    .starts('reports', 'Read the report endpoints')
    .reports(
      'orders',
      'Two handlers read the table without a limit: `src/orders/list.ts` and `src/orders/history.ts`. The history reads every order of a shop and cuts the page out of it in memory.',
    )
    .reports('catalog', 'All endpoints of the catalog have a limit already.')
    .reports('reports', 'The reports read whole tables on purpose, once a night.')
    .edits('src/orders/history.ts', [18, 6])
    .edits('src/orders/list.ts', [9, 3])
    .runs('Run all tests', 'pnpm vitest run', vitest(28, 157, 9.1), { seconds: 10 })
    .answers(
      `
Two endpoints read a whole table, both for orders. They return 50 rows at most now, and all 157 tests pass.

| Area | Without a limit | Changed |
| --- | --- | --- |
| Orders | 2 | 2 |
| Catalog | 0 | 0 |
| Reports | 3 | 0 |

The reports read everything on purpose, once a night, so I left them.
`,
    );

const taxLines = (is) =>
  is({
    slug: 'tax-lines',
    project: 'checkout',
    title: 'Show the tax for each product',
    app: 'cli',
    model: SONNET,
  })
    .asks('Business customers need the tax of each product on the order page.')
    .reads('src/orders/OrderLines.tsx')
    .waits(4)
    .edits('src/orders/OrderLines.tsx', [23, 4])
    .edits('src/orders/tax.ts', [16, 0])
    .runs('Run all tests', 'pnpm vitest run', vitest(45, 112, 6.2))
    .answers(
      'Each product on the order page shows its tax rate and the amount. The sum of the lines can differ from the total tax by a cent, because each line is rounded. All 112 tests pass.',
    );

const logout = (is) =>
  is({ slug: 'logout', project: 'web', title: 'Fix logout in a second tab', app: 'cli' })
    .asks('After logging out, a second tab still shows the account. Fix it.')
    .reads('src/auth/session.ts')
    .edits('src/auth/session.ts', [21, 7])
    .runs(
      'Run all tests',
      'pnpm vitest run',
      `
   × keeps the cart after logout

 Test Files  1 failed | 37 passed (38)
      Tests  1 failed | 203 passed (204)
   Duration  7.7s
`,
      { code: 1, seconds: 9 },
    )
    .waits(1)
    .edits('src/auth/session.ts', [5, 2])
    .runs('Run all tests again', 'pnpm vitest run', vitest(38, 204, 7.6), { seconds: 9 })
    .answers(
      'A logout now reaches all open tabs of the shop, and each one goes to the login page. The first version also emptied the cart, which a test caught. The cart stays now, and all 204 tests pass.',
    );

const invoiceNumbers = (is) =>
  is({
    slug: 'invoices',
    project: 'api',
    title: 'Give each shop its own invoice numbers',
    app: 'cli',
  })
    .asks(
      'Invoice numbers collide when two shops bill at the same time. Give each shop its own numbers.',
    )
    .reads('src/invoices/number.ts')
    .waits(2)
    .edits('src/invoices/number.ts', [34, 12])
    .runs('Run all tests', 'pnpm vitest run', vitest(28, 151, 8.8), { seconds: 10 })
    .runs(
      'Commit the change',
      'git commit -am "Number invoices per shop"',
      '[main 7ae9930] Number invoices per shop\n 1 file changed, 34 insertions(+), 12 deletions(-)',
      { seconds: 1 },
    )
    .answers(
      'Each shop counts its own invoices now. All 151 tests pass, and it is committed as `7ae9930`.',
    )
    .waits(14)
    .asks('What happens to the invoices that exist already?')
    .reads('migrations/0040_invoices.sql')
    .answers(
      'They keep their numbers. A shop goes on after its highest number, so no number is given twice.',
    )
    .waits(6)
    .asks('Good. Add a test for two invoices at the same moment.')
    .edits('src/invoices/number.test.ts', [28, 0])
    .runs('Run all tests', 'pnpm vitest run', vitest(28, 152, 8.9), { seconds: 10 })
    .runs(
      'Commit the test',
      'git commit -am "Test two invoices at the same moment"',
      '[main 1d5c6f4] Test two invoices at the same moment\n 1 file changed, 28 insertions(+)',
      { seconds: 1 },
    )
    .answers(
      'The new test creates 50 invoices for one shop at once and checks that all numbers differ. All 152 tests pass, and it is committed as `1d5c6f4`.',
    );

const keyboardMenu = (is) =>
  is({ slug: 'menu', project: 'web', title: 'Make the menu work with the keyboard', ...CODEX })
    .asks('The main menu cannot be opened with the keyboard. Fix that.')
    .runs('', 'sed -n 1,120p src/nav/Menu.tsx', '')
    .waits(3)
    .edits('src/nav/Menu.tsx', [29, 13])
    .edits('src/nav/Menu.test.tsx', [33, 0])
    .runs('', 'pnpm vitest run', vitest(38, 203, 8.1), { seconds: 9 })
    .answers(
      'The menu opens with Enter, the arrow keys move through it, and Esc closes it. Four new tests cover this, and all 203 tests pass.',
    );

const refundsExplained = (is) =>
  is({
    slug: 'refund-booking',
    project: 'api',
    title: 'How refunds are booked',
    app: 'cli',
    model: SONNET,
  })
    .asks('How is a refund booked? I need it for the accountant.')
    .searches('refund')
    .reads('src/ledger/refunds.ts')
    .reads('src/ledger/accounts.ts')
    .answers(
      `
A refund never changes the first booking. It adds a second one in the opposite direction:

1. The amount leaves the revenue account.
2. The tax leaves the tax account, at the rate of the first invoice.
3. The sum goes to the account of the payment provider.

A partial refund does the same with a part of the amount. I changed nothing.
`,
    );

const utcTimes = (is) =>
  is({ slug: 'utc', project: 'checkout', title: 'Store all times in UTC', app: 'cli' })
    .asks('Orders placed around midnight show up on the wrong day. Store all times in UTC.')
    .searches('new Date(')
    .waits(5)
    .edits('src/orders/store.ts', [12, 9])
    .edits('src/orders/report.ts', [8, 5])
    .adds('src/orders/report.test.ts', [37, 0])
    .runs('Run all tests', 'pnpm vitest run', vitest(45, 109, 6.1))
    .runs('Check the types', 'pnpm tsc --noEmit', '', { seconds: 5 })
    .answers(
      'Orders are stored in UTC, and the daily report uses the time zone of the shop. All 109 tests and the type check pass. Orders from before this change keep their old times.',
    );

const dependencies = (is) =>
  is({
    slug: 'dependencies',
    project: 'web',
    title: 'Update the dependencies',
    app: 'cli',
    model: SONNET,
  })
    .asks('Update the dependencies, but no major versions.')
    .runs('See what is out of date', 'pnpm outdated', '', { seconds: 4 })
    .edits('package.json', [11, 11])
    .waits(1)
    .runs('Run all tests', 'pnpm vitest run', vitest(37, 199, 7.8), { seconds: 9 })
    .runs('Build the app', 'pnpm build', '✓ built in 5.31s', { seconds: 7 })
    .answers(
      'Eleven packages are up to date within their major version. All 199 tests pass, and the app builds. Three packages have a new major version, which I left out as you asked.',
    );

const invoicePdf = (is) =>
  is({
    slug: 'invoice-pdf',
    project: 'api',
    title: 'Create invoice PDFs in the background',
    app: 'cli',
  })
    .asks('Creating the invoice PDF blocks the request for seconds. Do it in the background.')
    .reads('src/invoices/pdf.ts')
    .waits(6)
    .edits('src/invoices/pdf.ts', [13, 28])
    .adds('src/jobs/invoicePdf.ts', [47, 0])
    .runs('Run all tests', 'pnpm vitest run', vitest(27, 148, 8.5), { seconds: 10 })
    .answers(
      'The request now only puts the invoice into the queue, and a worker creates the PDF. All 148 tests pass. The worker has to be started on the server once, with `pnpm jobs`.',
    );

const DAY = 24 * 60;
/** Every session, and so many minutes before the present in which it began. */
const SESSIONS = [
  [doubleCharges, 21],
  [productImages, 34],
  [sessionsTable, 9],
  [coupons, 58],
  [settingsTabs, 73],
  [productCache, 4],
  [searchBox, 2],
  [refundNotice, 196],
  [cartTotal, 331],
  [loginLimit, 422],
  [orderHistory, DAY + 47],
  [unboundedQueries, DAY + 128],
  [taxLines, DAY + 285],
  [logout, DAY + 402],
  [invoiceNumbers, 2 * DAY + 96],
  [keyboardMenu, 2 * DAY + 310],
  [refundsExplained, 2 * DAY + 388],
  [utcTimes, 3 * DAY + 64],
  [dependencies, 3 * DAY + 351],
  [invoicePdf, 6 * DAY + 145],
];

/** `now`: the present of the demo, in milliseconds. */
export const demoSessions = (now) =>
  SESSIONS.map(([session, minutes]) =>
    session((about) => new Recording({ model: OPUS, start: now - minutes * 60_000, ...about })),
  );
