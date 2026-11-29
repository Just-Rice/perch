// How long a picture takes from the Mac to the viewer's screen, measured end to end on this Mac: the real app
// (--synthetic: VideoToolbox encodes a moving test picture that carries the wall-clock time it was made), the real
// host and the real website in Chrome. The page reads that time back from every frame it shows
// (requestVideoFrameCallback) and compares it with when the frame is shown.
//
// Not part of the test suite (it measures, it doesn't pass or fail). Build the app first, then:
//   swift build -c release --package-path host/app && node tests/e2e/latency.bench.mjs [seconds per preset] [presets…]
// Prints, for each quality preset, the delay (median, 95th percentile, worst), frames shown a second, the picture size,
// and where Chrome spent its time (jitter buffer, decode). PERCH_BENCH_JSON=path also writes the numbers as JSON.
// PERCH_TEST_NETEM puts a pretend link between the Mac and Chrome (host/node/src/netem.mjs), e.g.
//   PERCH_TEST_NETEM=rate=3000,delay=20,jitter=10 node tests/e2e/latency.bench.mjs 40 balanced
// and the run then also prints, each second, what arrived (kbit/s) and the picture's height, and the host's bitrate
// decisions.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { startStack, openPage, sleep } from '../site/lib/browser.mjs';
import { fromBase32, totp } from '../../host/node/src/totp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = process.env.PERCH_E2E_APP ? join(process.env.PERCH_E2E_APP, 'Contents/MacOS/Perch') : join(ROOT, 'host/app/.build/release/Perch');
const HOST = join(ROOT, 'host/node/src/main.mjs');
const SECONDS = Number(process.argv[2]) || 10;
const PRESETS = process.argv.slice(3).length ? process.argv.slice(3) : ['smooth', 'balanced', 'sharp', 'fast'];

const freePort = () => new Promise(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

let stack, perch, home;
const setup = { port: await freePort(), key: randomBytes(32).toString('base64url') };
let secret, used = new Set();

async function api(action, body) {
  const res = await fetch(`http://127.0.0.1:${setup.port}/api/${action}`, body === undefined ? { headers: { 'X-Perch-Key': setup.key } } : {
    method: 'POST',
    headers: { 'X-Perch-Key': setup.key, 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${setup.port}` },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${action}: ${json.error}`);
  return json;
}

async function freshCode() {
  for (;;) {
    const step = Math.floor(Date.now() / 30000);
    if (!used.has(step)) { used.add(step); return totp(secret, Date.now()); }
    await sleep(1000);
  }
}

// Runs in the page: reads the stamp off every frame Chrome shows. Row 24 holds the wall clock's milliseconds (low 32
// bits) when the app made the picture, as 32 blocks across (bit 0 on the left).
const PROBE = `(() => {
  const v = document.getElementById('video');
  const st = window.__bench = { samples: [], recv: [], toPresent: [], toDisplay: [], frames: 0, missed: 0, last: null, sizes: {} };
  let canvas, ctx;
  const step = (now, meta) => {
    const w = meta.width, h = meta.height;
    if (!canvas || canvas.width !== w) {
      canvas = new OffscreenCanvas(w, 32);
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
    ctx.drawImage(v, 0, 0, w, 32, 0, 0, w, 32);
    const row = ctx.getImageData(0, 24, w, 1).data;
    const block = Math.max(Math.floor(w / 32), 1);
    let stamp = 0;
    for (let bit = 0; bit < 32; bit++) if (row[(bit * block + (block >> 1)) * 4] > 128) stamp += 2 ** bit;
    const shown = (performance.timeOrigin + meta.expectedDisplayTime) % 2 ** 32;
    const ms = (shown - stamp + 2 ** 32) % 2 ** 32;
    if (ms < 5000) st.samples.push(ms);
    // receiveTime: when the frame's last packet arrived. Before it is the Mac and the network; after it, the browser.
    if (meta.receiveTime) {
      const r = ((performance.timeOrigin + meta.receiveTime) % 2 ** 32 - stamp + 2 ** 32) % 2 ** 32;
      if (r < 5000) st.recv.push(r);
      st.toPresent.push(meta.presentationTime - meta.receiveTime);
    }
    st.toDisplay.push(meta.expectedDisplayTime - meta.presentationTime);
    if (st.last !== null && meta.presentedFrames > st.last + 1) st.missed += meta.presentedFrames - st.last - 1;
    st.last = meta.presentedFrames;
    st.frames++;
    st.sizes[w + 'x' + h] = (st.sizes[w + 'x' + h] ?? 0) + 1;
    v.requestVideoFrameCallback(step);
  };
  v.requestVideoFrameCallback(step);
  return true;
})()`;

const STATS = `(async () => {
  const out = {};
  (await window.__perch.conn.pc.getStats()).forEach(r => {
    if (r.type === 'inbound-rtp' && r.kind === 'video') Object.assign(out, {
      jb: r.jitterBufferDelay, jbn: r.jitterBufferEmittedCount, dec: r.totalDecodeTime, decn: r.framesDecoded,
      proc: r.totalProcessingDelay, asm: r.totalAssemblyTime, asmn: r.framesAssembledFromMultiplePackets,
      bytes: r.bytesReceived, dropped: r.framesDropped, lost: r.packetsLost, nacks: r.nackCount, plis: r.pliCount,
      decoder: r.decoderImplementation, power: r.powerEfficientDecoder,
    });
    if (r.type === 'candidate-pair' && r.nominated) out.rtt = r.currentRoundTripTime;
  });
  return out;
})()`;

const pct = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : NaN;

async function measure(page, preset) {
  await page.eval(`window.__perch.conn.send({ t: 'quality', preset: '${preset}' })`);
  await sleep(4000); // the new capture settles (a new encoder, a keyframe)
  await page.eval(PROBE);
  const s0 = await page.eval(STATS);
  const t0 = Date.now();
  const series = [];
  let prev = s0;
  for (let i = 0; i < SECONDS; i++) {
    await sleep(1000);
    const now = await page.eval(STATS + `.then(o => Object.assign(o, { h: document.getElementById('video').videoHeight }))`);
    series.push(`${Math.round((now.bytes - prev.bytes) * 8 / 1000)}@${now.h}`);
    prev = now;
  }
  const st = await page.eval(`(() => { const s = window.__bench; window.__bench = null; return s; })()`);
  const s1 = await page.eval(STATS);
  const secs = (Date.now() - t0) / 1000;
  const a = st.samples.slice().sort((x, y) => x - y);
  const rv = st.recv.slice().sort((x, y) => x - y);
  const d = k => s1[k] - s0[k];
  return {
    preset,
    p50: pct(a, 0.5), p95: pct(a, 0.95), max: a.at(-1), mean: a.reduce((x, y) => x + y, 0) / (a.length || 1),
    recv50: pct(rv, 0.5), recv95: pct(rv, 0.95),
    toPresent: pct(st.toPresent.slice().sort((x, y) => x - y), 0.5),
    toDisplay: pct(st.toDisplay.slice().sort((x, y) => x - y), 0.5),
    fps: st.frames / secs, missed: st.missed, sizes: st.sizes,
    kbps: d('bytes') * 8 / secs / 1000,
    jitterMs: d('jbn') ? d('jb') / d('jbn') * 1000 : NaN,
    decodeMs: d('decn') ? d('dec') / d('decn') * 1000 : NaN,
    procMs: d('jbn') ? d('proc') / d('jbn') * 1000 : NaN,
    dropped: d('dropped'), lost: d('lost'), nacks: d('nacks'), plis: d('plis'),
    decoder: s1.decoder, rttMs: (s1.rtt ?? NaN) * 1000, series,
  };
}

try {
  stack = await startStack();
  home = mkdtempSync(join(tmpdir(), 'perch-bench-'));
  const node = execFileSync('/bin/sh', ['-c', 'command -v node']).toString().trim();
  perch = spawn(APP, ['--synthetic', '--echo-input', '--no-ui', ...(process.env.PERCH_E2E_APP ? [] : ['--node', node, '--host', HOST])], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      PERCH_TEST: '1', PERCH_HOME: home, PERCH_SECRETS: 'file', PERCH_BROKERS: stack.broker.url, PERCH_ICE: 'none',
      PERCH_TEST_ORIGIN: `http://localhost:${stack.port}`, PERCH_RP_ID: 'localhost', PERCH_SITE: `${stack.base}connect.html`,
      PERCH_SETUP_PORT: String(setup.port), PERCH_SETUP_KEY: setup.key,
      ...(process.env.PERCH_TEST_NETEM ? { PERCH_TEST_NETEM: process.env.PERCH_TEST_NETEM } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  perch.log = '';
  perch.stdout.on('data', d => { perch.log += d; });
  perch.stderr.on('data', d => { perch.log += d; });
  for (let i = 0; ; i++) {
    try { if ((await api('state')).rendezvous?.some(b => b.connected)) break; } catch {}
    if (i > 150) throw new Error(`Perch didn't come up:\n${perch.log.slice(-3000)}`);
    await sleep(200);
  }
  const { result: t } = await api('totpStart', {});
  secret = fromBase32(t.secret);
  await api('totpConfirm', { code: await freshCode() });
  const { result: pairing } = await api('pairStart', {});
  const page = await openPage(stack,
    pairing.link.replace('connect.html#', `connect.html?test=1&brokers=${encodeURIComponent(stack.broker.url)}#`), { name: 'bench' });
  await page.waitScreen('pair', { timeoutMs: 20000 });
  await page.click('#btnCreate');
  await page.waitScreen('code', { timeoutMs: 20000 });
  await page.click('#code');
  await page.type(await freshCode());
  await page.waitScreen('viewer', { timeoutMs: 20000 });
  await page.waitFor(`document.getElementById('video').videoWidth > 0`, { timeoutMs: 20000, what: 'video from the app' });

  const results = [];
  for (const preset of PRESETS) {
    const r = await measure(page, preset);
    results.push(r);
    const size = Object.entries(r.sizes).sort((x, y) => y[1] - x[1])[0]?.[0] ?? '?';
    console.log(`${preset.padEnd(9)} delay ${r.p50.toFixed(0).padStart(3)} ms median, ${r.p95.toFixed(0).padStart(3)} p95, ${String(r.max).padStart(3)} worst · ` +
      `received after ${r.recv50.toFixed(0)} ms (p95 ${r.recv95.toFixed(0)}), then ${r.toPresent.toFixed(0)} ms to the compositor and ` +
      `${r.toDisplay.toFixed(0)} ms to the screen · ` +
      `${r.fps.toFixed(1)} fps shown (${r.missed} skipped) · ${size} · ${r.kbps.toFixed(0)} kbit/s · ` +
      `jitter buffer ${r.jitterMs.toFixed(1)} ms, decode ${r.decodeMs.toFixed(1)} ms, receive→decoded ${r.procMs.toFixed(1)} ms · ` +
      `dropped ${r.dropped}, lost ${r.lost}, nacks ${r.nacks}, plis ${r.plis}`);
    if (process.env.PERCH_TEST_NETEM || process.env.PERCH_BENCH_SERIES) console.log(`          each second (kbit/s@height): ${r.series.join(' ')}`);
  }
  if (process.env.PERCH_TEST_NETEM || process.env.PERCH_BENCH_SERIES) {
    for (const line of perch.log.split('\n')) if (/ bitrate \d+ kbit\/s| capture changed|pretend link/.test(line)) console.log('  host: ' + line.replace(/^.*?(INFO|DEBUG)\s+/, '').slice(0, 160));
  }
  if (process.env.PERCH_BENCH_JSON) writeFileSync(process.env.PERCH_BENCH_JSON, JSON.stringify(results, null, 2));
  if (process.env.PERCH_BENCH_LOG) writeFileSync(process.env.PERCH_BENCH_LOG, perch.log);
} catch (e) {
  console.error(e);
  if (perch?.log) console.error(perch.log.slice(-2000));
  process.exitCode = 1;
} finally {
  await stack?.closePages().catch(() => {});
  if (perch && perch.exitCode === null) {
    perch.kill('SIGTERM');
    await Promise.race([new Promise(r => perch.once('exit', r)), sleep(5000)]);
    if (perch.exitCode === null) perch.kill('SIGKILL');
  }
  await stack?.close().catch(() => {});
  if (home) rmSync(home, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
