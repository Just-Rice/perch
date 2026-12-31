// The still picture for reading as it comes in (site/js/viewer/still.js), and where it is drawn (sharper.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { StillIn } from '../../site/js/viewer/still.js';

function rig() {
  const r = { shown: [], changed: [], decoded: [], hold: null };
  r.in = new StillIn({
    show: s => r.shown.push(s && s.id), changed: s => r.changed.push([...s.changed].sort((a, b) => a - b)),
    decode: async data => { r.decoded.push(new TextDecoder().decode(data)); await r.hold; return r.bad ? null : { closed: 0, close() { this.closed++; } }; },
  });
  r.give = (id, text = `picture ${id}`, more = {}) => {
    const b = btoa(text), cut = 6; // (not a multiple of four: parts are cut out of the whole text, not coded one by one)
    r.in.part({ id, i: 0, of: [960, 540], data: b.slice(0, cut), ...more });
    return r.in.part({ id, i: 1, last: true, data: b.slice(cut) });
  };
  return r;
}

test('its parts make one picture; what changed while it came is known when it is shown', async () => {
  const r = rig();
  r.in.changed({ id: 1, on: [3, 4], off: [] });
  r.in.changed({ id: 1, on: [], off: [4] });
  await r.give(1);
  assert.deepEqual([r.decoded, r.shown], [['picture 1'], [1]]);
  assert.deepEqual([r.in.shown.of, [...r.in.shown.changed]], [[960, 540], [3]]);
  r.in.changed({ id: 1, on: [9], off: [3] });
  assert.deepEqual(r.changed, [[9]]);
});

test('while a newer one is on its way, what changed since that one has in the one shown too; what is as it was then need not be', async () => {
  const r = rig();
  await r.give(1);
  r.in.changed({ id: 1, on: [1], off: [] });
  r.in.changed({ id: 2, on: [5], off: [] });
  r.in.changed({ id: 2, on: [], off: [5] });
  assert.deepEqual(r.changed.at(-1), [1, 5]);
  await r.give(2);
  assert.deepEqual([r.shown, [...r.in.shown.changed]], [[1, 2], []]);
});

test('parts missing, out of order or not what they should be: no picture, and the next one comes all the same', async () => {
  const r = rig();
  r.in.part({ id: 1, i: 0, of: [960, 540], data: 'AAAA' });
  await r.in.part({ id: 1, i: 2, last: true, data: 'AAAA' });
  await r.give(2, 'x', { of: [960] });
  await r.give(3, 'x', { of: [960, 1e9] });
  await r.in.part({ id: 4, i: 1, last: true, data: 'AAAA' });
  await r.in.part({ id: '5', i: 0, of: [960, 540], last: true, data: 'AAAA' });
  await r.in.part({ id: 6, i: 0, of: [960, 540], last: true, data: '!' });
  assert.deepEqual([r.decoded, r.shown], [[], []]);
  await r.give(7);
  assert.deepEqual(r.shown, [7]);
});

test('the screen moved on while it was decoded: not shown; a picture no longer shown is let go of', async () => {
  const r = rig();
  let go;
  r.hold = new Promise(f => { go = f; });
  const late = r.give(1);
  r.in.clear();
  go();
  await late;
  assert.deepEqual(r.shown, []);
  await r.give(2);
  const { frame } = r.in.shown;
  r.in.clear();
  r.in.clear();
  assert.deepEqual([r.shown, frame.closed], [[2, null], 1]);
  r.bad = true;
  await r.give(3);
  assert.deepEqual(r.shown, [2, null], 'one that can\'t be decoded leaves everything as it was');
});
