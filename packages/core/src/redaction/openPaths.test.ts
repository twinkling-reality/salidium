import { describe, expect, it } from 'vitest';
import { KnownValues } from './knownValues.ts';
import { createRedactor } from './redactText.ts';
import { StoredNames } from './storedNames.ts';

/** No rule knows it alone. The session has stored it as the name of a folder and of files. */
const KEY = 'mango-Wq8821k';
const [EARLY, LATE] = ['2026-10-02T12:00:00.000Z', '2026-10-02T13:00:00.000Z'];
const BETWEEN = '2026-10-02T12:30:00.000Z';
const FILES = [`src/${KEY}.ts`, `${KEY}/shop.ts`, `infra/${KEY}/main.tf`, `notes/${KEY}`];

/** What is stored of a command after the value was called a secret. */
function stored(command: string, folder = '/shop'): string {
  const known = new KnownValues();
  const names = new StoredNames();
  for (const path of FILES) names.add(`/shop/${path}`, EARLY);
  known.readNames = () => names;
  known.at = LATE;
  known.learn(KEY);
  known.where = folder;
  return createRedactor(0, known)
    .redactCommand(command)
    .text.replace(/\[[A-Z_]+#\d+\]/g, '***');
}

describe('a command that names a file which the session has stored with a value in its name', () => {
  it.each([
    `rm src/${KEY}.ts`,
    `cat ./src/${KEY}.ts`,
    `sed -i '' s/a/b/ "${KEY}/shop.ts"`,
    `ls /shop/${KEY}/shop.ts`,
    `echo a > ${KEY}/new.ts`,
    `cd ${KEY} && npm test`,
    `cd ./${KEY} && npm test`,
    `cd infra/${KEY} && terraform test`,
    `cd infra && cd ${KEY} && terraform test`,
    `(cd src && rm ${KEY}.ts) && ls ${KEY}/shop.ts`,
    `cp src/${KEY}.ts notes/a.ts`,
    // The value alone, where the shell shows that it is a file.
    `cd notes && echo a > ${KEY}`,
    `for f in ${KEY} other; do sed -i '' s/a/b/ src/$f.ts; done`,
    `sed -i '' s/a/b/ src/{${KEY},other}.ts`,
    `F=${KEY}; rm src/$F.ts`,
  ])('keeps the name: %s', (command) => {
    expect(stored(command)).toBe(command);
  });

  it.each([
    // The password itself.
    `echo ${KEY}`,
    `npm test -- ${KEY}`,
    `mysql -p${KEY} shop`,
    `curl -u shop:${KEY} http://localhost:3000`,
    // No file of this name was stored.
    `rm other/${KEY}.ts`,
    `cat src/${KEY}.js`,
    `cd notes && cat ${KEY}/shop.ts`,
    `cd other/${KEY} && npm test`,
    // What stands behind it is no name in the folder.
    `printf '${KEY}\\n' | npm run login`,
    `curl -d "{\\"password\\":\\"${KEY}\\"}" http://localhost:3000/login`,
    `psql postgres://shop:${KEY}@db.shop.test/${KEY}/shop.ts`,
  ])('hides the value: %s', (command) => {
    expect(stored(command)).toBe(command.replaceAll(KEY, '***'));
  });

  it('hides it beside the name in the same command', () => {
    expect(stored(`rm src/${KEY}.ts && mysql -p${KEY}`)).toBe(`rm src/${KEY}.ts && mysql -p***`);
  });

  it('reads its paths from the folder in which it runs', () => {
    expect(stored(`rm ${KEY}.ts`, '/shop/src')).toBe(`rm ${KEY}.ts`);
    expect(stored(`rm ${KEY}.ts`)).toBe('rm ***.ts');
  });
});

describe('the name of a file with a value in it', () => {
  const FILE = `/shop/src/${KEY}.ts`;
  /** A session that has stored the file at that moment. */
  const session = (at: string, file = FILE) => {
    const known = new KnownValues();
    const names = new StoredNames();
    names.add(file, at);
    known.readNames = () => names;
    return known;
  };
  const learned = (known: KnownValues, at: string, isSecret = true) => {
    known.at = at;
    known.learn(KEY, 'SECRET', isSecret);
  };
  const isOpen = (known: KnownValues, path = FILE) =>
    createRedactor(0, known).redactName(path) === path;

  it('stays open when it was stored before the value was known, with the new files beside it', () => {
    const known = session(EARLY);
    learned(known, BETWEEN);
    expect(isOpen(known)).toBe(true);
    expect(isOpen(known, `/shop/docs/${KEY}.ts`)).toBe(false);
  });

  it('is hidden when the value was known before, in whichever order the entries are read', () => {
    const known = session(BETWEEN);
    learned(known, LATE);
    expect(isOpen(known)).toBe(true);
    learned(known, EARLY);
    expect(isOpen(known)).toBe(false);
  });

  it('stays open after a start when it was stored so before, and only then', () => {
    // Nobody knows any more when the value was known first. What is stored open stays so.
    const known = session(BETWEEN);
    known.loadedAt = BETWEEN;
    learned(known, EARLY);
    expect(isOpen(known)).toBe(true);
    const later = session(LATE);
    later.loadedAt = BETWEEN;
    learned(later, EARLY);
    expect(isOpen(later)).toBe(false);
    // One that is known only since then is hidden from then on.
    const next = session(BETWEEN);
    next.loadedAt = EARLY;
    learned(next, LATE);
    expect(isOpen(next)).toBe(true);
  });

  it('is hidden where the file is stored hidden, also when a hook told it open after a start', () => {
    const known = session(BETWEEN);
    known.readNames?.().add('/shop/src/[SECRET#1].ts', EARLY);
    known.loadedAt = LATE;
    learned(known, EARLY);
    expect(isOpen(known)).toBe(true);
    createRedactor(0, known).remember(KEY, '[SECRET#1]', true);
    expect(isOpen(known)).toBe(false);
  });

  it.each([
    [FILE, `It is ${KEY}`],
    [`/shop/src/backup.${KEY}.sql`, `It is ${KEY}`],
    // That is another word.
    [`/shop/src/${KEY}-old.ts`, 'It is [SECRET#1]'],
  ])('keeps a value readable that nobody called a secret: %s', (file, said) => {
    const known = session(EARLY, file);
    learned(known, LATE, false);
    expect(createRedactor(0, known).redact(`It is ${KEY}`).text).toBe(said);
  });

  it('does not keep it readable when only a hook told the name after a start', () => {
    // The value can have been hidden before, and the files are read again only after the hook.
    const known = session(LATE);
    known.loadedAt = BETWEEN;
    learned(known, `${LATE}~`, false);
    expect(createRedactor(0, known).redact(`It is ${KEY}`).text).toBe('It is [SECRET#1]');
  });
});
