import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';

// Exercise the prepared native browser controller. Only the device graph, Peer and clock are synthetic.
const devices = {
  './microphone-meter.js': 'export const createMicrophoneMeter = () => ({dispose(){}});',
  './webrtc-playback.js': 'export const createWebRtcPlayback = () => ({stop(){}});',
  './webrtc-input.js': 'export const createWebRtcInput = (_context, stream) => ({stream,dispose(){}});',
};
const hooks = registerHooks({resolve(specifier, context, next) {
  if (Object.hasOwn(devices, specifier)) {
    return {url:'data:text/javascript,' + encodeURIComponent(devices[specifier]),shortCircuit:true};
  }
  if (specifier.endsWith('.js') && context.parentURL?.includes('/.build/webspeak/')) {
    return next(specifier.replace(/\.js$/,'.ts'),context);
  }
  return next(specifier,context);
}});
const {createWebRtcTransport} = await import('../.build/webspeak/web/src/voice/webrtc-transport.ts')
  .finally(() => hooks.deregister());

const candidate = 'a=candidate:1 1 udp 2122260223 127.0.0.1 40100 typ host';
function fixture(t) {
  const timers = new Map(), fallbacks = [], sent = [];
  let timerId = 0;
  class Peer {
    connectionState = 'new';
    iceGatheringState = 'complete';
    addTrack() {}
    getReceivers() { return []; }
    async createOffer() { return {type:'offer',sdp:'v=0'}; }
    async setLocalDescription(description) { this.localDescription = description; }
    async setRemoteDescription(description) { this.remoteDescription = description; }
    close() { this.connectionState = 'closed'; }
  }
  const original = Object.getOwnPropertyDescriptors(globalThis);
  globalThis.window = {
    setTimeout(fn,ms) { assert.equal(ms,8000); timers.set(++timerId,fn); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  };
  globalThis.RTCPeerConnection = Peer;
  t.after(() => {
    transport.stop();
    for (const name of ['window','RTCPeerConnection']) {
      if (original[name]) Object.defineProperty(globalThis,name,original[name]);
      else delete globalThis[name];
    }
  });
  const stream = {getAudioTracks:() => [{readyState:'live'}]};
  const transport = createWebRtcTransport({
    prepareMicrophone:async () => ({context:{},stream,processedStream:stream}),
    stopPcm(){}, muted:()=>false, inputVolume:()=>1, accompanimentActive:()=>false,
    releaseAccompaniment(){}, onReady(){}, onLevel(){}, playback:{},
    async onFallback(reason,current) { assert.ok(current()); fallbacks.push(reason); },
  });
  const start = () => transport.start({isCurrent:()=>true,send:msg=>sent.push(msg.type)});
  const answer = line => transport.applyAnswer({type:'answer',sdp:['v=0',line,''].join('\r\n')});
  return {transport,start,answer,timers,fallbacks,sent};
}

test('a complete answer without a usable RTP/UDP candidate falls back once on the same signaling connection', async t => {
  const {transport,start,answer,fallbacks,sent,timers} = fixture(t);
  for (const invalid of ['',candidate.replace('udp','tcp'),candidate.replace('40100','0')]) {
    await start();
    const peer = transport.peer;
    await answer(invalid);
    assert.equal(peer.connectionState,'closed');
    assert.equal(transport.peer,null);
    assert.equal(timers.size,0);
  }
  assert.deepEqual(fallbacks,Array(3).fill('WEBRTC_NO_UDP_CANDIDATE'));
  assert.deepEqual(sent,Array(3).fill(['webrtcOffer','webrtcStop']).flat());
});
test('a candidate answer has one bounded connection deadline; duplicate answers cannot extend it', async t => {
  const {start,answer,timers,fallbacks,transport} = fixture(t);
  await start(); await answer(candidate);
  const entries = [...timers];
  assert.equal(entries.length,1);
  await answer(candidate);
  assert.deepEqual([...timers],entries);
  const [id,fire] = entries[0];
  timers.delete(id); fire();
  assert.deepEqual(fallbacks,['WEBRTC_CONNECTION_TIMEOUT']);
  assert.equal(transport.peer,null);
});
test('a connected peer, explicit leave and a new attempt release the deadline and ignore queued callbacks', async t => {
  const {start,answer,transport,timers,fallbacks} = fixture(t);
  for (const action of ['connect','leave','replace']) {
    await start(); await answer(candidate);
    const firedLate = [...timers.values()][0];
    if (action === 'connect') {
      transport.peer.connectionState = 'connected';
      transport.peer.onconnectionstatechange();
    } else if (action === 'leave') transport.stop();
    else await start();
    assert.equal(timers.size,action === 'replace' ? 1 : 0);
    firedLate();
    assert.deepEqual(fallbacks,[]);
  }
});
