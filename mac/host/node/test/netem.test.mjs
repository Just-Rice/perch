// The pretend network the latency bench and tests put between the Mac and the viewer (src/netem.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNetem, netemSend } from '../src/netem.mjs';
import { loadConfig } from '../src/config.mjs';

test('netem: parsed only in test mode, and a bad spec is refused', () => {
  assert.equal(loadConfig({ PERCH_TEST_NETEM: 'rate=1000' }).netem, null, 'ignored outside test mode');
  assert.equal(loadConfig({ PERCH_TEST: '1', PERCH_TEST_NETEM: 'rate=1000,delay=20' }).netem.rate, 1000);
  assert.throws(() => parseNetem('rate=fast'), /bad rate=fast/);
  assert.throws(() => parseNetem('speed=1'), /bad speed=1/);
  assert.equal(parseNetem(''), null);
});

test('netem: a slow link queues packets behind each other, drops past its buffer, and keeps order', async () => {
  const got = [];
  const t0 = performance.now();
  const send = netemSend(d => { got.push([d[0], performance.now() - t0]); }, parseNetem('rate=800,queue=100,delay=5,jitter=3'));
  // 20 packets of 1000 bytes on an 800 kbit/s link: 10 ms each, so the buffer (100 ms) holds about ten.
  for (let i = 0; i < 20; i++) send(Buffer.alloc(1000, i));
  await new Promise(r => setTimeout(r, 250));
  assert.ok(send.stats.dropped >= 8 && send.stats.dropped <= 10, `dropped ${send.stats.dropped}`);
  assert.deepEqual(got.map(g => g[0]), [...got.map(g => g[0])].sort((a, b) => a - b), 'in order');
  const last = got.at(-1)[1];
  assert.ok(last >= 100 && last < 140, `the last one waited its turn: ${last.toFixed(0)} ms`);
});

test('netem: a swinging link runs at `low` for the second half of every period', () => {
  let t = 0;
  const send = netemSend(() => {}, parseNetem('rate=8000,low=800,period=10,queue=5'), { now: () => t, random: () => 0.5 });
  // Four 1000-byte packets at once: 1 ms each at 8 Mbit/s (all fit in a 5 ms buffer), 10 ms each at 800 kbit/s.
  const burst = at => { t = at; const d = send.stats.dropped; for (let i = 0; i < 4; i++) send(Buffer.alloc(1000)); return send.stats.dropped - d; };
  assert.equal(burst(1000), 0, 'first half: fast');
  assert.equal(burst(6000), 3, 'second half: slow');
  assert.equal(burst(11000), 0, 'next period: fast again');
  assert.equal(burst(17000), 3);
});
