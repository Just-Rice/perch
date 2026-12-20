// Puts the two websites together for the relay to serve from its own address, the same way GitHub Pages has them:
// Perch's (mac/site/) at /, Roost's (windows/site/) at /windows/. Wrangler runs this before `wrangler dev` and
// `wrangler deploy` (wrangler.toml, [build]); the result, .site/, isn't kept in git.
//
// In the repository, the websites are two folders up. A copy made by the "Deploy to Cloudflare" button holds this
// folder alone (Cloudflare treats it as the root of a new repository), so there the websites are downloaded from the
// project's main branch on GitHub instead. If even that fails, the relay still deploys: it serves a short page that
// points to the official website, and relaying works as before.
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '.site');
const ARCHIVE = 'https://codeload.github.com/Just-Rice/perch/tar.gz/refs/heads/main';

// The folder holding mac/site and windows/site: the repository this file is in, or a download of it.
async function siteRoot() {
  const root = join(here, '..', '..');
  if (existsSync(join(root, 'mac', 'site', 'connect.html')) && existsSync(join(root, 'windows', 'site', 'connect.html'))) {
    return root;
  }
  console.log(`build-site: the websites aren't next to this folder; downloading them from ${ARCHIVE}`);
  const res = await fetch(ARCHIVE, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const dir = mkdtempSync(join(tmpdir(), 'perch-site-'));
  const file = join(dir, 'perch.tar.gz');
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  // The archive's one top folder (perch-main/) is dropped, so the websites land in dir/mac/site and dir/windows/site.
  execFileSync('tar', ['-xzf', file, '-C', dir, '--strip-components=1', '--wildcards', '*/mac/site', '*/windows/site']);
  return dir;
}

function placeholder(reason) {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'index.html'), `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Perch relay</title>
<p>This is a relay for <a href="https://just-rice.github.io/perch/">Perch</a> and
<a href="https://just-rice.github.io/perch/windows/">Roost</a>. It passes encrypted data along and can't see anything.</p>
<p>The website couldn't be added to this relay when it was built (${String(reason).replace(/[<&>]/g, '')}), so sign in
on the official website instead.</p>
`);
}

rmSync(out, { recursive: true, force: true });
try {
  const root = await siteRoot();
  cpSync(join(root, 'mac', 'site'), out, { recursive: true });
  cpSync(join(root, 'windows', 'site'), join(out, 'windows'), { recursive: true });
} catch (e) {
  console.warn(`build-site: ${e.message}; the relay will serve a short page instead of the website.`);
  rmSync(out, { recursive: true, force: true });
  placeholder(e.message);
}
