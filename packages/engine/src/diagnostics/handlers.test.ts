import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { analyzeBoundaryDataflow } from './dataflow.ts';

/*
 * The usual ways to write a request handler. None of the flows in REAL was found: a handler without
 * a name of its own was read as one long statement, and the frameworks were not known.
 * A row holds a name, the text of one file and the line of the dangerous call.
 */
type Row = readonly [name: string, path: string, text: string, sink: string];

const REAL: readonly Row[] = [
  [
    'Express, inline',
    'src/a.ts',
    `app.get('/u', async (req, res) => {
  const id = req.query.id;
  await db.query(\`SELECT * FROM u WHERE id = \${id}\`);
});
`,
    'sql:3',
  ],
  [
    'Express, inline and with the word function',
    'src/a.js',
    `router.post('/u', check, function (req, res, next) {
  const id = req.body.id;
  if (id) {
    db.query('DELETE FROM u WHERE id=' + id);
  }
  next();
});
`,
    'sql:4',
  ],
  [
    'Express, longer than a dozen lines',
    'src/a.ts',
    `app.get('/u', (req, res) => {
  const id = req.query.id;
${'  count();\n'.repeat(20)}  db.query('SELECT * FROM u WHERE id=' + id);
});
`,
    'sql:23',
  ],
  [
    'Express, parameters on lines of their own',
    'src/a.ts',
    `export const show = async (
  req: Request<Params, Found>,
  res: Response,
): Promise<void> => {
  const id = req.params.id;
  await db.query('SELECT * FROM u WHERE id=' + id);
};
`,
    'sql:6',
  ],
  [
    'Express, a const with a type',
    'src/a.ts',
    `export const show: RequestHandler = async (req, res) => {
  const id = req.query.id;
  await db.query('SELECT * FROM u WHERE id=' + id);
};
`,
    'sql:3',
  ],
  [
    'Express, wrapped',
    'src/a.ts',
    `export const show = asyncHandler(async (req, res) => {
  const id = req.params.id;
  await db.query('SELECT * FROM u WHERE id=' + id);
});
`,
    'sql:3',
  ],
  [
    'Express, in a function that adds the routes',
    'src/a.ts',
    `export function routes(app, db) {
  app.get('/u', async (req, res) => {
    const id = req.query.id;
    await db.query('SELECT * FROM u WHERE id=' + id);
  });
}
`,
    'sql:4',
  ],
  [
    'Express, the request has another name',
    'src/a.ts',
    `router.post('/u', async (r, w) => {
  const id = r.body.id;
  await db.query('DELETE FROM u WHERE id=' + id);
});
`,
    'sql:3',
  ],
  [
    'Express, the request is taken apart',
    'src/a.ts',
    `router.post('/u', async ({ body, params: which }, res) => {
  await db.query('DELETE FROM u WHERE id=' + which.id);
});
`,
    'sql:2',
  ],
  [
    'Koa',
    'src/a.ts',
    `router.get('/u', async (ctx) => {
  const { id } = ctx.query;
  ctx.body = await db.query('SELECT * FROM u WHERE id=' + id);
});
`,
    'sql:3',
  ],
  [
    'Koa, a function with a name',
    'src/a.ts',
    `export async function show(ctx: Context) {
  await db.query('SELECT * FROM u WHERE id=' + ctx.params.id);
}
`,
    'sql:2',
  ],
  [
    'Hono',
    'src/a.ts',
    `app.get('/u/:id', async (c) => {
  const id = c.req.param('id');
  return c.json(await db.query('SELECT * FROM u WHERE id=' + id));
});
`,
    'sql:3',
  ],
  [
    'Hono, a decoded body',
    'src/a.ts',
    `export const show = async (c: Context) => {
  const body = await c.req.json();
  return c.json(await db.query('SELECT * FROM u WHERE id=' + body.id));
};
`,
    'sql:3',
  ],
  [
    'text put together in steps',
    'src/a.ts',
    `export async function show(req, res, db) {
  let sql = 'SELECT * FROM u WHERE 1=1';
  if (req.query.id) sql += ' AND id=' + req.query.id;
  sql += ' LIMIT 10';
  await db.query(sql);
}
`,
    'sql:5',
  ],
  [
    'Prisma, unsafe',
    'src/a.ts',
    `export async function show(req, res) {
  return prisma.$queryRawUnsafe('SELECT * FROM u WHERE id=' + req.query.id);
}
`,
    'sql:2',
  ],
  [
    'Prisma, unsafe and without an answer',
    'src/a.ts',
    `export async function drop(req, res) {
  return prisma.$executeRawUnsafe(\`DELETE FROM u WHERE id=\${req.query.id}\`);
}
`,
    'sql:2',
  ],
  [
    'Knex, raw',
    'src/a.ts',
    `export async function show(req, res) {
  return knex.raw('SELECT * FROM u WHERE id=' + req.query.id);
}
`,
    'sql:2',
  ],
  [
    'exec under another name',
    'src/a.ts',
    `import { spawn, exec as run } from 'node:child_process';
export function show(req) {
  run(\`convert \${req.query.file} out.png\`);
}
`,
    'shell:3',
  ],
  [
    'exec under another name, required',
    'src/a.js',
    `const { exec: run } = require('child_process');
exports.show = function show(req) {
  run(\`convert \${req.query.file} out.png\`);
};
`,
    'shell:3',
  ],
  [
    'exec of the whole module',
    'src/a.ts',
    `import * as cp from 'child_process';
export function show(req) {
  cp.exec(\`convert \${req.query.file} out.png\`);
}
`,
    'shell:3',
  ],
  [
    'exec as a promise',
    'src/a.ts',
    `import { exec } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(exec);
export async function show(req) {
  await run(\`convert \${req.query.file} out.png\`);
}
`,
    'shell:5',
  ],
  [
    'Django',
    'views.py',
    `def show(request):
    uid = request.GET.get('id')
    return User.objects.raw('SELECT * FROM u WHERE id=%s' % uid)
`,
    'sql:3',
  ],
  [
    'Django, text put together in steps',
    'views.py',
    `def show(request):
    sql = "SELECT * FROM u"
    if request.GET.get('id'):
        sql += " WHERE id=" + request.GET['id']
    with connection.cursor() as cursor:
        cursor.execute(sql)
`,
    'sql:6',
  ],
  [
    'FastAPI',
    'views.py',
    `@app.get('/u')
def show(uid: str, limit: int):
    cursor.execute('SELECT * FROM u WHERE id=' + uid)
`,
    'sql:3',
  ],
  [
    'FastAPI, parameters on lines of their own',
    'views.py',
    `@router.get(
    "/u/{uid}",
)
async def show(
    uid,
    name: Optional[str] = None,
    db: Session = Depends(get_db),
):
    db.execute(f"SELECT * FROM u WHERE name={name}")
`,
    'sql:9',
  ],
  [
    'Flask, a name in the address',
    'views.py',
    `@app.route('/files/<path:name>')
def show(name):
    return open(name).read()
`,
    'fs-path:3',
  ],
];

const HARMLESS: readonly (readonly [name: string, path: string, text: string])[] = [
  [
    'a handler that binds its value',
    'src/a.ts',
    `app.get('/u', async (req, res) => {
  const id = req.query.id;
  await db.query('SELECT * FROM u WHERE id = $1', [id]);
});
`,
  ],
  [
    'a handler that makes a number of it',
    'src/a.ts',
    `app.get('/u', async (req, res) => {
  const id = Number(req.query.id);
  await db.query('SELECT * FROM u WHERE id = ' + id);
});
`,
  ],
  [
    'a handler that turns back what it does not know',
    'src/a.ts',
    `app.get('/u', async (req, res) => {
  const id = req.query.id;
  if (!ALLOWED_IDS.includes(id)) return res.status(400).end();
  await db.query('SELECT * FROM u WHERE id = ' + id);
});
`,
  ],
  [
    'two handlers with one name each for their own value',
    'src/a.ts',
    `app.get('/a', async (req, res) => {
  const id = req.query.id;
  res.json({ id });
});
app.get('/b', async (req, res) => {
  const id = nextId();
  await db.query('SELECT * FROM u WHERE id = ' + id);
});
`,
  ],
  [
    'an answer of another server',
    'src/a.ts',
    `client.get('/u', async (r) => {
  await db.query('SELECT * FROM u WHERE id = ' + r.body.id);
});
`,
  ],
  [
    'a context that is asked, not a request',
    'src/a.ts',
    `export async function list(ctx) {
  const rows = await ctx.query('SELECT id FROM u');
  await db.query('SELECT * FROM v WHERE id = ' + rows[0].id);
}
`,
  ],
  [
    'text in steps, with bound values',
    'src/a.ts',
    `export async function show(req, res, db) {
  let sql = 'SELECT * FROM u WHERE 1=1';
  if (req.query.id) sql += ' AND id = $1';
  await db.query(sql, [req.query.id]);
}
`,
  ],
  [
    'text in steps that is no query',
    'src/a.ts',
    `export function show(req, res) {
  let line = 'asked for ';
  line += req.query.id;
  cache.get(line);
}
`,
  ],
  [
    'text in steps, with a number',
    'src/a.ts',
    `export async function show(req, res, db) {
  let sql = 'SELECT * FROM u';
  sql += ' LIMIT ' + Number(req.query.limit);
  await db.query(sql);
}
`,
  ],
  [
    'Prisma with bound values',
    'src/a.ts',
    `export async function show(req, res) {
  return prisma.$queryRawUnsafe('SELECT * FROM u WHERE id = $1', req.query.id);
}
`,
  ],
  [
    'another function with the name of a renamed one',
    'src/a.ts',
    `import { execFile as run } from 'node:child_process';
export function show(req) {
  run('convert', [req.query.file, 'out.png']);
}
`,
  ],
  [
    'Django with bound values',
    'views.py',
    `def show(request):
    uid = request.GET.get('id')
    return User.objects.raw('SELECT * FROM u WHERE id=%s', [uid])
`,
  ],
  [
    'FastAPI, values that are no text',
    'views.py',
    `@app.get('/u/{uid}')
def show(uid: int, kind: Kind, db: Session = Depends(get_db), who: str = Depends(user)):
    db.execute(f"SELECT * FROM u WHERE id={uid} AND kind={kind} AND who={who}")
`,
  ],
  [
    'Flask, a number in the address',
    'views.py',
    `@app.route('/u/<int:uid>')
def show(uid):
    cursor.execute('SELECT * FROM u WHERE id=%s' % uid)
`,
  ],
  [
    'a number, or the request is turned back',
    'views.py',
    `async def show(request, db):
    size = request.args.get("size")
    try:
        size = int(size)
    except ValueError:
        raise BadRequest("size must be a number")
    await db.execute(f"SELECT * FROM u LIMIT {size + 1}")
`,
  ],
  [
    'Flask, a path that is kept inside a folder',
    'views.py',
    `@app.get('/files/{name}')
async def show(name: str):
    try:
        safe_join(FOLDER, name)
    except ValueError:
        raise HTTPException(status_code=400)
    path = find(name)
    with open(path) as f:
        return f.read()
`,
  ],
  [
    'Flask, a file name made harmless',
    'views.py',
    `@app.route('/files', methods=['POST'])
def show():
    name = secure_filename(request.form['name'])
    return open(name).read()
`,
  ],
  [
    'a decorator that is no route',
    'views.py',
    `@cache.get('names')
def show(uid: str):
    cursor.execute('SELECT * FROM u WHERE id=' + uid)
`,
  ],
];

const roots: TestRepo[] = [];
const snapshots = new Map<string, OpenSnapshot>();
const flowsOf = (name: string): string[] =>
  analyzeBoundaryDataflow({
    sourceId: REPO_ID,
    snapshot: snapshots.get(name) as OpenSnapshot,
  }).findings.map((f) => `${f.sinkKind}:${f.sinkLoc.startLine}`);

beforeAll(async () => {
  const files: [string, Files][] = [...REAL, ...HARMLESS].map(([name, path, text]) => [
    name,
    { [path]: text },
  ]);
  for (const [name, texts] of files) {
    const repo = new TestRepo(texts);
    roots.push(repo);
    snapshots.set(name, await repo.snapshot());
  }
}, 60_000);
afterAll(() => {
  for (const repo of roots) repo.remove();
});

describe('data flows of request handlers', () => {
  it.each(REAL)('finds: %s', (name, _path, _text, sink) => {
    expect(flowsOf(name)).toEqual([sink]);
  });

  it('follows a value from a handler into a function of another file', async () => {
    const repo = new TestRepo({
      'src/users.ts': `export async function findUser(
  db: Pool,
  id: string,
) {
  return db.query('SELECT * FROM u WHERE id=' + id);
}
`,
      'src/a.ts': `import { findUser } from './users.ts';
router.get('/u', async (req, res) => {
  res.json(await findUser(db, req.query.id));
});
`,
    });
    roots.push(repo);
    const report = analyzeBoundaryDataflow({
      sourceId: REPO_ID,
      snapshot: await repo.snapshot(),
    });
    expect(
      report.findings.map((f) => [f.sourceLoc, f.sinkLoc].map((l) => `${l.path}:${l.startLine}`)),
    ).toEqual([['src/a.ts:3', 'src/users.ts:5']]);
  });

  it('calls the command line by its name also in the function that is called', async () => {
    const repo = new TestRepo({
      'bin/clean.js': `function clean(dir) {
  execSync('rm -r ' + dir);
}
clean(process.argv[2]);
`,
    });
    roots.push(repo);
    const report = analyzeBoundaryDataflow({
      sourceId: REPO_ID,
      snapshot: await repo.snapshot(),
    });
    expect(report.findings.map((f) => [f.sourceKind, f.trace.at(-1)?.detail])).toEqual([
      ['cli', 'Untrusted cli input reaches shell execution sink'],
    ]);
  });

  it.each(HARMLESS)('says nothing about: %s', (name) => {
    expect(flowsOf(name)).toEqual([]);
  });
});
