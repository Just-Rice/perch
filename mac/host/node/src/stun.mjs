// The STUN server's address, kept at hand. Every offer asks that server for this computer's public address, and werift
// looks its name up first: about 13 ms on the first sign-in after a pause, 41 at worst (LOG, December 2026), with the
// offer waiting. So the name is looked up now and then in the background, and a new connection gets the address itself.
// A kept address is used for an hour at most, and dropped as soon as it gives no answer; without one it's the name again.
//
// A server that gives no answer (a network that lets no such question out, a school's or an office's) held up every offer for the
// whole STUN_WAIT_MS. After one such offer the next ones wait STUN_MUTE_MS only, and ask the other servers of the list in turn.
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const STUN_REFRESH_MS = 20 * 60000;
export const STUN_KEEP_MS = 60 * 60000;
export const STUN_WAIT_MS = 3000;
export const STUN_MUTE_MS = 500;

const STUN_RE = /^stun:([^:?[\]]+)(:\d+)?$/i;

export class StunAddress {
  constructor({ iceServers = [], lookup = dnsLookup, now = () => Date.now() } = {}) {
    Object.assign(this, { servers: iceServers, lookup, now });
    this.turn = 0;        // which of the STUN servers is asked
    this.mute = false;    // the last offer got no public address
    this.kept = null;     // {address, at}
    this.looking = null;
    this.timer = null;
    this._choose();
  }

  // werift asks only the first STUN server of the list: the one whose turn it is goes there.
  _choose() {
    const all = this.servers.flatMap(s => s.urls).filter(u => /^stuns?:/i.test(u)), at = all.length ? this.turn % all.length : 0;
    this.list = at ? [{ urls: all[at] }, ...this.servers] : this.servers;
    const m = STUN_RE.exec(all[at] ?? '');
    this.name = m && !isIP(m[1]) ? m[1] : null;
    this.port = m?.[2] ?? '';
  }

  // How long an offer may wait for the server's answer.
  get waitMs() { return this.mute ? STUN_MUTE_MS : STUN_WAIT_MS; }

  start() {
    if (!this.name || this.timer) return;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), STUN_REFRESH_MS);
    this.timer.unref?.();
  }

  // Never throws: offline, the last address stays until it is too old.
  refresh() {
    if (!this.name) return Promise.resolve();
    // IPv4: werift asks for the public address over IPv4 only.
    const { name } = this;
    this.looking ??= Promise.resolve().then(() => this.lookup(name, { family: 4 }))
      .then(r => { if (isIP(r?.address) === 4 && name === this.name) this.kept = { address: r.address, at: this.now() }; }, () => {})
      .finally(() => { this.looking = null; });
    return this.looking;
  }

  // The list for a new connection: the first STUN server by its address, if a fresh enough one is known.
  iceServers() {
    if (!this.name) return this.list;
    const age = this.kept ? this.now() - this.kept.at : Infinity;
    if (!(age >= 0 && age < STUN_KEEP_MS)) { this.kept = null; this.refresh(); return this.list; }
    return [{ urls: `stun:${this.kept.address}${this.port}` }, ...this.list];
  }

  // An offer is ready. Without a public address in it, the kept one may be dead: the next offer goes by name.
  offered(sdp) {
    this.mute = !/ typ srflx/.test(sdp);
    if (!this.mute) return;
    // (By name before another server is asked: the kept address may be what is dead.)
    if (this.kept) { this.kept = null; return; }
    this.turn++;
    this._choose();
  }
}
