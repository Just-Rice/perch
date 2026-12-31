// The still picture for reading (docs/PROTOCOL.md, "Still pictures"): on a slow link the running picture is small so that scrolling
// stays smooth, and while the screen stands still the link has next to nothing to do. The app then hands over one picture at the
// size the viewer shows, and it goes out here in small parts over the control channel, using only what the running
// picture leaves: whatever a key, a click or a scroll brings finds the link as free as before, but for a part or two.

const SHARE = 0.85;          // of what the link carries, the running picture's share included
const PART_MS = 12;          // a part takes about this long on the link: what a scroll's first picture may have to wait for
const PART_CHARS = [1000, 24_000]; // (the least: one packet)
const RELAY_PART_CHARS = 6000; // over the Worker relay at least: every message counts there
const TICK_MS = 10;
export const HOLD_MS = 500;  // after a key, a click or a turn of the wheel: its answer goes first
const MUCH = 0.04;           // of the screen has changed: the rest of a still isn't worth sending (the app's still.rs)
const blocks = a => Array.isArray(a) && a.length <= 20_000 && a.every(n => Number.isInteger(n) && n >= 0) ? a : [];

export class StillSender {
  // send(obj): a control message; waiting(): bytes the channel hasn't sent yet; kbps(): what the link carries.
  constructor({ send, waiting = () => 0, kbps, relay = false, now = () => performance.now(), log }) {
    Object.assign(this, { send, waiting, kbps, relay, now, log });
    this.sending = null;
    this.shown = false;  // the viewer has one
    this.room = 0;       // bytes that may go now; less than none after a large running picture
    this.heldUntil = -Infinity;
  }

  // A still from the app. It takes the place of one on its way.
  give({ id, width, height, data }) {
    this.sending = { id, of: [width, height], text: data.toString('base64'), done: 0, i: 0, from: this.now() };
    this.at = this.now();
    this.room = Math.min(this.room, 0);
    this.timer ??= setInterval(() => this._tick(), TICK_MS);
    this.timer.unref?.();
  }

  // The app on the last still: the blocks of 16 pixels of the running picture that are no longer as they were then, those that are
  // again, and how much of the picture (0 to 1) isn't. All of it, near enough: none of it is worth showing.
  changed({ e, id, on, off, share }) {
    if (e === 'still-stale') return this.stop(true);
    if (share > MUCH) this.stop();
    if (Number.isInteger(id)) this.send({ t: 'still-changed', id, on: blocks(on), off: blocks(off) });
  }

  // The running picture goes first: what it took is taken off.
  noteVideo(bytes) { if (this.sending) this.room -= bytes; }

  hold() { this.heldUntil = this.now() + HOLD_MS; }

  // The screen has changed: the rest of it isn't worth sending. `all`: nor is what the viewer has worth showing.
  stop(all = false) {
    if (this.sending?.i) this.log?.debug(`still picture: given up after ${Math.round(100 * this.sending.done / this.sending.text.length)}%`);
    this.sending = null;
    clearInterval(this.timer);
    this.timer = null;
    if (!all || !this.shown) return;
    this.shown = false;
    this.send({ t: 'still-off' });
  }

  // (Worked out for each: the link is known better by and by, and a session begins by guessing.)
  _size() {
    const [least, most] = PART_CHARS;
    return Math.min(most, Math.max(this.relay ? RELAY_PART_CHARS : least, Math.round(this.kbps() / 8 * PART_MS)));
  }

  _tick() {
    const t = this.now(), s = this.sending, rate = this.kbps() / 8 * SHARE, size = this._size(); // rate: bytes a millisecond
    this.room = Math.min(this.room + rate * (t - this.at), size + rate * TICK_MS);
    this.at = t;
    if (t < this.heldUntil) return;
    while (this.room >= size && this.waiting() < size) {
      const data = s.text.slice(s.done, s.done + size), last = s.done + size >= s.text.length;
      if (this.send({ t: 'still-part', id: s.id, i: s.i, ...(s.i ? {} : { of: s.of }), ...(last ? { last } : {}), data }) === false) return this.stop();
      this.room -= data.length;
      s.i++;
      s.done += data.length;
      if (!last) continue;
      this.log?.info?.(`a still picture for reading: ${Math.round(s.text.length * 0.75 / 1000)} KB in ${((t - s.from) / 1000).toFixed(1)} s`);
      this.shown = true;
      this.sending = null;
      return this.stop();
    }
  }
}
