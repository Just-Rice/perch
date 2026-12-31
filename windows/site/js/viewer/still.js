// The still picture for reading (docs/PROTOCOL.md, "Still pictures"). On a slow link the running picture comes small, so that
// scrolling stays smooth; while the screen stands still, the computer sends one picture of it as large as it is shown here,
// in parts, on what the link has left. sharper.js draws it in place of the small one, except in the blocks the computer says
// are no longer as they were: there the running picture shows.
import { codecFromAnnexB } from '../ui/relaymedia.js';

const MOST_CHARS = 4_000_000; // a still is 100 to 800 KB
const KEPT = 3; // what was said of so many stills is kept: the one shown, the one on its way, and one between them

// Can this browser take one: a decoder the page may use, for H.264's High profile. Asked once a page.
let asked = null;
export function stillsWork(Decoder = globalThis.VideoDecoder) {
  if (typeof Decoder !== 'function' || typeof globalThis.EncodedVideoChunk !== 'function') return Promise.resolve(false);
  return asked ??= Decoder.isConfigSupported({ codec: 'avc1.640033', codedWidth: 1920, codedHeight: 1080 }).then(r => r.supported === true, () => false);
}

// One whole picture by itself → a VideoFrame, or null.
export function decodeStill(data, Decoder = globalThis.VideoDecoder, Chunk = globalThis.EncodedVideoChunk) {
  return new Promise(resolve => {
    let decoder, got = null;
    const done = () => { try { if (decoder?.state !== 'closed') decoder?.close(); } catch {} resolve(got); };
    try {
      decoder = new Decoder({ output: f => { got?.close(); got = f; }, error: done });
      decoder.configure({ codec: codecFromAnnexB(data) ?? 'avc1.640033' });
      decoder.decode(new Chunk({ type: 'key', timestamp: 0, data }));
      decoder.flush().then(done, done);
    } catch { done(); }
  });
}

export class StillIn {
  // show(still or null): what there is to draw, {frame, of: [w, h] of the running picture, changed: Set of blocks}, whenever it
  // is another; changed(): other blocks of it.
  constructor({ show, changed = () => {}, decode = decodeStill, log = () => {} }) {
    Object.assign(this, { show, onChanged: changed, decode, log });
    this.coming = null;
    this.shown = null;
    this.said = new Map(); // number of a still → its changed blocks
    this.turn = 0;
  }

  part(m) {
    if (!Number.isInteger(m.id) || !Number.isInteger(m.i) || typeof m.data !== 'string') return;
    if (m.i === 0) {
      const of = Array.isArray(m.of) && m.of.length === 2 && m.of.every(v => Number.isInteger(v) && v > 0 && v <= 8192) ? m.of : null;
      this.coming = of && { id: m.id, of, parts: [], chars: 0 };
    }
    const c = this.coming;
    if (!c || c.id !== m.id || c.parts.length !== m.i || (c.chars += m.data.length) > MOST_CHARS) { this.coming = null; return; }
    c.parts.push(m.data);
    if (m.last !== true) return;
    this.coming = null;
    return this._open(c);
  }

  async _open({ id, of, parts }) {
    const turn = ++this.turn;
    let frame = null;
    try { frame = await this.decode(Uint8Array.from(atob(parts.join('')), c => c.charCodeAt(0))); } catch {}
    // (The screen moved on, or a newer one came, while it was decoded.)
    if (turn !== this.turn) return void frame?.close();
    if (!frame) return void this.log('a still picture could not be decoded');
    this._set({ id, of, frame, changed: this._blocks(id) });
  }

  // {id, on: [block...], off: [...]}: no longer as in that still, and as it was again. Blocks are of 16 pixels, counted by rows.
  // What has changed since a newer one has in the one shown too; what is again as in the newer one needn't be as in this one.
  changed(m) {
    if (!Number.isInteger(m.id) || !Array.isArray(m.on) || !Array.isArray(m.off)) return;
    const its = this._blocks(m.id);
    for (const b of m.on) its.add(b);
    for (const b of m.off) its.delete(b);
    const s = this.shown;
    if (!s) return;
    if (s.id !== m.id) for (const b of m.on) s.changed.add(b);
    this.onChanged(s);
  }

  _blocks(id) {
    if (!this.said.has(id)) { this.said.set(id, new Set()); if (this.said.size > KEPT) this.said.delete(this.said.keys().next().value); }
    return this.said.get(id);
  }

  _set(still) {
    this.shown?.frame.close();
    this.shown = still;
    this.show(still);
  }

  // None of it is on the screen any more.
  clear() {
    this.coming = null;
    this.turn++;
    if (this.shown) this._set(null);
  }
}
