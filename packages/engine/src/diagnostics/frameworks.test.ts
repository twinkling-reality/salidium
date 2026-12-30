import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { analyzeBoundaryDataflow } from './dataflow.ts';

/*
 * How the usual frameworks hand a request over, and beside each way the same code written safely.
 * A row holds a name, the path and the text of a file, and the kind and the line of each flow in it.
 */
type Row = readonly [name: string, path: string, text: string, flows?: readonly string[]];

const NEXT: readonly Row[] = [
  [
    'the search parameters of the address in a route',
    'app/api/find/route.ts',
    `export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get('q');
  return Response.json(await sql.unsafe(\`select * from u where name = '\${q}'\`));
}
`,
    ['sql:3'],
  ],
  [
    'the parameters of a route, which are a promise',
    'src/app/api/u/[id]/route.ts',
    `export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  await db.query('DELETE FROM u WHERE id = ' + id);
  return new Response(null, { status: 204 });
}
`,
    ['sql:6'],
  ],
  [
    'the parameters of a route in the context',
    'app/api/f/[name]/route.ts',
    `export async function GET(request: Request, context: Context) {
  const text = await fs.readFile('files/' + context.params.name, 'utf8');
  return new Response(text);
}
`,
    ['fs-path:2'],
  ],
  [
    'a route that is an arrow function',
    'app/api/f/[name]/route.ts',
    `export const GET = async (req: NextRequest, { params }: Props) => {
  const { name } = await params;
  return new Response(await fs.readFile('files/' + name, 'utf8'));
};
`,
    ['fs-path:3'],
  ],
  [
    'the search parameters of a page',
    'app/find/page.tsx',
    `export default async function Page({ searchParams }: Props) {
  const { q } = await searchParams;
  const rows = await db.query(\`SELECT * FROM u WHERE name = '\${q}'\`);
  return <List rows={rows} />;
}
`,
    ['sql:3'],
  ],
  [
    'the properties of a page',
    'app/u/[id]/page.tsx',
    `export default async function Page(props: Props) {
  const params = await props.params;
  const rows = await db.query('SELECT * FROM u WHERE id = ' + params.id);
  return <List rows={rows} />;
}
`,
    ['sql:3'],
  ],
  [
    'the context of getServerSideProps',
    'pages/u/[id].tsx',
    `export async function getServerSideProps({ query }: Context) {
  const rows = await db.query('SELECT * FROM u WHERE id = ' + query.id);
  return { props: { rows } };
}
`,
    ['sql:2'],
  ],
  [
    'getServerSideProps as an arrow function',
    'pages/u/[id].tsx',
    `export const getServerSideProps: GetServerSideProps = async (context) => {
  const { id } = context.query;
  const rows = await db.query('SELECT * FROM u WHERE id = ' + id);
  return { props: { rows } };
};
`,
    ['sql:3'],
  ],
  [
    'the parameters taken apart in two levels, in a page that is exported by its name',
    'app/blog/[slug]/page.jsx',
    `const Page = async ({ params: { slug }, searchParams: { sort: by } }) => {
  const rows = await db.query('SELECT * FROM post ORDER BY ' + by);
  const text = readFileSync('posts/' + decodeURIComponent(slug), 'utf8');
  return <Post text={text} rows={rows} />;
};
export default Page;
`,
    ['sql:2', 'fs-path:3'],
  ],
  // Harmless.
  [
    'a query that is built by a tag',
    'app/find/page.tsx',
    `export default async function Page({ searchParams }: Props) {
  const { q } = await searchParams;
  const rows = await sql\`select * from u where name = \${q}\`;
  return <List rows={rows} />;
}
`,
  ],
  [
    'a bound parameter',
    'app/api/u/[id]/route.ts',
    `export async function GET(_: Request, { params }: Props) {
  const { id } = await params;
  return Response.json(await db.query('SELECT * FROM u WHERE id = $1', [id]));
}
`,
  ],
  [
    'a number',
    'app/u/[id]/page.tsx',
    `export default async function Page({ params }: Props) {
  const id = Number((await params).id);
  const rows = await db.query(\`SELECT * FROM u WHERE id = \${id}\`);
  return <List rows={rows} />;
}
`,
  ],
  [
    'the text of a page beside its parameter, which Next.js keeps encoded',
    'app/blog/[slug]/page.tsx',
    `export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const text = readFileSync(join('posts', \`\${slug}.md\`), 'utf8');
  return <Post text={text} />;
}
`,
  ],
  [
    'a request to a fixed host',
    'app/u/[id]/page.tsx',
    `export default async function Page({ params }: Props) {
  const { id } = await params;
  const one = await fetch(\`https://api.example.com/users/\${id}\`);
  const two = await fetch(\`\${process.env.API_URL}/users/\${id}\`);
  const three = await fetch('https://api.example.com/users/' + id);
  const four = await fetch(API + '/users/' + id);
  return <List all={[one, two, three, four]} />;
}
`,
  ],
  [
    'what is found under the parameter, in the page or in a function of the project',
    'app/blog/[slug]/page.tsx',
    `async function load(slug: string) {
  const site = await db.find(slug);
  return fetch(site.address);
}
export default async function Page({ params }: Props) {
  const { slug } = await params;
  const post = await getPost(slug);
  const other = posts.find((p) => p.slug === slug);
  const more = await fetch(addressOf(slug));
  await load(slug);
  const about = { '@type': 'Post', name: post.title };
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: JSON.stringify(about) }} />
      <div dangerouslySetInnerHTML={{ __html: post.html }} />
      <div dangerouslySetInnerHTML={{ __html: other.html }} />
    </>
  );
}
`,
  ],
  [
    'the key of a store',
    'app/u/[id]/page.tsx',
    `export default async function Page({ params }: Props) {
  const { id } = await params;
  const user = await db.get(\`user:\${id}\`);
  return <User user={user} />;
}
`,
  ],
  [
    'a function of the same shape that is no page',
    'src/lib/page.ts',
    `export default async function Page({ params }: Props) {
  return db.query('SELECT * FROM u WHERE id = ' + params.id);
}
`,
  ],
  [
    'getStaticProps, which runs when the site is built',
    'pages/u/[id].tsx',
    `export async function getStaticProps({ params }: Context) {
  return { props: { text: readFileSync('posts/' + params.id, 'utf8') } };
}
`,
  ],
  [
    'another function in the file of a route',
    'app/api/u/route.ts',
    `function read({ params }: Options) {
  return db.query('SELECT * FROM ' + params.table);
}
export const GET = () => read({ params: { table: 'u' } });
`,
  ],
];

const NEST: readonly Row[] = [
  [
    'a parameter of the address',
    'src/a.controller.ts',
    `@Controller('u')
export class UserController {
  @Get(':id')
  show(@Param('id') id: string) {
    return this.db.query('SELECT * FROM u WHERE id = ' + id);
  }
}
`,
    ['sql:5'],
  ],
  [
    'the query and the body, over several lines',
    'src/a.controller.ts',
    `@Controller('u')
export class UserController {
  @Post()
  async run(
    @Query('dir') dir: string,
    @Body() body: RunDto,
    @Body('name') name: string,
  ) {
    execSync('ls ' + dir);
    execSync(\`ls \${body.path}\`);
    execSync('ls ' + name);
  }
}
`,
    ['shell:9', 'shell:10', 'shell:11'],
  ],
  [
    'the query as one object that is taken apart',
    'src/a.controller.ts',
    `@Controller('u')
export class UserController {
  @Get()
  list(@Query() { sort, page }: FreeQuery) {
    return this.db.query('SELECT * FROM u ORDER BY ' + sort);
  }
}
`,
    ['sql:5'],
  ],
  [
    'a query with a value when it is missing',
    'src/a.controller.ts',
    `@Controller('u')
export class UserController {
  @Get()
  list(@Query('sort', new DefaultValuePipe('id')) sort: string) {
    return this.db.query(\`SELECT * FROM u ORDER BY \${sort}\`);
  }
}
`,
    ['sql:5'],
  ],
  // Harmless, but for the field that nothing checks.
  [
    'the fields of a class that its decorators check',
    'src/a.controller.ts',
    `class ListQuery {
  @IsOptional()
  @IsIn(['id', 'name'])
  sort?: string;

  @IsInt() @Min(0) page: number;

  @IsString()
  name: string;
}

@Controller('u')
export class UserController {
  @Get()
  list(@Query() query: ListQuery, @Query() { sort, name: called }: ListQuery) {
    this.db.query(\`SELECT * FROM u ORDER BY \${query.sort} OFFSET \${query.page}\`);
    this.db.query('SELECT * FROM u ORDER BY ' + sort);
    this.db.query('SELECT * FROM u WHERE name = ' + query.name);
    this.db.query('SELECT * FROM u WHERE name = ' + called);
  }
}
`,
    ['sql:18', 'sql:19'],
  ],
  [
    'a number that a pipe makes',
    'src/a.controller.ts',
    `@Controller('u')
export class UserController {
  @Get(':id')
  show(@Param('id', ParseIntPipe) id: number, @Query('of', new ParseUUIDPipe()) of: string) {
    return this.db.query(\`SELECT * FROM u WHERE id = \${id} AND of = '\${of}'\`);
  }
}
`,
  ],
  [
    'a value with the type of a number',
    'src/a.controller.ts',
    `@Controller('u')
export class UserController {
  @Get()
  list(@Query('page') page: number, @Query('all') all?: boolean) {
    return this.db.query(\`SELECT * FROM u LIMIT 10 OFFSET \${page} -- \${all}\`);
  }
}
`,
  ],
  [
    'a pipe of the project that checks it',
    'src/a.controller.ts',
    `@Controller('u')
export class UserController {
  @Get()
  list(@Query('sort', new SortPipe(['id', 'name'])) sort: string) {
    return this.db.query(\`SELECT * FROM u ORDER BY \${sort}\`);
  }
}
`,
  ],
  [
    'a bound parameter and what the server itself gives',
    'src/a.controller.ts',
    `@Controller('u')
export class UserController {
  @Get(':id')
  show(@Param('id') id: string, @Inject('TABLE') table: string) {
    return this.db.query('SELECT * FROM ' + table + ' WHERE id = $1', [id]);
  }
}
`,
  ],
  [
    'what is found under the parameter',
    'src/a.controller.ts',
    `@Controller('hook')
export class HookController {
  @Post(':id')
  async call(@Param('id') id: string) {
    const hook = await this.hooks.findOne({ where: { id } });
    const { address } = await this.hooks.get(id);
    await fetch(hook.address);
    await fetch(address);
  }
}
`,
  ],
  [
    'a decorator of the same name in a class that is no controller',
    'src/query.ts',
    `export class Search {
  run(@Param('id') id: string) {
    return this.db.query('SELECT * FROM u WHERE id = ' + id);
  }
}
`,
  ],
];

const go = (body: string, more = '') => `package main

import "net/http"

${more}${body}`;

const GO: readonly Row[] = [
  [
    'the query and a parameter in gin',
    'main.go',
    go(`func run(c *gin.Context) {
	name := c.Query("name")
	exec.Command("sh", "-c", "ls "+name).Run()
	exec.Command("sh", "-c", "ls "+c.Param("id")).Run()
}
`),
    ['shell:7', 'shell:8'],
  ],
  [
    'a handler that is written inside the call, and another name for the context',
    'main.go',
    go(`func main() {
	r := gin.Default()
	r.GET("/u/:id", func(ctx *gin.Context) {
		id := ctx.Param("id")
		rows, err := db.Query("SELECT * FROM u WHERE id = " + id)
	})
}
`),
    ['sql:9'],
  ],
  [
    'echo and fiber',
    'main.go',
    go(`func show(c echo.Context) error {
	return db.QueryRow("SELECT * FROM u WHERE id = " + c.QueryParam("id")).Scan(&u)
}

func file(c echo.Context) error {
	b, err := os.ReadFile("files/" + c.QueryParam("name"))
	return c.Blob(200, "text/plain", b)
}

func list(c *fiber.Ctx) error {
	b, err := os.ReadFile("files/" + c.Query("name"))
	return c.Send(b)
}
`),
    ['sql:6', 'fs-path:10', 'fs-path:15'],
  ],
  [
    'a parameter that can come once or several times',
    'app/find/page.tsx',
    `export default async function Page({ searchParams }: Props) {
  const all = await searchParams;
  const q = Array.isArray(all.q) ? all.q[0] : all.q;
  const by = typeof all.by === 'string' ? all.by : 'name';
  const rows = await db.execute(\`select * from t where name = '\${q}'\`);
  const more = await db.execute(\`select * from t order by \${by}\`);
  return <List rows={rows} more={more} />;
}
`,
    ['sql:5', 'sql:6'],
  ],
  [
    'the rest of the address behind a star',
    'main.go',
    go(`func main() {
	r := gin.Default()
	r.GET("/files/*path", func(c *gin.Context) {
		b, err := os.ReadFile("files" + c.Param("path"))
		db.Query("SELECT * FROM u WHERE id = " + c.Param("id"))
	})
}
`),
    ['sql:9', 'fs-path:8'],
  ],
  [
    'the path of the address',
    'main.go',
    go(`func show(w http.ResponseWriter, r *http.Request) {
	b, err := os.ReadFile("files/" + r.URL.Path)
	w.Write(b)
}
`),
    ['fs-path:6'],
  ],
  [
    'the path without its beginning, and another name for the request',
    'main.go',
    go(`func show(w http.ResponseWriter, req *http.Request) {
	name := strings.TrimPrefix(req.URL.Path, "/files/")
	b, err := os.ReadFile(filepath.Join(dir, name))
	exec.Command("sh", "-c", "ls "+req.URL.Query().Get("dir")).Run()
}
`),
    ['shell:8', 'fs-path:7'],
  ],
  [
    'the query into each of the three',
    'main.go',
    go(`func show(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	b, err := os.ReadFile(q.Get("file"))
	exec.Command("sh", "-c", "ls "+q.Get("dir")).Run()
	rows, err := db.QueryContext(r.Context(), "SELECT * FROM u WHERE id = "+q.Get("id"))
	rows, err = db.Query(fmt.Sprintf("SELECT * FROM u WHERE id = %s", q.Get("id")))
}
`),
    ['shell:8', 'sql:9', 'sql:10', 'fs-path:7'],
  ],
  [
    'a wildcard of the standard library',
    'main.go',
    go(`func show(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	db.ExecContext(ctx, "DELETE FROM u WHERE id = "+id)
}
`),
    ['sql:7'],
  ],
  [
    'a function that gives back a handler, and one that is passed on',
    'main.go',
    go(`func show(db *sql.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := r.FormValue("id")
		db.Query("SELECT * FROM u WHERE id = " + id)
	}
}

func main() {
	http.HandleFunc("/x", func(w http.ResponseWriter, r *http.Request) {
		target := strings.TrimPrefix(r.URL.Path, "/proxy/")
		http.Get("https://" + target)
		http.Get(upstream + r.URL.Path)
	})
}
`),
    ['sql:8', 'ssrf:15'],
  ],
  // Harmless.
  [
    'a path that is cleaned from its beginning, and one that has to be local',
    'main.go',
    go(`func show(w http.ResponseWriter, r *http.Request) {
	b, err := os.ReadFile(filepath.Join("files", filepath.Clean("/"+r.URL.Path)))
	name := path.Clean("/" + r.URL.Query().Get("name"))
	b, err = os.ReadFile("files" + name)
	other := r.URL.Query().Get("other")
	if !filepath.IsLocal(other) {
		http.Error(w, "no", 400)
		return
	}
	b, err = os.ReadFile(other)
}
`),
  ],
  [
    'a path without two dots, and one that begins with its folder',
    'main.go',
    go(`func show(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Path
	if strings.Contains(name, "..") {
		http.Error(w, "no", 400)
		return
	}
	b, err := os.ReadFile("files/" + name)
}

func other(w http.ResponseWriter, r *http.Request) {
	name := filepath.Join(root, r.URL.Path)
	if !strings.HasPrefix(name, root) {
		http.Error(w, "no", 400)
		return
	}
	b, err := os.ReadFile(name)
}
`),
  ],
  [
    'a bound parameter, a number and a program without a shell',
    'main.go',
    go(`func show(c *gin.Context) {
	db.Query("SELECT * FROM u WHERE id = $1", c.Query("id"))
	db.QueryContext(ctx, "SELECT * FROM u WHERE id = $1", c.Param("id"))
	exec.Command("git", "log", c.Query("ref")).Run()
	n, err := strconv.Atoi(c.Param("id"))
	db.Query(fmt.Sprintf("SELECT * FROM u WHERE id = %d", n))
}
`),
  ],
  [
    'a question to a database that is called like the context',
    'main.go',
    go(`func names(c *sql.DB) string {
	name := c.Query("SELECT name FROM u")
	other := c.Query("name")
	exec.Command("sh", "-c", "ls "+name+other).Run()
	return name
}
`),
  ],
  [
    'a file name of one part of the address, where gin, echo and fiber let no / through',
    'main.go',
    go(`func show(c *gin.Context) {
	b, err := os.ReadFile("files/" + c.Param("name") + ".json")
	name := c.Param("name")
	b, err = os.ReadFile(filepath.Join(dir, name))
}

func one(c echo.Context) error {
	b, err := os.ReadFile("files/" + c.Param("name"))
	return c.Blob(200, "text/plain", b)
}

func list(c *fiber.Ctx) error {
	b, err := os.ReadFile("files/" + c.Params("name"))
	return c.Send(b)
}
`),
  ],
  [
    'what is found under the parameter, and a part of it that is cleaned',
    'main.go',
    go(`func show(c *gin.Context) {
	file := files.Find(c.Param("id"))
	b, err := os.ReadFile(file.Path)
	id := clean.UID(c.Param("id"))
	b, err = os.ReadFile(filepath.Join(dir, id+".jpg"))
}
`),
  ],
  [
    'a request that is sent',
    'client.go',
    go(`func (t *cache) RoundTrip(req *http.Request) (*http.Response, error) {
	b, err := os.ReadFile("cache/" + req.URL.Path)
	return read(b), err
}
`),
  ],
];

const RUST: readonly Row[] = [
  [
    'the query of axum, taken apart in the signature',
    'src/main.rs',
    `async fn run(Query(q): Query<Params>) -> String {
    let out = Command::new("sh").arg("-c").arg(q.cmd).output().unwrap();
    String::new()
}
`,
    ['shell:2'],
  ],
  [
    'the path and the state of axum, over several lines',
    'src/main.rs',
    `pub async fn show(
    State(pool): State<PgPool>,
    Path(name): Path<String>,
) -> Result<String, Error> {
    let text = std::fs::read_to_string(format!("files/{}", name))?;
    Ok(text)
}
`,
    ['fs-path:5'],
  ],
  [
    'two parts of the path and the whole name of the type',
    'src/main.rs',
    `async fn show(axum::extract::Path((user, file)): axum::extract::Path<(u32, String)>) -> String {
    std::fs::read_to_string(format!("files/{}", file)).unwrap()
}
`,
    ['fs-path:2'],
  ],
  [
    'a value that stands inside the text of format!, and a command over several lines',
    'src/main.rs',
    `pub(crate) async fn show(
    Extension(db): Extension<PgPool>,
    Json(body): Json<Search>,
    Form(Dir { dir, .. }): Form<Dir>,
) -> impl IntoResponse {
    let name = body.name;
    let rows = sqlx::query(&format!("SELECT * FROM u WHERE name = '{name}'")).fetch_all(&db).await;
    let out = Command::new("sh")
        .arg("-c")
        .arg(&dir)
        .output();
}
`,
    ['sql:7', 'shell:8'],
  ],
  // Harmless.
  [
    'a number, a bound parameter and a program without a shell',
    'src/main.rs',
    `async fn show(Path(id): Path<u32>, Query(q): Query<Params>, State(db): State<Db>) -> String {
    let text = std::fs::read_to_string(format!("files/{}", id)).unwrap();
    let rows = sqlx::query("SELECT * FROM u WHERE name = $1").bind(q.name).fetch_all(&db).await;
    let out = Command::new("git").arg("log").arg(q.name).output();
    text
}
`,
  ],
  [
    'the last part of a path',
    'src/main.rs',
    `async fn show(Path(name): Path<String>) -> String {
    let name = std::path::Path::new(&name).file_name().unwrap();
    std::fs::read_to_string(std::path::Path::new("files").join(name)).unwrap()
}
`,
  ],
];

const KOA_AND_ANSWERS: readonly Row[] = [
  [
    'the query of Koa in raw SQL',
    'src/a.js',
    `router.get('/u', async (ctx) => {
  const id = ctx.query.id;
  ctx.body = await db.raw('select * from u where id = ' + id);
});
`,
    ['sql:3'],
  ],
  [
    'an answer that sends the browser to an address of the request',
    'src/a.js',
    `app.get('/a', (req, res) => {
  res.redirect(req.query.next);
});
app.get('/b', (req, res) => {
  const next = req.query.next || '/';
  res.redirect(302, next);
});
router.get('/c', (ctx) => {
  ctx.redirect(\`\${ctx.query.to}?done=1\`);
});
`,
    ['open-redirect:2', 'open-redirect:6', 'open-redirect:9'],
  ],
  [
    'an address of the request that a function sends the browser to or asks',
    'src/a.js',
    `function send(res, to) {
  res.redirect(to);
}
function load(address) {
  return fetch(address);
}
app.get('/a', async (req, res) => {
  const { next, host } = req.query;
  await load(\`https://\${host}/users\`);
  send(res, next);
  send(res, '/users/' + next);
  await load('https://api.example.com/users/' + next);
});
`,
    ['ssrf:5', 'open-redirect:2'],
  ],
  // Harmless.
  [
    'raw SQL with a bound parameter',
    'src/a.js',
    `router.get('/u', async (ctx) => {
  ctx.body = await db.raw('select * from u where id = ?', [ctx.query.id]);
});
`,
  ],
  [
    'an address on the same host',
    'src/a.js',
    `app.get('/a/:id', (req, res) => {
  res.redirect('/users/' + req.params.id);
  res.redirect(301, \`/users/\${req.params.id}\`);
  res.redirect(\`https://example.com/?q=\${req.query.q}\`);
  res.redirect(\`\${BASE}/users/\${req.params.id}\`);
  res.redirect(url.format({ pathname: '/users', query: req.query }));
  res.redirect(req.query.ok ? '/yes' : '/no');
});
`,
  ],
  [
    'a request to a fixed host, with the address in a const or not',
    'src/a.js',
    `app.get('/a/:id', async (req, res) => {
  const address = \`https://api.example.com/users/\${req.params.id}\`;
  const one = await fetch(address);
  const two = await fetch(\`\${API}/users/\${req.params.id}\`);
  const id = req.params.id;
  const three = await axios.get('https://api.example.com/users/' + id);
  res.json([one, two, three]);
});
`,
  ],
  [
    'an address that was checked',
    'src/a.js',
    `app.get('/a', (req, res) => {
  const next = req.query.next;
  if (!next.startsWith('/')) return res.sendStatus(400);
  res.redirect(next);
});
app.get('/b', (req, res) => {
  const next = String(req.query.next).startsWith('/') ? req.query.next : '/';
  res.redirect(next);
});
app.get('/c', (req, res) => {
  if (PLACES.includes(req.query.next)) res.redirect(req.query.next);
  else res.redirect('/');
});
app.get('/d', (req, res) => {
  const to = new URL(req.query.next, 'https://example.com');
  if (to.origin !== 'https://example.com') return res.sendStatus(400);
  res.redirect(to.href);
});
app.get('/e', (req, res) => {
  res.redirect(safeNext(req.query.next));
});
`,
  ],
  [
    'back to where the browser came from, and to the same address in another form',
    'src/a.js',
    `app.use((req, res, next) => {
  res.redirect(req.headers.referer || '/');
  res.redirect(req.url + '/');
  res.redirect(301, 'https://' + req.headers.host + req.url);
});
`,
  ],
];

const PYTHON: readonly Row[] = [
  [
    'a request that is read with pickle',
    'app.py',
    `@app.route('/x', methods=['POST'])
def x():
    return pickle.loads(request.data)
`,
    ['dynamic-exec:3'],
  ],
  [
    'the other ways to a pickle',
    'app.py',
    `@app.route('/x', methods=['POST'])
def x():
    body = request.get_data()
    one = pickle.loads(body)
    two = pickle.loads(base64.b64decode(request.cookies['cart']))
    three = pickle.load(request.files['cart'])
`,
    ['dynamic-exec:4', 'dynamic-exec:5', 'dynamic-exec:6'],
  ],
  // Harmless.
  [
    'JSON of a request, and a pickle of the server',
    'app.py',
    `@app.route('/x', methods=['POST'])
def x():
    body = json.loads(request.data)
    known = pickle.loads(cache.get('known'))
    saved = pickle.dumps(request.data)
    return jsonify(known)
`,
  ],
  [
    'the ending of the name of a file, and a sum of its content',
    'app.py',
    `@app.route('/x', methods=['POST'])
def x():
    sent = request.files['file']
    ending = os.path.splitext(sent.filename)[1]
    total = hashlib.sha256(request.get_data()).hexdigest()
    with open(os.path.join(FOLDER, uuid4().hex + ending), 'wb') as out:
        out.write(sent.read())
    open(os.path.join(FOLDER, total))
`,
  ],
  [
    'a pickle whose signature was checked',
    'app.py',
    `@app.route('/x', methods=['POST'])
def x():
    body = request.data
    if not hmac.compare_digest(sign(body), request.headers['X-Signature']):
        abort(403)
    return pickle.loads(body)

@app.route('/y')
def y():
    return pickle.loads(signer.unsign(request.cookies['cart']))
`,
  ],
];

const ALL: readonly (readonly [group: string, rows: readonly Row[]])[] = [
  ['Next.js', NEXT],
  ['NestJS', NEST],
  ['Go', GO],
  ['axum', RUST],
  ['Koa and redirects', KOA_AND_ANSWERS],
  ['pickle', PYTHON],
];

let repo: TestRepo;
let snapshot: OpenSnapshot;
beforeAll(async () => {
  const files: Files = {};
  for (const [group, rows] of ALL)
    for (const [name, path, text] of rows) files[`${folder(group, name)}/${path}`] = text;
  repo = new TestRepo(files);
  snapshot = await repo.snapshot();
}, 60_000);
afterAll(() => repo?.remove());

const folder = (group: string, name: string) => `${group} ${name}`.replace(/\W+/g, '-');

describe.each(ALL)('data flows of %s', (group, rows) => {
  for (const [name, path, , flows = []] of rows)
    it(name, () => {
      const report = analyzeBoundaryDataflow({
        sourceId: REPO_ID,
        snapshot,
        targetPaths: [`${folder(group, name)}/${path}`],
      });
      expect(report.findings.map((f) => `${f.sinkKind}:${f.sinkLoc.startLine}`)).toEqual(flows);
    });
});
