// A small picture drawn larger by the page (site/js/viewer/sharper.js), in headless Chrome: nearer to the screen it came
// from than the browser's own enlarging, in the same colours, and in the viewer itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openPage } from './lib/browser.mjs';

let stack;
test.before(async () => { stack = await startStack(); });
test.after(async () => { await stack?.close(); });
test.afterEach(async () => { await stack?.closePages(); });

// How much nearer depends on the type: 0.6 dB (13 px) to 2.1 (bold) with the fonts of one Linux, 0.85 with Windows' own where that Linux
// had 1.01 (January 2027). So it is measured on strokes like those of small type, the same everywhere: 1.04, and 0.71 with the usual
// Catmull-Rom. A font only has to gain.
for (const [what, least] of [['strokes', 0.8], ['type', 0.2]]) test(`small ${what}: nearer to the original than the browser makes it, and colours stay`, { timeout: 60_000 }, async () => {
  const page = await openPage(stack, `${stack.connectUrl()}&demo=1`);
  const r = await page.eval(`(async () => {
    const { Sharper } = await import('./js/viewer/sharper.js');
    const W = 1280, H = 720, make = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return [c, c.getContext('2d', { willReadFrequently: true })]; };
    const [big, b] = make(W, H);
    b.fillStyle = '#fff'; b.fillRect(0, 0, W, H); b.fillStyle = '#222'; b.font = '15px sans-serif';
    if (${what === 'type'}) for (let y = 20; y < 600; y += 20) b.fillText('Reading small type on a remote screen depends on its edges. '.repeat(3), 10 + y % 7, y);
    else for (let y = 20, n = 1; y < 600; y += 20) for (let x = 10 + y % 7; x < W - 20; x += 9) {
      n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff; // which strokes this letter has
      for (const [bit, X, Y, w, h] of [[16, 0, -11, 2, 11], [17, 5, -8, 2, 8], [18, 0, -8, 7, 1], [19, 0, -4, 7, 1], [20, 0, -1, 7, 1]]) if (n >> bit & 1) b.fillRect(x + X, y + Y, w, h);
    }
    b.fillStyle = '#c33'; b.fillRect(0, 620, 640, 100); b.fillStyle = '#28c'; b.fillRect(640, 620, 640, 100);
    const [small, s] = make(W / 1.6, H / 1.6);
    s.imageSmoothingQuality = 'high';
    const video = document.createElement('video'); video.muted = true;
    video.srcObject = small.captureStream(30);
    const paint = setInterval(() => s.drawImage(big, 0, 0, small.width, small.height), 30);
    document.body.append(video);
    await video.play();
    await new Promise(r => { let n = 0; const f = () => (++n > 5 ? r() : video.requestVideoFrameCallback(f)); video.requestVideoFrameCallback(f); });
    const x = new Sharper({ video, picture: () => ({ width: W, height: H }), software: true });
    x.update();
    const read = from => { const [, c] = make(W, H); c.drawImage(from, 0, 0, W, H); return c.getImageData(0, 0, W, H).data; };
    x._paint(); const ours = read(x.canvas), theirs = read(video), was = b.getImageData(0, 0, W, H).data;
    clearInterval(paint);
    const err = d => { let e = 0; for (let i = 0; i < W * 600 * 4; i += 4) e += (d[i + 1] - was[i + 1]) ** 2; return e / (W * 600); };
    const at = (d, X, Y) => [...d.subarray((Y * W + X) * 4, (Y * W + X) * 4 + 3)];
    return { on: x.on, size: [x.canvas.width, x.canvas.height], db: 10 * Math.log10(err(theirs) / err(ours)),
      colours: [[320, 670], [960, 670], [1270, 610]].map(([X, Y]) => [at(ours, X, Y), at(theirs, X, Y)]) };
  })()`);
  assert.deepEqual([r.on, r.size], [true, [1280, 720]]);
  assert.ok(r.db > least, `nearer to the original by ${r.db.toFixed(2)} dB`);
  for (const [ours, theirs] of r.colours) ours.forEach((v, i) => assert.ok(Math.abs(v - theirs[i]) <= 3, `${ours} for ${theirs}`));
});

test('in the viewer: over a picture smaller than its place, under the bar, gone with the setting', { timeout: 60_000 }, async () => {
  const page = await openPage(stack, `${stack.connectUrl()}&demo=1`, { view: { width: 1920, height: 1080, mobile: false } });
  await page.waitFor(`document.getElementById('video').videoWidth > 0`, { what: 'the picture' });
  await page.waitFor(`!!window.__roost?.viewer?.sharper`, { what: 'the viewer' });
  // (Headless Chrome has no GPU here, so by itself the viewer goes without.)
  await page.eval(`(() => { const s = window.__roost.viewer.sharper; s.software = true; s.failed = false; s.update(); })()`);
  const look = () => page.eval(`(() => { const c = document.querySelector('#zoom canvas'), v = document.getElementById('video').getBoundingClientRect(); if (!c || c.hidden) return null;
    const r = c.getBoundingClientRect(); return { inside: r.left >= v.left - 1 && r.right <= v.right + 1 && r.top >= v.top - 1 && r.bottom <= v.bottom + 1, fills: Math.abs(r.width - v.width) < 2 || Math.abs(r.height - v.height) < 2,
      top: document.elementFromPoint(innerWidth / 2, innerHeight / 2) !== c }; })()`);
  assert.deepEqual(await look(), { inside: true, fills: true, top: true });
  await page.eval(`(() => { const o = document.getElementById('optSharpen'); if (!o.checked) throw new Error('on by default'); o.click(); })()`);
  assert.equal(await look(), null);
  assert.deepEqual(page.problems(), []);
});

test('a still picture that came in parts shows in place of the small one, but for the blocks that have changed, and right way up', { timeout: 60_000 }, async () => {
  const page = await openPage(stack, `${stack.connectUrl()}&demo=1`);
  const r = await page.eval(`(async () => {
    const [{ Sharper }, { StillIn, stillsWork }] = await Promise.all([import('./js/viewer/sharper.js'), import('./js/viewer/still.js')]);
    if (!await stillsWork()) return { none: true };
    const W = 1280, H = 720, w = 640, h = 360, make = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return [c, c.getContext('2d', { willReadFrequently: true })]; };
    // The running picture: grey. The still one: green above, blue below.
    const [small, s] = make(w, h), [big, b] = make(W, H);
    s.fillStyle = '#808080'; s.fillRect(0, 0, w, h);
    b.fillStyle = '#00a000'; b.fillRect(0, 0, W, H / 2); b.fillStyle = '#0000c0'; b.fillRect(0, H / 2, W, H / 2);
    const video = document.createElement('video'); video.muted = true;
    video.srcObject = small.captureStream(30);
    const paint = setInterval(() => s.fillRect(0, 0, w, h), 30);
    document.body.append(video);
    await video.play();
    await new Promise(r => { let n = 0; const f = () => (++n > 3 ? r() : video.requestVideoFrameCallback(f)); video.requestVideoFrameCallback(f); });
    const x = new Sharper({ video, picture: () => ({ width: W, height: H }), software: true });
    x.update();
    const data = await new Promise((ok, no) => {
      const e = new VideoEncoder({ output: c => { const d = new Uint8Array(c.byteLength); c.copyTo(d); ok(d); }, error: no });
      e.configure({ codec: 'avc1.42c01f', width: W, height: H, bitrate: 4e6, avc: { format: 'annexb' } });
      const f = new VideoFrame(big, { timestamp: 0 }); e.encode(f, { keyFrame: true }); f.close(); e.flush().catch(no);
    });
    const text = btoa(String.fromCharCode(...data)), shown = [], cut = Math.ceil(text.length / 3);
    const still = new StillIn({ show: s => { shown.push(!!s); x.setStill(s); }, changed: s => x.setStill(s) });
    // (Block 0: the first 16 pixels each way of the running picture, 32 of this canvas; the last is only half as high as the others.)
    const across = w / 16, last = across * Math.ceil(h / 16) - 1;
    still.changed({ id: 1, on: [0, last], off: [] });
    let done;
    for (let i = 0; i * cut < text.length; i++) done = still.part({ id: 1, i, ...(i ? {} : { of: [w, h] }), last: (i + 1) * cut >= text.length, data: text.slice(i * cut, (i + 1) * cut) });
    await done;
    const look = () => { x._paint(); const [, c] = make(W, H); c.drawImage(x.canvas, 0, 0); return [[16, 16], [48, 16], [16, 48], [640, 700], [1264, 712], [1264, 690]].map(([X, Y]) => { const p = c.getImageData(X, Y, 1, 1).data; return p[1] > p[0] + 60 ? 'green' : p[2] > p[0] + 60 ? 'blue' : 'grey'; }); };
    const first = look();
    still.changed({ id: 1, on: [], off: [0] });
    const again = look();
    still.clear();
    const after = look();
    clearInterval(paint);
    return { shown, first, again, after };
  })()`);
  if (r.none) return; // (a Chromium without H.264)
  assert.deepEqual(r.first, ['grey', 'green', 'green', 'blue', 'grey', 'blue']);
  assert.deepEqual(r.again, ['green', 'green', 'green', 'blue', 'grey', 'blue']);
  assert.deepEqual(r.after, Array(6).fill('grey'));
  assert.deepEqual(r.shown, [true, false]);
});
