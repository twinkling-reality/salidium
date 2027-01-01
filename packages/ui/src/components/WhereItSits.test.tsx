import { type ExecutionLinks, ExecutionLinksSchema, type FileLink } from '@salidium/project-map';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/client.ts';
import { useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { NAMES } from './names.ts';
import { RepoAccessCard, shellWord } from './RepoAccessCard.tsx';
import { AroundPages } from './session/parts.tsx';
import {
  REFETCH_INTERVAL_MS,
  REFETCH_SETTLE_MS,
  refetchDelay,
  WhereItSits,
} from './WhereItSits.tsx';
import { WhereItSitsPanel } from './WhereItSitsPanel.tsx';

const REPO = '/work/acme';
const OTHER = '/work/other repo';
const END = '2'.repeat(40);

const core = {
  id: 'module:package.json:packages/core',
  name: '@acme/core',
  manifest: 'packages/core/package.json',
  ecosystem: 'npm' as const,
};
const app = {
  id: 'module:package.json:packages/app',
  name: '@acme/app',
  manifest: 'packages/app/package.json',
  ecosystem: 'npm' as const,
};
const edge = (n: number) => `e:${String(n).padStart(16, '0')}`;

function unplaced(path: string, status: FileLink['status'], repository: string | null = null) {
  return {
    path,
    status,
    repository,
    worktree: repository,
    relativePath: repository ? path.slice(repository.length + 1) : null,
    node: null,
    role: null,
    modules: [],
    neighbours: [],
    neighboursTotal: 0,
    neighboursTruncated: false,
  };
}

function sample(): ExecutionLinks {
  return ExecutionLinksSchema.parse({
    format: 'salidium.execution-links',
    version: 0,
    experimental: true,
    generatedAt: '2026-10-02T12:00:00.000Z',
    sessionId: 'claude-code:s1',
    anchors: {
      atStart: null,
      atLatestTurnEnd: {
        root: REPO,
        repository: REPO,
        head: END,
        branch: 'main',
        at: '2026-10-02T11:00:00.000Z',
        provenance: 'observed',
      },
    },
    repositories: [
      {
        root: REPO,
        worktrees: [REPO],
        status: 'mapped',
        commit: { id: END, chosen: 'latest-turn-end', provenance: 'observed' },
        unavailable: null,
        commitTime: '2026-10-01T00:00:00.000Z',
        mapComplete: true,
      },
      {
        root: OTHER,
        worktrees: [OTHER],
        status: 'not-opted-in',
        commit: null,
        unavailable: null,
        commitTime: null,
        mapComplete: null,
      },
    ],
    files: [
      {
        path: `${REPO}/packages/core/src/pay.ts`,
        status: 'linked',
        repository: REPO,
        worktree: '/work/acme-lane',
        relativePath: 'packages/core/src/pay.ts',
        node: 'file:packages/core/src/pay.ts',
        role: null,
        modules: [
          { module: core, kind: 'contains', provenance: 'observed', rule: 'nearest package.json' },
        ],
        neighbours: [
          ...(
            [
              ['imports', 'packages/core/src/money.ts', 'probe', false],
              ['imported-by', 'packages/app/src/checkout.ts', 'exports:development', false],
              ['imported-by', 'packages/core/src/pay.test.ts', 'ts-extension', true],
            ] as const
          ).map(([direction, path, rule, changed], i) => ({
            direction,
            edge: edge(i),
            kind: 'imports' as const,
            provenance: 'observed' as const,
            rule,
            node: `file:${path}`,
            nodeKind: 'file' as const,
            path,
            name: null,
            role: path.includes('.test.')
              ? {
                  value: 'test' as const,
                  provenance: 'inferred' as const,
                  rule: 'name matches *.test.* or *.spec.*',
                }
              : null,
            changed,
            evidence: [{ path: 'packages/core/src/pay.ts', line: 3 }],
          })),
          {
            direction: 'imports',
            edge: edge(9),
            kind: 'imports',
            provenance: 'observed',
            rule: 'external',
            node: 'package:zod',
            nodeKind: 'external-package',
            path: null,
            name: 'zod',
            role: null,
            changed: false,
            evidence: [],
          },
        ],
        neighboursTotal: 4,
        neighboursTruncated: false,
      },
      unplaced(`${REPO}/packages/core/src/fresh.ts`, 'not-in-map', REPO),
      unplaced(`${OTHER}/index.ts`, 'repository-not-mapped', OTHER),
      unplaced('/tmp/scratch/notes.md', 'outside-repository'),
      unplaced('/work/old/thing.ts', 'repository-unknown'),
    ],
    filesTotal: 5,
    filesOmitted: 0,
    mapElementsWithheld: 0,
    modules: [
      {
        repository: REPO,
        module: core,
        changedFiles: ['packages/core/src/pay.ts'],
        dependents: [
          {
            module: app,
            edge: edge(20),
            provenance: 'observed',
            rule: 'package.json dependency on a package in this tree',
          },
        ],
        dependentsTotal: 1,
        dependentsTruncated: false,
      },
    ],
    modulesTruncated: false,
  });
}

/** Where the parts of the page stand. The map asks nothing of it but the word after a copy. */
const inPages = (part: ReactElement) => (
  <AroundPages
    value={{ client: undefined as never, to: () => '#/', at: () => undefined, tell: () => {} }}
  >
    {part}
  </AroundPages>
);

const render = (links: ExecutionLinks) =>
  renderToStaticMarkup(inPages(<WhereItSits links={links} again={() => {}} allow={() => {}} />));

/** Text only, so assertions read the words a person reads. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ');

describe('WhereItSits', () => {
  it('places each changed file in its module at the commit that was read', () => {
    const out = text(render(sample()));
    expect(out).toContain(`acme /work Read at commit ${END.slice(0, 7)}`);
    expect(out).toContain('where the last answer ended');
    expect(out).toContain('@acme/core packages/ core/ package.json');
    expect(out).toContain('pay.ts packages/core/src');
    expect(out).toContain('In the worktree /work/acme-lane');
  });

  it('shows every link of a file, by what it was followed, and that a file is probably a test', () => {
    const out = text(render(sample()));
    expect(out).toContain('imports 1 file, imported by 2 files');
    expect(out).toContain('Imports money.ts packages/core/src line 3, by its shortened path');
    expect(out).toContain(
      'Imported By checkout.ts packages/app/src line 3, by the exports in package.json',
    );
    expect(out).toContain(
      'pay.test.ts packages/core/src also changed, probably a test, line 3, by its JavaScript path',
    );
    expect(out).toContain('Packages: zod');
  });

  it('says of a file without a link only that none was found, since not every import is followed', () => {
    const links = sample();
    const [first, ...rest] = links.files;
    if (!first) throw new Error('fixture');
    const packages = first.neighbours.filter((one) => one.nodeKind === 'external-package');
    expect(packages).toHaveLength(1);
    for (const neighbours of [[], packages]) {
      const file = { ...first, neighbours, neighboursTotal: neighbours.length };
      const out = text(render({ ...links, files: [file, ...rest] }));
      expect(out).toContain('pay.ts packages/core/src no links to other files found');
    }
  });

  it('names a rule that has no words yet as the map does, and says when it is not committed', () => {
    const links = sample();
    const [first, ...rest] = links.files;
    const [link] = first?.neighbours ?? [];
    if (!first || !link) throw new Error('fixture');
    const followed = (rule: string) =>
      text(render({ ...links, files: [{ ...first, neighbours: [{ ...link, rule }] }, ...rest] }));
    expect(followed('some-new-rule')).toContain('line 3, some-new-rule');
    expect(followed('probe (working-tree)')).toContain(
      'line 3, by its shortened path, not committed yet',
    );
  });

  it('counts the modules that depend on a module, and names them in a part that is closed', () => {
    const html = render(sample());
    const [, dependents = ''] = html.split('1 module depends on this one');
    expect(html).not.toContain('<details open');
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(text(dependents)).toMatch(
      /^ @acme\/app packages\/ app\/ package\.json , by its package\.json dependency/,
    );
  });

  it('says of every file why it is not in the map, and sets notes for the work apart', () => {
    const out = text(render(sample()));
    expect(out).toContain('Added after it, or never committed. Salidium does not guess');
    expect(out).toContain('1 file for scratch or memory, outside a Git repository');
    expect(out).toContain('It was not recorded for these files');
    expect(out).toContain('Allow Salidium to read this repository');
  });

  it('gives the commands that allow a repository and take it back, quoted to paste', () => {
    const links = sample();
    const out = text(render(links));
    expect(out).toContain("npx salidium map allow '/work/other repo'");
    expect(out).toContain("npx salidium map revoke '/work/other repo'");
    // The session's own changes are read before they are committed, so nobody is told otherwise.
    expect(out).toContain('of those not committed yet only the ones that the session changed');
    expect(out).not.toContain('never your working tree');
    expect(shellWord('/work/acme')).toBe('/work/acme');
    expect(shellWord("/work/it's")).toBe(`'/work/it'\\''s'`);
    expect(out).toContain('Allow Repository');
    const withoutPress = inPages(<WhereItSits links={links} again={() => {}} />);
    expect(text(renderToStaticMarkup(withoutPress))).not.toContain('Allow Repository');
  });

  it('says why a repository has no map, and never claims a revision it did not see', () => {
    const links = sample();
    const repository = links.repositories[0];
    if (!repository) throw new Error('fixture');
    const words: Array<[Partial<typeof repository>, string]> = [
      [{ status: 'no-revision', commit: null }, 'saw no Git commit during this session'],
      [{ status: 'revision-gone', commit: null }, 'no longer in this repository'],
      [{ status: 'map-unavailable', unavailable: 'over-bound' }, 'too large for the map'],
      [{ status: 'map-unavailable', unavailable: 'busy' }, 'Try again'],
      [
        { status: 'map-unavailable', unavailable: 'repository-unsupported', commit: null },
        'cannot read this repository safely',
      ],
    ];
    for (const [change, expected] of words) {
      const out = text(
        render({
          ...links,
          repositories: [{ ...repository, ...change, commitTime: null, mapComplete: null }],
          files: [unplaced(`${REPO}/a.ts`, 'repository-not-mapped', REPO)],
          modules: [],
        }),
      );
      expect(out).toContain(expected);
      expect(out).not.toContain('Read at commit');
    }
  });

  it('says nothing of how a map is read when nothing was mapped', () => {
    const links = sample();
    const out = text(
      render({
        ...links,
        repositories: links.repositories.filter((r) => r.status !== 'mapped'),
        files: links.files.filter((f) => f.status !== 'linked'),
        modules: [],
      }),
    );
    expect(out).not.toContain('Read at commit');
    expect(out).not.toContain('It follows imports in');
  });

  it('says Rust and Swift files are listed without following their imports', () => {
    const out = text(render(sample()));
    expect(out).toContain(
      'It follows imports in JavaScript, TypeScript, Python and Go, lists Rust and Swift files without following their imports, and places C# files by their assembly.',
    );
    expect(out).not.toContain('Python, Go, Rust and Swift');
  });

  it('has a clear empty state for a session that changed nothing', () => {
    const out = text(render({ ...sample(), files: [], filesTotal: 0, modules: [] }));
    expect(out).toContain('This session changed no files, so there is nothing to map.');
  });

  it('draws no component, responsibility or data flow', () => {
    const out = text(render(sample())).toLowerCase();
    for (const word of ['component', 'responsib', 'data flow', 'calls '])
      expect(out).not.toContain(word);
  });
});

describe('refetchDelay', () => {
  it('waits for a burst of changes to settle', () => {
    expect(refetchDelay(0, 1_000_000)).toBe(REFETCH_SETTLE_MS);
  });

  it('never refetches sooner than the interval after the last fetch', () => {
    expect(refetchDelay(1_000_000, 1_000_500)).toBe(REFETCH_INTERVAL_MS - 500);
    expect(refetchDelay(1_000_000, 1_000_000 + REFETCH_INTERVAL_MS)).toBe(REFETCH_SETTLE_MS);
  });
});

describe('the project map in the program', () => {
  afterEach(() => {
    useAppStore.setState({ api: undefined, panel: undefined, authRealm: 'owner' });
    vi.unstubAllGlobals();
  });

  it('asks for the map as soon as it is opened', async () => {
    const sessionLinks = vi.fn(() => new Promise<never>(() => {}));
    useAppStore.setState({ api: { sessionLinks } as unknown as ApiClient, panel: 'where' });
    const panel = await mountWithMiniDom(<WhereItSitsPanel sessionId="sess-1" changedKey="1" />);
    expect(panel.html()).toContain('Loading the project map');
    await panel.unmount();
    expect(sessionLinks).toHaveBeenCalledTimes(1);
  });

  it('says why a repository was not allowed, and can be asked again', async () => {
    const allow = vi.fn(async () => {
      if (allow.mock.calls.length === 1) throw new Error('the folder is gone');
    });
    const sessionLinks = vi.fn(async () => sample());
    useAppStore.setState({
      api: { sessionLinks, allowProjectMapRepository: allow } as unknown as ApiClient,
      panel: 'where',
    });
    const panel = await mountWithMiniDom(
      inPages(<WhereItSitsPanel sessionId="sess-1" changedKey="1" />),
    );
    const press = () =>
      act(async () => panel.findButtonByText('Allow Repository')?.dispatchClick());
    await press();
    expect(panel.html()).toContain('Not allowed. the folder is gone');
    expect(sessionLinks).toHaveBeenCalledTimes(1);
    await press();
    expect(panel.html()).not.toContain('Not allowed.');
    expect(allow.mock.calls).toEqual([[OTHER], [OTHER]]);
    expect(sessionLinks).toHaveBeenCalledTimes(2);
    await panel.unmount();
  });

  it('offers to allow a repository, and not to a device that can only read', async () => {
    const card = async () => {
      const mounted = await mountWithMiniDom(
        inPages(<RepoAccessCard root="/repo" allow={() => {}} />),
      );
      const html = mounted.html();
      await mounted.unmount();
      return html;
    };
    const offers = ['Allow Repository', 'map allow', NAMES.copyCommand];
    const own = await card();
    for (const offer of offers) expect(own).toContain(offer);
    useAppStore.setState({ authRealm: 'companion-readonly' });
    const paired = await card();
    for (const offer of offers) expect(paired).not.toContain(offer);
    expect(paired).toContain('on the computer that runs Salidium');
  });
});
