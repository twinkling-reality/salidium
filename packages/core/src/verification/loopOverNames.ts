import {
  END,
  isToldWhole,
  type Node,
  nodesOf,
  plain,
  type Reading,
  type Script,
  stepsOf,
  VAR,
  type Word,
} from '../shell/readShell.ts';
import { checkOf } from './checkTable.ts';

/*
 * `for s in lint test; do npm run $s; done` runs two checks, and names none. Where the words behind
 * `in` tell the names, such a loop is written out here, one round behind the other, each with its
 * own word. All that reads the tree then finds the steps that somebody could have typed as well.
 *
 * A loop whose steps are checks without that, as `npx vitest run $file`, stays a loop.
 */

/** Of more words nobody follows the rounds. */
const MAX_ROUNDS = 12;
/** So many steps are written out in all, because loops can stand in loops. */
const MAX_WRITTEN = 1000;
/** A text of so many letters counts as one step more. */
const LONG_TEXT = 200;

const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const ASSIGN_BUILTIN = /^(?:export|local|declare|readonly|typeset)$/;
const IDENTIFIER = /^[A-Za-z_]\w*$/;

/** `s=…`, `read s`, `unset s` or a loop of its own give the name another value in the middle of a round. */
function setsAnew({ kind, words }: Node, name: string): boolean {
  if (kind === 'for' && words[0]?.text === name) return true;
  // Assignments only apply in command-prefix position (before the command word)
  // or after a leading assignment builtin such as `export`, `local`, `declare`, or `readonly`.
  let i = 0;
  while (i < words.length) {
    const text = words[i]?.text ?? '';
    if (text.startsWith(`${name}=`) || text.startsWith(`${name}+=`)) return true;
    if (!ASSIGNMENT.test(text)) break;
    i += 1;
  }
  const builtin = words[i]?.text ?? '';
  if (builtin && ASSIGN_BUILTIN.test(builtin)) {
    const allowsPlus = builtin === 'declare' || builtin === 'typeset';
    i += 1;
    while (i < words.length) {
      const text = words[i]?.text ?? '';
      if (text === '--') {
        i += 1;
        break;
      }
      if (text.startsWith('-') || (allowsPlus && /^\+[A-Za-z]+$/.test(text))) {
        i += 1;
        continue;
      }
      break;
    }
    for (; i < words.length; i += 1) {
      const text = words[i]?.text ?? '';
      if (text.startsWith(`${name}=`) || text.startsWith(`${name}+=`)) return true;
      if (!ASSIGNMENT.test(text) && !IDENTIFIER.test(text)) break;
    }
  }
  const cmd = words[0]?.text;
  return (cmd === 'read' || cmd === 'unset') && words.slice(1).some(({ text }) => text === name);
}

/** The steps as somebody would have typed them with this word in the place of the variable. */
class Round {
  private readonly variable: string;
  private readonly typed: RegExp;
  private readonly word: string;

  constructor(name: string, word: string) {
    this.variable = `${VAR}${name}${END}`;
    this.typed = new RegExp(`\\$(?:\\{${name}\\}|${name}(?!\\w))`, 'g');
    this.word = word;
  }

  text = (text: string): string => text.replaceAll(this.variable, this.word);
  words = <T extends Word>(words: readonly T[]): T[] =>
    words.map((word) => {
      const text = this.text(word.text);
      // Between single quotes the name stays as it is, and the text then holds no variable.
      return text === word.text
        ? word
        : { ...word, text, raw: word.raw.replace(this.typed, this.word) };
    });
  script = ({ items }: Script): Script => ({
    items: items.map((item) => ({ ...item, node: this.node(item.node) })),
  });

  private node(node: Node): Node {
    const words = this.words(node.words);
    const outputs = this.words(node.outputs);
    const isOther =
      words.some((word, at) => word !== node.words[at]) ||
      outputs.some((file, at) => file !== node.outputs[at]);
    return {
      ...node,
      words,
      outputs,
      ...(isOther ? { round: true } : {}),
      ...(node.input ? { input: this.words([node.input])[0] } : {}),
      ...(node.passes
        ? { passes: node.passes.map((one) => ({ ...one, script: this.script(one.script) })) }
        : {}),
      documents: node.documents.map((one) => ({ ...one, text: this.text(one.text) })),
      inside: node.inside.map(this.script),
      parts: node.parts.map(this.script),
    };
  }
}

/** The rounds of a loop over names. Undefined: it is none, or its words do not tell the names. */
function roundsOf({ kind, words, parts }: Node): Round[] | undefined {
  const [body] = parts;
  const name = words[0]?.text;
  const names = words.slice(2).map(({ text }) => text);
  if (kind !== 'for' || !body || !name || names.length === 0 || names.length > MAX_ROUNDS)
    return undefined;
  if (
    !names.every((text) => isToldWhole(text) && plain(text) === text && /^[\w@:./-]+$/.test(text))
  )
    return undefined;
  const nodes = [...nodesOf(body)];
  if (nodes.some((node) => node.words[0]?.text === 'continue' || setsAnew(node, name)))
    return undefined;
  const rounds = names.map((word) => new Round(name, word));
  const isNamedByIt = (step: Node) =>
    step.words.some(({ text }) => text.includes(`${VAR}${name}${END}`)) &&
    !checkOf(step.words, null) &&
    rounds.some((round) => checkOf(round.words(step.words), null));
  return [...stepsOf(body)].some(isNamedByIt) ? rounds : undefined;
}

/** How many steps one round is, with what stands in its texts. */
function sizeOf(body: Script): number {
  let size = 0;
  for (const { words, documents } of nodesOf(body)) {
    size += 1;
    for (const { text } of [...words, ...documents]) size += Math.floor(text.length / LONG_TEXT);
  }
  return size;
}

class Writer {
  private left = MAX_WRITTEN;

  script = (script: Script): Script => {
    const items = script.items.map((item) => ({ ...item, node: this.node(item.node) }));
    return items.every(({ node }, at) => node === script.items[at]?.node) ? script : { items };
  };

  private node(node: Node): Node {
    const rounds = roundsOf(node);
    const [body] = node.parts;
    if (rounds && body) {
      this.left -= rounds.length * sizeOf(body);
      if (this.left >= 0) return this.written(node, body, rounds);
    }
    const [inside, parts] = [node.inside.map(this.script), node.parts.map(this.script)];
    const isSame =
      inside.every((one, at) => one === node.inside[at]) &&
      parts.every((one, at) => one === node.parts[at]);
    return isSame ? node : { ...node, inside, parts };
  }

  private written(node: Node, body: Script, rounds: readonly Round[]): Node {
    const items = rounds.flatMap((round, at) => {
      const { items: steps } = this.script(round.script(body));
      const last = steps.at(-1);
      const isEnd = last?.joint !== '' || at === rounds.length - 1;
      return isEnd ? steps : [...steps.slice(0, -1), { ...last, joint: ';' as const }];
    });
    const parts = [{ items }];
    // A `break` leaves all of them, so they stay in a loop that goes round once.
    return [...stepsOf(body)].some(({ words }) => words[0]?.text === 'break')
      ? { ...node, words: node.words.slice(0, 3), parts }
      : { ...node, kind: 'group', words: [], parts };
  }
}

/** The command with each loop over names written out. */
export const withRounds = (tree: Reading): Reading => {
  const written = new Writer().script(tree);
  return written === tree ? tree : { ...tree, ...written };
};
