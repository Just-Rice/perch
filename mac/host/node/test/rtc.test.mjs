// The Mac's WebRTC peer: what its offer says, and a real connection to a werift "browser" on this Mac (loopback
// only, no STUN). A changed DTLS fingerprint must stop the connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RTCSctpTransport, RtcpPayloadSpecificFeedback, PictureLossIndication, ReceiverEstimatedMaxBitrate, RtcpTransportLayerFeedback, GenericNack } from 'werift';
import { HostPeer, peerConfig, applyWeriftPatches, fixFeedbackRouting, fixRetransmitHistory, RESEND_HISTORY, VIDEO_FMTP, VIDEO_FMTP_HIGH, VIDEO_FMTP_HIGH_PLAIN, profileOf } from '../src/rtc.mjs';
import { connect, waitConnected } from './rtc-helpers.mjs';
import { ICE_SERVERS } from '../../../site/js/shared/proto.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const lines = (sdp, re) => sdp.split(/\r?\n/).filter(l => re.test(l));
const section = (sdp, kind) => sdp.split(/\r?\nm=/).find(s => s.startsWith(kind)) ?? '';

test('the offer: H.264 only (Constrained High, as itself and as High, then Constrained Baseline) with nack, pli and REMB, sendonly; Opus both ways (for the microphone); one data section; host candidates only', async () => {
  const peer = new HostPeer({ iceServers: [], iceLoopback: true });
  try {
    const sdp = await peer.createOffer();
    assert.equal(peer.offerSdp, sdp);
    const video = section(sdp, 'video');
    const pts = video.split('\n')[0].trim().split(' ').slice(3);
    assert.equal(pts.length, 3, 'three video codecs: H.264 Constrained High under both its labels, then Constrained Baseline');
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const [pt, fmtp] of [[pts[0], VIDEO_FMTP_HIGH], [pts[1], VIDEO_FMTP_HIGH_PLAIN], [pts[2], VIDEO_FMTP]]) {
      assert.match(video, new RegExp(`a=rtpmap:${pt} [hH]264/90000`));
      assert.match(video, new RegExp(`a=fmtp:${pt} ${esc(fmtp)}`));
      for (const fb of ['nack', 'nack pli', 'goog-remb']) assert.match(video, new RegExp(`a=rtcp-fb:${pt} ${fb}\\r?\\n`));
    }
    assert.deepEqual([VIDEO_FMTP_HIGH, VIDEO_FMTP_HIGH_PLAIN, VIDEO_FMTP, null].map(p => profileOf(p && { parameters: p })),
      ['high', 'high', 'baseline', 'baseline']);
    assert.match(video, /a=sendonly/);
    assert.doesNotMatch(video, /VP8|VP9|AV1|rtx/i);
    const audio = section(sdp, 'audio');
    assert.match(audio, /a=rtpmap:\d+ OPUS\/48000\/2/i);
    assert.match(audio, /minptime=10;useinbandfec=1/);
    assert.match(audio, /a=sendrecv/);   // the Mac's sound out, the viewer's microphone back
    assert.match(sdp, /m=application 9 UDP\/DTLS\/SCTP webrtc-datachannel/);
    const cands = lines(sdp, /^a=candidate:/);
    assert.ok(cands.length > 0);
    assert.ok(cands.every(c => / typ host( |$)/.test(c)), 'no server-reflexive or relay candidates');
    assert.ok(cands.some(c => / 127\.0\.0\.1 /.test(c)), 'loopback offered in test mode');
    assert.match(sdp, /a=end-of-candidates/, 'gathering finished before the offer was handed out');
    // The no-default-STUN fix: werift would otherwise ask stun.l.google.com.
    assert.equal(peer.pc.iceTransports[0].connection.stunServer, undefined);
    assert.equal(Object.keys(peer.channels).join(), 'control,input,pointer');
  } finally {
    await peer.close();
  }
});

test('production peers get the public STUN servers, passed explicitly', () => {
  const c = peerConfig({ iceServers: ICE_SERVERS });
  assert.deepEqual(c.iceServers, ICE_SERVERS);
  assert.notEqual(c.iceServers, ICE_SERVERS, 'a copy, so werift cannot change the shared constant');
  assert.equal(c.iceAdditionalHostAddresses, undefined, 'no loopback outside test mode');
  assert.equal(c.bundlePolicy, 'max-bundle');
});

test('both werift fixes are in place', () => {
  const r = applyWeriftPatches();
  assert.deepEqual(r, { noDefaultStun: true, unorderedFlag: true });
  assert.equal(RTCSctpTransport.prototype.dataChannelOpen.name, 'dataChannelOpenFixed');
});

test('a werift viewer connects; channels have the right labels and reliability; fingerprints are the SDPs\'', async () => {
  const { host, viewer, pc, offer, answer } = await connect();
  try {
    assert.equal(await waitConnected(host), 'connected');
    // Both ends on this machine: the route is a direct one on the local network. The viewer's address may be one it
    // listed (host) or one the Mac learned from its checks (prflx).
    const route = host.route();
    assert.equal(route.kind, 'lan');
    assert.equal(route.local, 'host');
    assert.ok(['host', 'prflx'].includes(route.remote), route.remote);
    for (let i = 0; i < 100 && Object.keys(viewer.channels).length < 3; i++) await sleep(20);
    const ch = viewer.channels;
    assert.deepEqual(Object.keys(ch).sort(), ['control', 'input', 'pointer']);
    assert.equal(ch.control.ordered, true);
    assert.equal(ch.control.maxRetransmits, null, 'control is reliable');
    assert.equal(ch.input.ordered, true);
    assert.equal(ch.input.maxRetransmits, null, 'input is reliable');
    assert.equal(ch.pointer.ordered, false, 'pointer is unordered (werift fix 2)');
    assert.equal(ch.pointer.maxRetransmits, 0, 'pointer never retransmits');

    const info = host.dtlsInfo();
    assert.equal(info.state, 'connected');
    const fp = sdp => sdp.match(/a=fingerprint:(\S+) (\S+)/).slice(1).join(' ');
    assert.ok(info.local.includes(fp(offer)), 'our certificate is the one in our offer');
    assert.ok(info.remote.includes(fp(answer)), 'the viewer\'s is the one in its answer');
    assert.equal(host.answerSdp, answer);
    await assert.rejects(host.acceptAnswer(answer), /already/);

    // Text both ways on the control channel.
    const got = [];
    host.channels.control.onMessage.subscribe(d => got.push(String(d)));
    ch.control.send('{"t":"ping","n":1,"ts":2}');
    for (let i = 0; i < 100 && !got.length; i++) await sleep(10);
    assert.deepEqual(got, ['{"t":"ping","n":1,"ts":2}']);
  } finally {
    await host.close();
    await pc.close();
  }
});

test('a picture-loss request reaches the video sender it names, even when the browser\'s own SSRC is the microphone\'s', () => {
  const peer = new HostPeer({ iceServers: [], iceLoopback: true });
  try {
    const router = peer.pc.router;
    const got = [];
    const video = peer.videoSender;
    const mic = { handleRtcpPacket: p => got.push(['mic', p.feedback.count]) };
    const orig = video.handleRtcpPacket.bind(video);
    video.handleRtcpPacket = p => { got.push(['video', p.feedback.count]); return orig(p); };
    // What Chrome does: its RTCP comes from the SSRC of the microphone track it sends, which werift registers for
    // the Mac's audio receiver.
    const chromeSsrc = 4055112271;
    router.ssrcTable[chromeSsrc] = mic;
    let plis = 0;
    video.onPictureLossIndication.subscribe(() => plis++);
    router.routeRtcp(new RtcpPayloadSpecificFeedback({ feedback: new PictureLossIndication({ senderSsrc: chromeSsrc, mediaSsrc: video.ssrc }) }));
    assert.deepEqual(got, [['video', 1]]);
    assert.equal(plis, 1);
    // REMB still goes where werift sends it (by the SSRCs listed inside it).
    router.routeRtcp(new RtcpPayloadSpecificFeedback({ feedback: new ReceiverEstimatedMaxBitrate({ senderSsrc: chromeSsrc, mediaSsrc: 0, brExp: 0, brMantissa: 1000, ssrcNum: 1, ssrcFeedbacks: [video.ssrc] }) }));
    assert.deepEqual(got.at(-1), ['video', 15]);
    // Applying it twice changes nothing.
    fixFeedbackRouting(router);
    router.routeRtcp(new RtcpPayloadSpecificFeedback({ feedback: new PictureLossIndication({ senderSsrc: chromeSsrc, mediaSsrc: video.ssrc }) }));
    assert.equal(plis, 2);
  } finally {
    peer.close();
  }
});

test('a lost video packet can be resent long after werift\'s own 128-packet history has moved on, once per request burst', () => {
  const peer = new HostPeer({ iceServers: [], iceLoopback: true });
  try {
    const video = peer.videoSender;
    const resent = [];
    video.dtlsTransport = { sendRtp: (payload, header) => { resent.push(header.sequenceNumber); return Promise.resolve(); } };
    // What werift does for every packet it sends: rtpCache[sequence % 128] = the packet. 2000 of them, wrapping
    // past 65535.
    const first = 64000;
    for (let i = 0; i < 2000; i++) {
      const seq = (first + i) & 0xffff;
      video.rtpCache[seq % 128] = { header: { sequenceNumber: seq, serializeSize: 12 }, payload: Buffer.alloc(1000) };
    }
    const nack = lost => video.handleRtcpPacket(new RtcpTransportLayerFeedback({
      feedback: new GenericNack({ senderSsrc: 1, mediaSourceSsrc: video.ssrc, lost }) }));
    const old = (first + 100) & 0xffff, recent = (first + 1990) & 0xffff;
    nack([old, recent]);
    assert.deepEqual(resent, [old, recent], 'resent from Perch\'s own history');
    nack([old]);
    assert.deepEqual(resent, [old, recent], 'a repeat before the resend could arrive is not resent again');
    // One no longer kept (more than RESEND_HISTORY back) is skipped, as werift would.
    nack([(first + 2000 - RESEND_HISTORY - 5) & 0xffff]);
    assert.equal(resent.length, 2);
    assert.equal(video.nackCount, 3, 'werift still counts the requests');
    fixRetransmitHistory(video); // applying it twice changes nothing
    assert.equal(video.rtpCache.length, 128);
  } finally {
    peer.close();
  }
});

test('resends get half the target bitrate at most, and a packet over a second old is not resent', () => {
  let t = 0;
  const resent = [];
  const sender = { rtpCache: new Array(128), nackCount: 0, retransmittedPacketsSent: 0, retransmittedBytesSent: 0, headerBytesSent: 0,
    handleRtcpPacket(p) { if (p.feedback?.count === 1) this.nackCount++; },
    dtlsTransport: { sendRtp: (payload, header) => { resent.push(header.sequenceNumber); return Promise.resolve(); } } };
  fixRetransmitHistory(sender, { now: () => t });
  sender.__perchResend.rateKbps = () => 800; // half of it: 50 bytes a millisecond, 12.5 KB at most saved up
  for (let seq = 0; seq < 100; seq++) sender.rtpCache[seq % 128] = { header: { sequenceNumber: seq, serializeSize: 12 }, payload: Buffer.alloc(1000) };
  const nack = lost => sender.handleRtcpPacket(new RtcpTransportLayerFeedback({ feedback: new GenericNack({ senderSsrc: 1, mediaSourceSsrc: 2, lost }) }));
  t = 500; // 25 KB of budget earned, 12.5 KB kept
  nack([...Array(40).keys()]);
  assert.equal(resent.length, 12, 'twelve 1000-byte packets fit the budget; the rest wait for the next request');
  t = 700; // 10 KB more
  nack([...Array(40).keys()]);
  assert.equal(resent.length, 22);
  t = 1100; // everything is over a second old now
  nack([...Array(40).keys()]);
  assert.equal(resent.length, 22, 'too old to be worth resending');
});
