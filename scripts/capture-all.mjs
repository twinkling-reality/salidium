/*
 * Takes every picture of the README and the documentation again, with one command.
 *
 *   pnpm capture            builds the product, takes all pictures and puts them into the site
 *   pnpm capture FOLDER     the same, but the pictures go into FOLDER and the site stays as it is
 *
 * The three scripts it runs each take their own part and can be run alone. Here they first write
 * into a folder of their own, and the site gets the pictures only when all three have worked. A
 * site with half of its pictures from an earlier version shows two products.
 *
 * Every script runs to its end, also when one before it failed, so that one run names everything
 * that has to follow a changed page.
 */
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const PUBLIC = here('../apps/site/public/');
const INDEX = here('../apps/site/app/docs/shots.json');

const folder = process.argv[2] ? resolve(process.argv[2]) : undefined;
const out = folder ?? (await mkdtemp(join(tmpdir(), 'salidium-pictures-')));
const docs = join(out, 'docs');
await mkdir(docs, { recursive: true });

const failed = [
  ['capture-demo.mjs', out],
  ['capture-docs.mjs', docs],
  ['capture-tour.mjs', out],
].filter(([script, target]) => {
  console.log(`\n${script}`);
  return spawnSync(process.execPath, [here(script), target], { stdio: 'inherit' }).status !== 0;
});

if (failed.length > 0) {
  console.error(
    `\n${failed.map(([script]) => script).join(' and ')} failed. ${
      folder ? '' : 'The site keeps the pictures it has. '
    }What was taken is in ${out}`,
  );
  process.exit(1);
}

if (folder) {
  console.log(`\nAll pictures are in ${out}`);
} else {
  const pictures = async (from) =>
    (await readdir(from)).filter((name) => /\.(png|gif)$/.test(name));
  for (const name of await pictures(out)) await copyFile(join(out, name), join(PUBLIC, name));
  // A picture of the documentation carries a hash of its bytes in its name, so an old one goes.
  const fresh = await pictures(docs);
  for (const name of await pictures(join(PUBLIC, 'docs')))
    if (!fresh.includes(name)) await rm(join(PUBLIC, 'docs', name));
  for (const name of fresh) await copyFile(join(docs, name), join(PUBLIC, 'docs', name));
  await copyFile(join(docs, 'shots.json'), INDEX);
  await rm(out, { recursive: true, force: true });
  console.log('\nAll pictures of the site are new. Look at them before you commit.');
}
