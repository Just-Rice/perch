// A small picture drawn larger by the page (site/js/viewer/sharper.js), in headless Chrome: nearer to the screen it came
// from than the browser's own enlarging, in the same colours, and in the viewer itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openPage } from './lib/browser.mjs';

let stack;
test.before(async () => { stack = await startStack(); });
test.after(async () => { await stack?.close(); });
test.afterEach(async () => { await stack?.closePages(); });

test('small type is nearer to the original than the browser makes it, and colours stay', { timeout: 60_000 }, async () => {
  const page = await openPage(stack, `${stack.connectUrl()}&demo=1`);
  const r = await page.eval(`(async () => {
    const { Sharper } = await import('./js/viewer/sharper.js');
    const W = 1280, H = 720, make = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return [c, c.getContext('2d', { willReadFrequently: true })]; };
    const [big, b] = make(W, H);
    b.fillStyle = '#fff'; b.fillRect(0, 0, W, H); b.fillStyle = '#222'; b.font = '15px sans-serif';
    for (let y = 20; y < 600; y += 20) b.fillText('Reading small type on a remote screen depends on its edges. '.repeat(3), 10 + y % 7, y);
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
  assert.ok(r.db > 1, `nearer to the original by ${r.db.toFixed(2)} dB`);
  for (const [ours, theirs] of r.colours) ours.forEach((v, i) => assert.ok(Math.abs(v - theirs[i]) <= 3, `${ours} for ${theirs}`));
});

test('in the viewer: over a picture smaller than its place, under the bar, gone with the setting', { timeout: 60_000 }, async () => {
  const page = await openPage(stack, `${stack.connectUrl()}&demo=1`, { view: { width: 1920, height: 1080, mobile: false } });
  await page.waitFor(`document.getElementById('video').videoWidth > 0`, { what: 'the picture' });
  await page.waitFor(`!!window.__perch?.viewer?.sharper`, { what: 'the viewer' });
  // (Headless Chrome has no GPU here, so by itself the viewer goes without.)
  await page.eval(`(() => { const s = window.__perch.viewer.sharper; s.software = true; s.failed = false; s.update(); })()`);
  const look = () => page.eval(`(() => { const c = document.querySelector('#zoom canvas'), v = document.getElementById('video').getBoundingClientRect(); if (!c || c.hidden) return null;
    const r = c.getBoundingClientRect(); return { inside: r.left >= v.left - 1 && r.right <= v.right + 1 && r.top >= v.top - 1 && r.bottom <= v.bottom + 1, fills: Math.abs(r.width - v.width) < 2 || Math.abs(r.height - v.height) < 2,
      top: document.elementFromPoint(innerWidth / 2, innerHeight / 2) !== c }; })()`);
  assert.deepEqual(await look(), { inside: true, fills: true, top: true });
  await page.eval(`(() => { const o = document.getElementById('optSharpen'); if (!o.checked) throw new Error('on by default'); o.click(); })()`);
  assert.equal(await look(), null);
  assert.deepEqual(page.problems(), []);
});
