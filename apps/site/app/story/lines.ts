import { CHANGED_FILES } from "./session.ts";
import { scatter } from "./numbers.ts";

/* The changed lines, taken apart into words, so that each word can be a bar and a word again. */

export type Word = { at: number; text: string; strength: number };

export type Line = {
  file: number;
  mark: string;
  length: number;
  faint: boolean;
  words: Word[];
  /** When it leaves the stream, and where it stood there. */
  delay: number;
  column: number;
  row: number;
};

const KEYWORD =
  /^(export|function|const|return|if|for|type|import|from|let|new|async|await|private|class|try|catch)\b/;

export const isFaint = (text: string) => /^\s*(\/\/|\/?\*)/.test(text);

export const wordsOf = (text: string): Word[] =>
  [...text.matchAll(/\S+/g)].map(({ index, 0: word }) => ({
    at: index,
    text: word,
    strength: KEYWORD.test(word) || /^['"`]/.test(word) ? 0.4 : 0.22,
  }));

export const FILES: Line[][] = CHANGED_FILES.map(({ lines }, file) =>
  lines.map((line) => ({
    file,
    mark: line[0],
    length: line.length - 1,
    faint: isFaint(line.slice(1)),
    words: wordsOf(line.slice(1)),
    delay: 0,
    column: 0,
    row: 0,
  })),
);

export const SERVICE = 0;
export const WORKER = 1;
const holds = (text: string) => (line: string) => line.includes(text);
/** The three lines that send the key, and the line where the worker hands its charge over. */
export const KEY_LINE = CHANGED_FILES[SERVICE].lines.findIndex(holds("stripe.charges.create(params"));
export const WORKER_LINE = CHANGED_FILES[WORKER].lines.findIndex(holds("this.charges.charge(order)"));
export const STOPS = [
  { file: WORKER, at: WORKER_LINE - 2.5 },
  { file: SERVICE, at: KEY_LINE + 1.5 },
] as const;

/** The files as the stream carries them: in pieces of about 17 lines. */
export const PIECES: Line[][] = FILES.flatMap((lines) => {
  const count = Math.max(1, Math.round(lines.length / 17));
  const edge = (n: number) => Math.round((n * lines.length) / count);
  return Array.from({ length: count }, (_, n) => lines.slice(edge(n), edge(n + 1)));
});
PIECES.forEach((piece, n) => {
  const start = piece[0].file === WORKER ? 0.02 + scatter(n * 3 + 5) * 0.14 : 0.1 + scatter(n * 3 + 5) * 0.2;
  piece.forEach((line, k) => (line.delay = start + k * 0.005));
});
