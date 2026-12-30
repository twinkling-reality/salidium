import { expect, it } from 'vitest';
import { isAnswer } from './answers.ts';

const isInput = (part: string) => part.includes('input');

it.each([
  'await getPost(input)',
  'posts.find((p) => p.slug === input)',
  'files.Find(input)',
  'await db.query("SELECT 1", [input])',
  'new Post(input)',
  'db.find(&input).await?',
  "input === 'all' ? input : 'mine'",
  "input !== 'all' ? 'mine' : input",
  "input === 'us' ? 'com' : input === 'au' ? 'com.au' : 'org'",
  "input ? 'desc' : 'asc'",
  "input === 'desc'",
  'input ? await getPost(input) : null',
  'strings.HasPrefix(input, "/")',
])('is an answer: %s', (expr) => {
  expect(isAnswer(expr, isInput)).toBe(true);
});

it.each([
  'input',
  'input.trim()',
  "input.split('/')[0]",
  "input || '/'",
  '`/files/${input}`',
  "'/files/' + input",
  "path.join('files', input)",
  'join(dir, input)',
  'filepath.Join(dir, input)',
  'strings.TrimPrefix(input, "/")',
  'fmt.Sprintf("%s", input)',
  'String(input)',
  'decodeURIComponent(input)',
  'base64.b64decode(input)',
  'format!("{}", input)',
  'std::path::Path::new(&input)',
  'c.input("id")',
  'Array.isArray(input) ? input[0] : input',
  "typeof input === 'string' ? input : ''",
  "input === undefined ? '' : input",
  "input !== 'all' ? input : 'mine'",
  'input !== undefined && input',
  'getName(input) || input',
  "encode(1) + '/' + input",
])('is the text itself: %s', (expr) => {
  expect(isAnswer(expr, isInput)).toBe(false);
});
