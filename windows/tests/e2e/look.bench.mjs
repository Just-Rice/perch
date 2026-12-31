// How a page of type looks to the viewer on a slow link: the real app (--synthetic with ROOST_SYNTHETIC_PAGE: a page of small
// type instead of the pattern), the real host, a pretend link (host/src/netem.mjs) and the real website in Chrome. Each second it
// compares what is on the viewer's screen with the page itself: likeness (SSIM of the lightness, 1 = the same), as the browser
// draws the picture and as the page sharpens it (site/js/viewer/sharper.js). It measures, it doesn't pass or fail. On any OS:
//   (cd app && cargo build --release) && node tests/e2e/look.bench.mjs [seconds] [link, as ROOST_TEST_NETEM takes it]
//   e.g. node tests/e2e/look.bench.mjs 20 rate=1000,delay=30
// ROOST_BENCH_READING=1: read for 8 s, flicked on for 3, over and over (likeness only while it stands still).
// ROOST_BENCH_SHOT=<path>: the last picture, as the browser draws it above and as sharpened below, as a PNG.
// ROOST_BENCH_LOG=<path> keeps the app's and host's log.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { startStack, openPage, sleep } from '../site/lib/browser.mjs';
import { fromBase32, totp } from '../../host/src/totp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = process.env.ROOST_EXE || join(ROOT, 'app/target/release', process.platform === 'win32' ? 'roost.exe' : 'roost');
const SECONDS = Number(process.argv[2]) || 20, LINK = process.argv[3] ?? 'rate=1000,delay=30';
const W = 1920, H = 1080, LONG = 2700; // (three flicks go exactly once round the page)
const freePort = () => new Promise(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

const WORDS = 'The host finds viewers through public message brokers, connects over an encrypted path and checks every sign-in before any picture is sent. Reading small type on a remote screen depends on edges staying crisp.'.split(' ');
const words = (n, from) => Array.from({ length: n }, (_, i) => WORDS[((i + from) * 7 + (i >> 3)) % WORDS.length]).join(' ');
const PAGE = `<!doctype html><body style="margin:0;font:14px/1.5 sans-serif;color:#1b1b1b;background:#fff"><div style="background:#2b579a;color:#fff;padding:8px 16px">File&nbsp; Edit&nbsp; View&nbsp; Insert&nbsp; Format</div>
<div style="display:flex;gap:28px;padding:18px 40px">${[13, 14, 16].map((s, c) => `<div style="flex:1;font-size:${s}px">${Array.from({ length: 26 }, (_, k) => `${k % 5 ? '' : `<h2>Section ${c + 1}.${k / 5 + 1}</h2>`}<p>${words(44 + k % 9, k * 13 + c)} <a href="#">link ${k}</a></p>`).join('')}</div>`).join('')}</div>`;

// In the viewer's page: the page itself, and the likeness of what is shown to it.
// (`now` stands still: here a graphics card is made out of the CPU, too slow for the sharpening's own limit, which then stops it.)
const PROBE = `(async src => { const make = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return [c, c.getContext('2d', { willReadFrequently: true })]; };
  const img = new Image(); img.src = src; await img.decode(); const [, x] = make(${W}, ${H}); const { Sharper } = await import('./js/viewer/sharper.js');
  const light = from => { x.drawImage(from, 0, 0, from === img ? ${W} : from.videoWidth ?? from.width, from === img ? ${H} : from.videoHeight ?? from.height, 0, 0, ${W}, ${H}); const d = x.getImageData(0, 0, ${W}, ${H}).data, o = new Float32Array(${W * H}); for (let i = 0; i < o.length; i++) o[i] = .2126 * d[i * 4] + .7152 * d[i * 4 + 1] + .0722 * d[i * 4 + 2]; return o; };
  const was = light(img), v = document.getElementById('video');
  const like = a => { let s = 0, n = 0; for (let y = 0; y < ${H - 8}; y += 8) for (let X = 0; X < ${W - 8}; X += 8) { let A = 0, B = 0, AA = 0, BB = 0, AB = 0; for (let j = 0; j < 8; j++) for (let i = 0, p = (y + j) * ${W} + X; i < 8; i++, p++) { const u = a[p], w = was[p]; A += u; B += w; AA += u * u; BB += w * w; AB += u * w; }
    A /= 64; B /= 64; const va = AA / 64 - A * A, vb = BB / 64 - B * B; if (va < 4 && vb < 4) continue; s += (2 * A * B + 6.5) * (2 * (AB / 64 - A * B) + 58.5) / ((A * A + B * B + 6.5) * (va + vb + 58.5)); n++; } return s / n; };
  const sharp = new Sharper({ video: v, picture: () => ({ width: ${W}, height: ${H} }), software: true, now: () => 0 }); let frames = 0; const step = () => { frames++; v.requestVideoFrameCallback(step); }; v.requestVideoFrameCallback(step);
  window.__look = (shot) => { const plain = like(light(v)), n = frames; frames = 0; let ours = null, png = null; sharp.update(); if (sharp.on) { sharp._paint(); ours = like(light(sharp.canvas)); }
    if (shot) { const [c, k] = make(900, 640); k.imageSmoothingEnabled = false; const cut = (from, y) => { const [t, tx] = make(${W}, ${H}); tx.drawImage(from, 0, 0, ${W}, ${H}); k.drawImage(t, 40, 60, 450, 160, 0, y, 900, 320); }; cut(v, 0); if (sharp.on) { sharp._paint(); cut(sharp.canvas, 320); } png = c.toDataURL('image/png'); }
    sharp._off(); return { plain, ours, png, frames: n, w: v.videoWidth, h: v.videoHeight, kbps: window.__roost.viewer.status?.kbps }; }; return true; })`;

const home = mkdtempSync(join(tmpdir(), 'roost-look-'));
const setup = { port: await freePort(), key: randomBytes(32).toString('base64url') };
const api = async (action, body) => {
  const r = await fetch(`http://127.0.0.1:${setup.port}/api/${action}`, body === undefined ? { headers: { 'X-Roost-Key': setup.key } } : {
    method: 'POST', headers: { 'X-Roost-Key': setup.key, 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${setup.port}` }, body: JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw new Error(`${action}: ${j.error}`); return j;
};
let secret; const used = new Set();
const freshCode = async () => { for (;;) { const s = Math.floor(Date.now() / 30000); if (!used.has(s)) { used.add(s); return totp(secret, Date.now()); } await sleep(500); } };

const stack = await startStack();
let roost, log = '';
try {
  const paper = await openPage(stack, null, { view: { width: W, height: LONG, mobile: false } });
  await paper.eval(`document.documentElement.innerHTML = ${JSON.stringify(PAGE)}`);
  const png = (await paper.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: W, height: LONG, scale: 1 } })).data;
  writeFileSync(join(home, 'page.png'), Buffer.from(png, 'base64'));
  await paper.close?.();
  const reading = process.env.ROOST_BENCH_READING === '1';
  const born = performance.now();
  roost = spawn(APP, ['--synthetic', '--no-ui', '--echo-input', '--node', process.execPath, '--host', join(ROOT, 'host/src/main.mjs')], {
    env: { ...process.env, ROOST_TEST: '1', ROOST_HOME: home, ROOST_SECRETS: 'file', ROOST_BROKERS: stack.broker.url, ROOST_ICE: 'none', ROOST_TEST_NETEM: LINK,
      ROOST_SYNTHETIC_PAGE: join(home, 'page.png'), ...(reading ? { ROOST_SYNTHETIC_READING: '1' } : {}),
      ROOST_TEST_ORIGIN: `http://localhost:${stack.port}`, ROOST_RP_ID: 'localhost', ROOST_SITE: `${stack.base}connect.html`,
      ROOST_SETUP_PORT: String(setup.port), ROOST_SETUP_KEY: setup.key }, stdio: ['ignore', 'pipe', 'pipe'] });
  roost.stdout.on('data', d => { log += d; }); roost.stderr.on('data', d => { log += d; });
  for (let i = 0; ; i++) { try { if ((await api('state')).rendezvous?.some(b => b.connected)) break; } catch {} if (i > 150) throw new Error('Roost did not come up'); await sleep(200); }
  secret = fromBase32((await api('totpStart', {})).result.secret);
  await api('totpConfirm', { code: await freshCode() });
  const { result: pairing } = await api('pairStart', {});
  const page = await openPage(stack, pairing.link.replace('connect.html#', `connect.html?test=1&brokers=${encodeURIComponent(stack.broker.url)}#`), { name: 'look', view: { width: W, height: H, mobile: false } });
  await page.waitScreen('pair', { timeoutMs: 20000 }); await page.click('#btnCreate');
  await page.waitScreen('code', { timeoutMs: 20000 }); await page.click('#code'); await page.type(await freshCode());
  const typed = performance.now();
  await page.waitScreen('viewer', { timeoutMs: 20000 });
  await page.waitFor(`document.getElementById('video').videoWidth > 0`, { timeoutMs: 20000, what: 'the picture' });
  console.log(`${LINK}: the first picture ${Math.round(performance.now() - typed)} ms after the code`);
  await page.eval(`${PROBE}('data:image/png;base64,${png}')`);
  console.log(' s   picture     fps  kbit/s  as the browser draws it   sharpened');
  let last;
  for (let i = 1; i <= SECONDS; i++) {
    const end = i === SECONDS;
    await sleep(Math.max(0, typed + 1000 * (i + 1) - performance.now()));
    last = await page.eval(`window.__look(${end && !!process.env.ROOST_BENCH_SHOT})`);
    const f = v => (v === null ? '     –' : v.toFixed(3).padStart(6));
    console.log(`${String(i).padStart(2)}  ${`${last.w}x${last.h}`.padEnd(10)} ${String(last.frames).padStart(4)}  ${String(last.kbps ?? '').padStart(6)}  ${f(last.plain).padStart(18)}  ${f(last.ours).padStart(16)}`);
  }
  if (last.png) writeFileSync(process.env.ROOST_BENCH_SHOT, Buffer.from(last.png.split(',')[1], 'base64'));
} catch (e) { console.log(log.slice(-3000)); throw e; } finally {
  if (process.env.ROOST_BENCH_LOG) writeFileSync(process.env.ROOST_BENCH_LOG, log);
  await stack.closePages();
  roost?.kill('SIGTERM');
  await sleep(500);
  roost?.kill('SIGKILL');
  await stack.close();
  rmSync(home, { recursive: true, force: true });
}
process.exit(0);
