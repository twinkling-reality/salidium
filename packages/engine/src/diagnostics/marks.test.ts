import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { analyzeBoundaryDataflow } from './dataflow.ts';

/*
 * A dangerous call is found by its name, and the name has to be whole. `rm(` was also found at the
 * end of `OrderForm(`, and every form of a Django project became a dangerous file operation.
 * Each row: what is found, the call as it is written, and the arguments that make it dangerous.
 */
type Row = readonly [kind: string, call: string, args: string];
const rows = (kind: string, args: string, calls: readonly string[]): Row[] =>
  calls.map((call) => [kind, call, args]);

const CALLS: readonly Row[] = [
  ...rows('fs-path', 'p', [
    'readFile(',
    'readFileSync(',
    'writeFile(',
    'writeFileSync(',
    'appendFile(',
    'appendFileSync(',
    'unlink(',
    'unlinkSync(',
    'rm(',
    'rmSync(',
    'createReadStream(',
    'createWriteStream(',
    'openSync(',
    'os.ReadFile(',
    'os.Open(',
    'os.WriteFile(',
    'os.Remove(',
    'os.RemoveAll(',
    'fs::read(',
    'fs::read_to_string(',
    'fs::write(',
    'fs::remove_file(',
    'File::open(',
  ]),
  ...rows('sql', "'SELECT ' + p", [
    'db.run(',
    'db.all(',
    'db.get(',
    'sqlite.run(',
    'sqlite.all(',
    'sqlite.get(',
    'sql.raw(',
    'Prisma.raw(',
    'sql.unsafe(',
    'db.raw(',
    'db.Query(',
    'db.Exec(',
    'db.QueryRow(',
    'db.QueryContext(ctx, ',
    'db.ExecContext(ctx, ',
    'db.Raw(',
    'tx.Exec(',
    'sqlx::query(',
  ]),
  ...rows('shell', 'p', [
    'execSync(',
    'child_process.exec(',
    'os.system(',
    'os.popen(',
    'exec.Command("sh", ',
    'Command::new("sh" + ',
  ]),
  ...rows('shell', 'p, shell=True', ['subprocess.run(', 'subprocess.Popen(', 'subprocess.call(']),
  ...rows('ssrf', 'p', [
    'fetch(',
    'axios(',
    'axios.get(',
    'axios.post(',
    'axios.put(',
    'axios.delete(',
    'axios.patch(',
    'axios.request(',
    'http.request(',
    'https.request(',
    'http.get(',
    'https.get(',
    'undici.request(',
    'reqwest::get(',
    'urllib.request.urlopen(',
    'requests.get(',
    'requests.post(',
    'requests.put(',
    'requests.delete(',
    'requests.request("GET", ',
    'http.Get(',
    'http.Post(',
    'http.NewRequest("GET", ',
  ]),
  ...rows('dynamic-exec', 'p', [
    'vm.runInNewContext(',
    'vm.runInThisContext(',
    'vm.runInContext(',
    'vm.compileFunction(',
    'eval(',
  ]),
  ...rows('raw-html', 'p', ['document.write(', 'mark_safe(', 'template.HTML(']),
  ...rows('raw-html', "'<b>' + p", ['res.send(', 'res.end(']),
  ...rows('open-redirect', 'p', [
    'res.redirect(',
    'res.redirect(302, ',
    'response.redirect(',
    'reply.redirect(',
    'ctx.redirect(',
    'c.redirect(',
  ]),
];

const body = (statement: string) =>
  `export function show(req, res) {\n  const p = req.query.p;\n  ${statement}\n}\n`;

describe('the name of a dangerous call', () => {
  let repo: TestRepo;
  let snapshot: OpenSnapshot;
  const found = (path: string) =>
    analyzeBoundaryDataflow({ sourceId: REPO_ID, snapshot, targetPaths: [path] }).findings.map(
      (f) => f.sinkKind,
    );

  beforeAll(async () => {
    const files: Record<string, string> = {
      'shop/views.py':
        'def order(request):\n    form = OrderForm(request.POST)\n    return render(request, form)\n',
      'shop/printed.py':
        'import os\n\ndef order(request):\n    name = request.POST.get("name")\n    print(name); os.system("ls " + name)\n',
      'shop/counted.py':
        'import os\n\ndef order(request):\n    count = to_int(request.POST.get("count"))\n    os.system("head -n " + count)\n',
      'shop/two.py':
        'def order(request):\n    name = request.POST.get("name")\n    reopen("a"); open(name)\n',
    };
    const input: Record<string, string> = {
      'in/yes1.js': 'req.query.a',
      'in/yes2.js': 'this.req.body.a',
      'in/yes3.js': '_req.params.a',
      'in/yes4.js': 'event.data',
      'in/no1.js': 'webreq.query.a',
      'in/no2.js': 'prev.data',
      'in/no3.js': 'event.dataTransfer.files',
    };
    for (const [path, value] of Object.entries(input))
      files[path] = `export function show(a) {\n  const p = ${value};\n  readFileSync(p);\n}\n`;
    files['in/yes5.py'] =
      'class Show:\n    def get(self, request):\n        p = self.request.query_params.get("f")\n        open(p)\n';
    files['in/yes6.py'] = 'def show():\n    p = flask_request.args.get("f")\n    open(p)\n';
    CALLS.forEach(([, call, args], i) => {
      files[`whole/c${i}.js`] = body(`${call}${args});`);
      files[`part/c${i}.js`] = body(`my${call}${args});`);
      files[`dollar/c${i}.js`] = body(`$${call}${args});`);
      files[`both/c${i}.js`] = body(`my${call}1); ${call}${args});`);
    });
    repo = new TestRepo(files);
    snapshot = await repo.snapshot();
  });
  afterAll(() => repo.remove());

  it.each(CALLS.map(([kind, call], i) => [call, kind, i] as const))('%s is %s', (_c, kind, i) => {
    expect(found(`whole/c${i}.js`)).toEqual([kind]);
    expect(found(`both/c${i}.js`), 'behind a call that only ends like it').toEqual([kind]);
    expect(found(`part/c${i}.js`), 'the end of another name').toEqual([]);
    expect(found(`dollar/c${i}.js`), 'the end of a name with a $').toEqual([]);
  });

  it.each(['yes1.js', 'yes2.js', 'yes3.js', 'yes4.js', 'yes5.py', 'yes6.py'])(
    'is asked of outside values too: %s',
    (file) => expect(found(`in/${file}`)).toEqual(['fs-path']),
  );

  it.each(['no1.js', 'no2.js', 'no3.js'])('and no other value is one: %s', (file) =>
    expect(found(`in/${file}`)).toEqual([]),
  );

  it('is not the end of the name of a Django form', () => {
    expect(found('shop/views.py')).toEqual([]);
  });

  it('is whole for the calls that make a value safe, too', () => {
    // `int(` at the end of `print(` made the line safe.
    expect(found('shop/printed.py')).toEqual(['shell']);
    expect(found('shop/counted.py')).toEqual([]);
  });

  it('is read where it stands, not at an earlier name that ends like it', () => {
    expect(found('shop/two.py')).toEqual(['fs-path']);
  });
});
