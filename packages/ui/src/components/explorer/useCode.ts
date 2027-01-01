import type { Loc } from '@salidium/views';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { ContextPackDto, ExplorerClient } from '../../api/explorerClient.ts';

export interface CodeAsk {
  /** What it is called: the path of a file, or the name of what was found. */
  title: string;
  locs?: readonly Loc[];
  symbolNames?: readonly string[];
  query?: string;
  /** The line of the record in which it opens. Without one it has the record to itself. */
  at?: string;
  /** What was found there. It stands over the code. */
  note?: string;
}

export interface CodeFile {
  path: string;
  lines: ReadonlyArray<readonly [number: number, text: string]>;
}

const NOT_READ_AGAIN = 'The code may have changed since, and could not be read again.';
const BUDGET = 2_000;
/** By so many lines a press for more goes on, below what is on show and above it. */
const [MORE_BELOW, MORE_ABOVE, MORE_AROUND] = [160, 40, 30];

const HEAD = /^--- (.+):\d+-\d+ \(.*\) ---$/;
const LINE = /^(\d+): ?(.*)$/;

/** The lines by file and number. Of what came along only what was asked for is kept. */
function filesOf(packs: readonly ContextPackDto[], asked: CodeAsk | undefined): CodeFile[] {
  const wanted = asked?.locs && new Set(asked.locs.map(({ path }) => path));
  const files = new Map<string, Map<number, string>>();
  for (const { text, ranges } of packs) {
    let path = ranges[0]?.path ?? asked?.title ?? '';
    for (const row of text.split('\n')) {
      const next = HEAD.exec(row)?.[1];
      if (next) path = next;
      const [, number, line = ''] = (!next && LINE.exec(row)) || [];
      if (!number || (wanted && !wanted.has(path))) continue;
      const lines = files.get(path) ?? new Map<number, string>();
      files.set(path, lines.set(Number(number), line));
    }
  }
  return [...files].map(([path, found]) => {
    const lines = [...found].sort(([a], [b]) => a - b);
    // The line behind the last one of a file is empty.
    return { path, lines: lines.at(-1)?.[1] === '' ? lines.slice(0, -1) : lines };
  });
}

/** Whether a file that is read from its first line on came to its end. */
function isAll(ask: CodeAsk, pack: ContextPackDto): boolean {
  if (pack.truncated) return false;
  const files = filesOf([pack], ask);
  if (files.length === 0) return true;
  const [loc, ...others] = ask.locs ?? [];
  const last = files[0]?.lines.at(-1)?.[0] ?? 0;
  return loc !== undefined && others.length === 0 && loc.startLine === 1 && last < loc.endLine;
}

/** The same places with more around them. */
const wider = (locs: readonly Loc[]): Loc[] =>
  locs.map((loc) => ({
    ...loc,
    startLine: Math.max(1, loc.startLine - (locs.length > 1 ? MORE_AROUND : MORE_ABOVE)),
    endLine: loc.endLine + (locs.length > 1 ? MORE_AROUND : MORE_BELOW),
  }));

/** The code that is open, and what an edit does to it. */
export function useCode(
  client: ExplorerClient,
  repoId: string,
  edits: number,
  fail: (what: string, error: unknown) => void,
) {
  const [asked, setAsked] = useState<CodeAsk>();
  /** What was asked for, one after the other, and what came. */
  const [parts, setParts] = useState<{ asks: CodeAsk[]; packs: ContextPackDto[] }>({
    asks: [],
    packs: [],
  });
  const [isLoading, setIsLoading] = useState(false);
  const [isWhole, setIsWhole] = useState(false);
  const [changed, setChanged] = useState<string>();
  /** Counts what was asked for, so that a late answer does not take the place of a newer one. */
  const last = useRef(0);
  const seen = useRef(0);

  const read = useCallback(
    async ({ locs, symbolNames, query }: CodeAsk, before: readonly ContextPackDto[]) => {
      const shown = before.flatMap((pack) => pack.locs);
      const { pack } = await client.contextPack({
        repoId,
        ...(locs ? { locs: [...locs] } : {}),
        ...(symbolNames ? { symbolNames: [...symbolNames] } : {}),
        ...(query ? { query } : {}),
        ...(shown.length > 0 ? { alreadyShown: shown } : {}),
        budgetTokens: BUDGET,
      });
      return pack;
    },
    [client, repoId],
  );

  const open = useCallback(
    async (ask: CodeAsk) => {
      if (!repoId) return;
      const own = ++last.current;
      setAsked(ask);
      setParts({ asks: [], packs: [] });
      setIsLoading(true);
      setIsWhole(false);
      setChanged(undefined);
      try {
        const pack = await read(ask, []);
        if (own !== last.current) return;
        setParts({ asks: [ask], packs: [pack] });
        setIsWhole(isAll(ask, pack));
      } catch (error) {
        if (own !== last.current) return;
        setAsked(undefined);
        fail('The code could not be read.', error);
      } finally {
        if (own === last.current) setIsLoading(false);
      }
    },
    [read, repoId, fail],
  );

  const close = useCallback(() => {
    last.current++;
    setAsked(undefined);
    setIsLoading(false);
  }, []);

  const more = async () => {
    const before = parts.asks.at(-1);
    if (!before) return;
    const own = ++last.current;
    const next = before.locs ? { ...before, locs: wider(before.locs) } : before;
    setIsLoading(true);
    try {
      const pack = await read(next, parts.packs);
      if (own !== last.current) return;
      setIsWhole(isAll(next, pack));
      setParts(({ asks, packs }) => ({ asks: [...asks, next], packs: [...packs, pack] }));
    } catch (error) {
      if (own === last.current) fail('More of the code could not be read.', error);
    } finally {
      if (own === last.current) setIsLoading(false);
    }
  };

  // What stands beside it follows an edit, so the open code does too.
  const again = useEffectEvent(async () => {
    if (!asked || parts.packs.length === 0) return;
    const own = ++last.current;
    try {
      const packs: ContextPackDto[] = [];
      for (const ask of parts.asks) packs.push(await read(ask, packs));
      if (own !== last.current) return;
      const textOf = (list: readonly ContextPackDto[]) => list.map(({ text }) => text).join('\n');
      if (textOf(packs) === textOf(parts.packs)) {
        setChanged((said) => (said === NOT_READ_AGAIN ? undefined : said));
        return;
      }
      setParts(({ asks }) => ({ asks, packs }));
      setChanged(
        packs.some(({ text }) => text)
          ? 'The code changed, so this was read again.'
          : 'The code changed, and these lines are gone.',
      );
    } catch {
      if (own === last.current) setChanged(NOT_READ_AGAIN);
    }
  });
  useEffect(() => {
    // An edit during a question is looked at after its answer, which can be from before it.
    if (isLoading || seen.current === edits) return;
    seen.current = edits;
    void again();
  }, [edits, isLoading]);

  const files = useMemo(() => filesOf(parts.packs, asked), [parts, asked]);
  return {
    asked,
    files,
    isLoading,
    /** Nothing more comes on a press. */
    isWhole,
    changed,
    open,
    close,
    more,
  };
}

export type Code = ReturnType<typeof useCode>;
