// A picture pasted from this device, on its way to the computer (core/protocol/clipup.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ClipUp } from '../../site/js/shared/clipup.js';

// A line of `rate` kbit/s, 20 ms each way, and the computer at its end. `cutAt`: after so many pieces everything on its way is lost,
// and 50 ms later there is another connection.
function line(rate, { cutAt = Infinity, answers = true } = {}) {
  const s = { free: 0, path: 0, got: [], most: 0, ahead: 0, pieces: 0 };
  s.up = new ClipUp({ path: () => s.path, send: m => {
    const path = s.path, size = m.data?.length ?? 60;
    if (path === null) return;
    if (m.t === 'clip-part' && ++s.pieces === cutAt) { s.path = null; s.ahead = 0; setTimeout(() => { s.path = path + 1; }, 50); return; }
    s.most = Math.max(s.most, s.ahead += size);
    const now = performance.now();
    s.free = Math.max(s.free, now) + size * 8 / rate;
    setTimeout(() => {
      if (s.path !== path) return;
      s.ahead -= size;
      if (m.t !== 'ping') s.got.push(m);
      setTimeout(() => { if (s.path !== path) return; if (m.t === 'ping') s.up.pong(m.n); else if (m.t === 'clip-set' && answers) s.up.done(); }, 20);
    }, s.free - now + 20);
  } });
  return s;
}
const picture = n => Array.from({ length: n }, (_, i) => 'ABCDEFGHIJ'[(i * 7 + (i >> 9)) % 10]).join('');
const whole = (got, id) => got.filter(m => m.t === 'clip-part' && m.id === id).map(m => m.data).join('');

test('a pasted picture never has much of itself on a slow line, so a key pressed meanwhile gets through', async () => {
  const s = line(4000), image = picture(600_000);
  assert.equal(await s.up.run(image, id => ({ t: 'clip-set', img: { id } })), true);
  const last = s.got.at(-1);
  assert.equal(last.t, 'clip-set');
  assert.equal(whole(s.got, last.img.id), image);
  assert.deepEqual(s.got.slice(0, -1).map(m => m.i), s.got.slice(0, -1).map((_, i) => i), 'in order');
  assert.ok(s.most < 160_000, `${s.most} characters on their way at once (${Math.round(s.most * 8 / 4000)} ms of the line)`);
});

test('a connection lost in the middle: the picture begins again on the new one, and counts once', async () => {
  const s = line(8000, { cutAt: 12 }), image = picture(300_000);
  assert.equal(await s.up.run(image, id => ({ t: 'clip-set', img: { id } })), true);
  const sets = s.got.filter(m => m.t === 'clip-set');
  assert.equal(sets.length, 1);
  assert.equal(whole(s.got, sets[0].img.id), image);
  assert.equal(new Set(s.got.filter(m => m.t === 'clip-part').map(m => m.id)).size, 2);
});

test('an answer to something else doesn\u2019t count, and a newer picture stops it', async () => {
  const s = line(4000, { answers: false });
  const over = s.up.run(picture(200_000), id => ({ t: 'clip-set', img: { id } }));
  s.up.done(); // (a text sent from the box just before)
  setTimeout(() => s.up.stop(), 150);
  assert.equal(await over, false);
  assert.ok(!s.got.some(m => m.t === 'clip-set'));
  assert.equal(s.up.pong(5), false, 'the page\u2019s own pings are left to it');
});
