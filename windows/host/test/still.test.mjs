// The still picture for reading on its way out (src/still.mjs): in small parts, on what the link has left, and given up
// as soon as the screen moves on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { StillSender, HOLD_MS } from '../src/still.mjs';

// A sender whose clock and ticks the test turns itself.
function rig({ kbps = 1000, relay = false, waiting = 0, refuse = false } = {}) {
  const r = { t: 0, out: [], kbps, waiting, refuse };
  r.s = new StillSender({ now: () => r.t, kbps: () => r.kbps, waiting: () => r.waiting, relay,
    send: m => { if (r.refuse) return false; r.out.push({ at: r.t, ...m }); } });
  r.give = (bytes, id = 1) => { r.s.give({ id, width: 960, height: 540, data: Buffer.alloc(bytes, 7) }); clearInterval(r.s.timer); };
  r.run = ms => { for (const end = r.t + ms; r.t < end && r.s.sending;) { r.t += 10; r.s._tick(); } };
  r.parts = () => r.out.filter(m => m.t === 'still-part');
  return r;
}

test('the whole of it arrives, in order, with the running picture\'s size on the first part and `last` on the last', () => {
  const r = rig();
  r.give(50_000);
  r.run(10_000);
  const p = r.parts();
  assert.deepEqual(p.map(m => m.i), p.map((_, i) => i));
  assert.deepEqual(p[0].of, [960, 540]);
  assert.ok(p.slice(1).every(m => m.of === undefined));
  assert.deepEqual(p.map(m => m.last), [...p.slice(1).map(() => undefined), true]);
  assert.deepEqual(Buffer.from(p.map(m => m.data).join(''), 'base64'), Buffer.alloc(50_000, 7));
  assert.equal(r.s.timer, null, 'nothing left ticking');
});

test('at most 85% of the link, less what the running picture took, and never more than some 12 ms of it at once', () => {
  const r = rig({ kbps: 1000 });
  r.give(200_000);
  r.run(1000);
  const chars = r.parts().reduce((n, m) => n + m.data.length, 0);
  assert.ok(chars > 85_000 && chars < 106_250, `${chars} characters in a second of 125 000 bytes`);
  assert.ok(r.parts().every(m => m.data.length === 1500));
  // Half a second's worth of running picture: none of the still for as long.
  const before = r.parts().length;
  r.s.noteVideo(53_000);
  r.run(400);
  assert.equal(r.parts().length, before);
  r.run(300);
  assert.ok(r.parts().length > before);
});

test('parts follow the link as it gets to be known, and are larger over the relay, where every message counts', () => {
  const r = rig({ kbps: 300 });
  r.give(200_000);
  r.run(200);
  assert.equal(r.parts().at(-1).data.length, 1000);
  r.kbps = 2000;
  r.run(200);
  assert.equal(r.parts().at(-1).data.length, 3000);
  const over = rig({ kbps: 300, relay: true });
  over.give(200_000);
  over.run(1000);
  assert.ok(over.parts().length && over.parts().every(m => m.data.length === 6000));
});

test('nothing while the channel has not sent what it has, nor for half a second after a key, a click or the wheel', () => {
  const r = rig({ waiting: 5000 });
  r.give(100_000);
  r.run(500);
  assert.equal(r.parts().length, 0);
  r.waiting = 0;
  r.run(100);
  const before = r.parts().length;
  assert.ok(before > 0);
  r.s.hold();
  r.run(HOLD_MS - 10);
  assert.equal(r.parts().length, before);
  r.run(200);
  assert.ok(r.parts().length > before);
});

test('the screen moved on: the rest is not sent, and the viewer is told only if it has one', () => {
  const r = rig();
  r.give(100_000);
  r.run(200);
  r.s.changed({ e: 'still-stale', share: 0.6 });
  assert.equal(r.s.sending, null);
  assert.equal(r.out.filter(m => m.t === 'still-off').length, 0, 'it never had a whole one');
  r.give(10_000, 2);
  r.run(5000);
  r.s.changed({ e: 'still-stale', share: 0.6 });
  r.s.changed({ e: 'still-stale', share: 0.6 });
  assert.equal(r.out.filter(m => m.t === 'still-off').length, 1, 'once');
});

test('what has changed since goes on to the viewer; more than a little of it, and the rest of that still is not sent', () => {
  const r = rig();
  r.give(100_000, 3);
  r.run(100);
  r.s.changed({ e: 'still-changed', id: 3, on: [5, 6], off: [], share: 0.01 });
  assert.ok(r.s.sending);
  r.s.changed({ e: 'still-changed', id: 3, on: [7], off: ['x'], share: 0.1 });
  assert.equal(r.s.sending, null);
  assert.deepEqual(r.out.filter(m => m.t === 'still-changed').map(({ at, ...m }) => m),
    [{ t: 'still-changed', id: 3, on: [5, 6], off: [] }, { t: 'still-changed', id: 3, on: [7], off: [] }]);
});

test('a newer one takes the place of one on its way, and a closed channel ends it', () => {
  const r = rig();
  r.give(100_000, 1);
  r.run(200);
  r.give(8000, 2);
  r.run(5000);
  const two = r.parts().filter(m => m.id === 2);
  assert.deepEqual([two[0].i, two.at(-1).last], [0, true]);
  assert.equal(r.parts().at(-1).id, 2);
  r.give(8000, 3);
  r.refuse = true;
  r.run(1000);
  assert.equal(r.s.sending, null);
});
