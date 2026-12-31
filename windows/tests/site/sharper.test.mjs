// When a picture that comes smaller than its place is sharpened, and where (site/js/viewer/sharper.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { sharpSize, Sharper, MOST_EDGE, WORTH, SLOW_MS, HOLD_MS } from '../../site/js/viewer/sharper.js';

const box = { width: 1920, height: 1080 };

test('only a picture well smaller than its place, at the screen\'s own pixels', () => {
  assert.equal(sharpSize({ ...box, vw: 1920, vh: 1080 }), null, 'as large as its place');
  assert.equal(sharpSize({ ...box, vw: 1600, vh: 900 }), null, `${1920 / 1600} is less than ${WORTH}`);
  assert.equal(sharpSize({ ...box, vw: 2560, vh: 1440 }), null, 'larger than its place');
  assert.deepEqual(sharpSize({ ...box, vw: 1280, vh: 720 }), { x: 0, y: 0, width: 1920, height: 1080, w: 1920, h: 1080 });
  assert.deepEqual(sharpSize({ width: 960, height: 540, ratio: 2, vw: 1280, vh: 720 }), { x: 0, y: 0, width: 960, height: 540, w: 1920, h: 1080 });
  assert.equal(sharpSize({ ...box, vw: 0, vh: 0 }), null, 'no picture yet');
  assert.equal(sharpSize({ width: 0, height: 0, vw: 640, vh: 360 }), null, 'not on the page');
});

test('it lies exactly over the picture, whatever its shape, and never has more pixels than a weak GPU can fill', () => {
  // A phone held upright: bars above and below.
  assert.deepEqual(sharpSize({ width: 390, height: 844, ratio: 3, vw: 640, vh: 360 }),
    { x: 0, y: Math.round(312.3125 * 3) / 3, width: 390, height: Math.round(219.375 * 3) / 3, w: 1170, h: 658 });
  // Filling it: the picture is wider than the screen and slides.
  const fill = sharpSize({ width: 390, height: 844, ratio: 1, vw: 640, vh: 360, shape: 'fill', pan: { x: 1, y: 0.5 } });
  assert.equal(fill.x + fill.width, 390);
  assert.equal(fill.height, 844);
  // Zoomed in on: more pixels, up to the most.
  assert.equal(sharpSize({ ...box, width: 640, height: 360, zoom: 2, vw: 640, vh: 360 }).w, 1280);
  const most = sharpSize({ ...box, zoom: 5, ratio: 2, vw: 1280, vh: 720 });
  assert.deepEqual([most.w, most.h, most.width], [MOST_EDGE, MOST_EDGE * 9 / 16, 1920]);
  assert.equal(sharpSize({ ...box, ratio: 2, vw: 2560, vh: 1440 }), null, 'as large as it could be made');
});

// A video and a page as far as the class needs them; `cost`: ms each picture takes the page.
function fake({ cost = 1, webgl = true, vw = 640, vh = 360 } = {}) {
  let t = 0, next = null;
  const drawn = [], log = [];
  const gl = new Proxy({}, { get: (_, k) => k === 'getProgramParameter' ? () => true : k === 'texImage2D' ? () => { t += cost; }
    : k === 'viewport' ? (_x, _y, w, h) => drawn.push([w, h]) : k === 'getExtension' ? () => null : typeof k === 'string' && k === k.toUpperCase() ? k : () => ({}) });
  const canvas = { style: {}, width: 300, height: 150, hidden: false, removed: false, listeners: {}, addEventListener(n, f) { this.listeners[n] = f; },
    setAttribute() {}, remove() { this.removed = true; }, getContext: () => (webgl ? gl : null) };
  const video = { videoWidth: vw, videoHeight: vh, readyState: 4, after() {}, requestVideoFrameCallback(f) { next = f; return 1; }, cancelVideoFrameCallback() { next = null; } };
  const was = globalThis.document;
  globalThis.document = { createElement: () => canvas };
  const s = new Sharper({ video, picture: () => ({ width: 1280, height: 720 }), wanted: () => s.want ?? true, log: m => log.push(m), now: () => t });
  return { s, video, canvas, drawn, log, frame: () => { const f = next; next = null; f?.(); }, waiting: () => !!next, at: ms => { t += ms; }, done: () => { globalThis.document = was; } };
}

test('paints each picture while it is small, and leaves the video alone once it is not', () => {
  const f = fake();
  try {
    f.s.update();
    assert.equal(f.canvas.hidden, false);
    f.frame(); f.frame();
    assert.deepEqual(f.drawn, [[1280, 720], [1280, 720], [1280, 720]], 'the one that was there, and the two after it');
    f.s.update();
    assert.equal(f.drawn.length, 3, 'nothing changed: not painted again');
    f.video.videoWidth = 1280; f.video.videoHeight = 720;
    f.s.update();
    assert.deepEqual([f.canvas.hidden, f.waiting()], [true, false]);
    f.video.videoWidth = 640; f.video.videoHeight = 360;
    f.s.update();
    assert.deepEqual([f.canvas.hidden, f.waiting()], [false, true], 'and back');
    f.s.want = false;
    f.s.update();
    assert.deepEqual([f.canvas.hidden, f.waiting()], [true, false], 'switched off');
  } finally { f.done(); }
});

test('a browser with no GPU for it, or too slow, or that lost it, goes without, and says why once', () => {
  const none = fake({ webgl: false });
  try { none.s.update(); none.s.update(); assert.deepEqual([none.s.failed, none.log.length, none.waiting()], [true, 1, false]); } finally { none.done(); }
  const slow = fake({ cost: SLOW_MS + 1 });
  try {
    slow.s.update();
    for (let i = 0; i < 40; i++) slow.frame();
    assert.deepEqual([slow.s.failed, slow.canvas.removed, slow.waiting()], [true, true, false]);
    assert.match(slow.log[0], /7\.0 ms a picture/);
  } finally { slow.done(); }
  const lost = fake();
  try { lost.s.update(); lost.canvas.listeners.webglcontextlost(); lost.s.update(); assert.deepEqual([lost.s.failed, lost.canvas.removed], [true, true]); } finally { lost.done(); }
});

test('a still picture is drawn over the small one it was made beside, not while the wheel turns, nor over one of another size', () => {
  const f = fake();
  try {
    const still = { of: [640, 360], frame: {}, changed: new Set([0, 41]) };
    f.s.setStill(still);
    assert.equal(f.drawn.length, 0, 'nothing is drawn yet');
    f.s.update();
    assert.equal(f.s.showsStill, true);
    f.s.hold();
    assert.equal(f.s.showsStill, false, 'at once');
    f.at(HOLD_MS + 1);
    f.frame();
    assert.equal(f.s.showsStill, true, 'the screen stayed as it was');
    f.video.videoWidth = 480; f.video.videoHeight = 270;
    f.s.update();
    f.frame();
    assert.equal(f.s.showsStill, false);
    f.video.videoWidth = 640; f.video.videoHeight = 360;
    f.frame();
    f.s.setStill(null);
    assert.equal(f.s.showsStill, false);
  } finally { f.s.remove(); f.done(); }
});
