import test from 'node:test';
import assert from 'node:assert/strict';
import {createRuntimeReceiveMix} from '../.build/webspeak/web/src/voice/runtime-receive-mix.ts';
import {createVoiceCommands} from '../.build/webspeak/web/src/voice/commands.ts';

function fixture() {
  const env = {peer: null, ready: true, nodes: new Map(), packets: [], serial: 1, master: 1, failures: false};
  const socket = {readyState: WebSocket.OPEN, send: json => env.packets.push(JSON.parse(json))};
  const commands = createVoiceCommands({socket:()=>socket, generation:()=>env.serial});
  const mix = createRuntimeReceiveMix({
    selfId:()=>1, current:()=>env.ready, peer:()=>env.peer,
    route: route=>route === 'webrtc' && !env.peer ? 'unknown' : route,
    updateWss(id) {
      if (env.nodes.has(id)) env.nodes.set(id, Math.fround(mix.effective(id) * env.master));
    },
    wssApplied: id => env.nodes.has(id) && env.nodes.get(id) === Math.fround(mix.effective(id) * env.master),
    submit: (id,volume,signal) => commands.sendAndWait('setMemberVolume',{clientId:id,volume},env.failures ? 1 : 1000,signal,true),
    changed() {},
  });
  for(const id of [1,42,43]) mix.enroll(id);
  const handle=mix.publicId(42);
  const change=(value,route='webrtc',signal=new AbortController().signal)=>mix.change(handle,value,signal,route);
  const last=()=>env.packets.at(-1).requestId;
  return {env,mix,commands,handle,change,last};
}
const code = expected=>e=>e?.code === expected;
test('WSS mix distinguishes a staged setting and the current playback-node coefficient', async () => {
  const {mix,env,change}=fixture();
  await change({gain:2.5},'wss');
  assert.equal(mix.snapshot(42,'wss').status,'staged');
  env.master=0.5; env.nodes.set(42,mix.effective(42)*env.master);
  assert.equal(mix.snapshot(42,'wss').appliedGain,2.5);
  await change({muted:true},'wss'); assert.equal(env.nodes.get(42),0);
  await change({gain:1.5},'wss'); assert.equal(mix.snapshot(42,'wss').appliedGain,0);
  await change({muted:false},'wss'); assert.equal(env.nodes.get(42),0.75);
  assert.equal(mix.snapshot(42,'wss').appliedGain,1.5); assert.equal(mix.effective(43),1);
  env.nodes.delete(42); assert.equal(mix.snapshot(42,'wss').appliedGain,null);
  assert.equal(env.packets.length,0);
});
test('WebRTC accepts only a matching commandCompleted; mute restores the latest setting', async () => {
  const {mix,env,commands,change,last}=fixture();
  env.peer={};
  const cmd=change({gain:2.5}), id=last();
  commands.settle(id,undefined,false); commands.settle(id+'x',undefined,true);
  assert.equal(mix.snapshot(42,'webrtc').gain,1);
  await assert.rejects(change({muted:true}),code('busy'));
  commands.settle(id,undefined,true); await cmd;
  assert.deepEqual(mix.snapshot(42,'webrtc'),{memberId:mix.publicId(42),gain:2.5,locallyMuted:false,status:'submitted',appliedGain:null});
  const mute=change({muted:true}); assert.equal(env.packets.at(-1).payload.volume,0);
  commands.settle(last(),undefined,true); await mute;
  await change({gain:1.5}); assert.equal(env.packets.length,2);
  const restore=change({muted:false}); assert.equal(env.packets.at(-1).payload.volume,1.5);
  commands.settle(last(),undefined,true); await restore;
  assert.equal(mix.snapshot(42,'webrtc').locallyMuted,false);
});
test('changed peer, cancellation, lost ACK and gateway errors cannot commit late gains', async () => {
  const {mix,env,commands,change,last}=fixture(); env.peer={};
  const previous=change({gain:3}); env.peer={}; commands.settle(last(),undefined,true);
  await assert.rejects(previous,code('retired'));
  const abort=new AbortController();
  const cancelled=change({gain:3},'webrtc',abort.signal), old=last();
  abort.abort(); commands.settle(old,undefined,true);
  await assert.rejects(cancelled,code('cancelled'));
  env.failures=true; await assert.rejects(change({gain:3}),code('timeout'));
  commands.settle(last(),undefined,true);
  const failed=change({muted:true}); commands.settle(last(),new Error('simulated'));
  await assert.rejects(failed,code('operation_failed'));
  assert.equal(mix.snapshot(42,'webrtc').gain,1);
  assert.equal(mix.snapshot(42,'webrtc').status,'staged');
});
test('reused member ID is isolated, reapplying a setting requires a fresh peer acknowledgement', async () => {
  const {mix,env,commands,handle,change,last}=fixture();
  await change({gain:2.5},'unknown');
  env.peer={}; mix.setTransport('webrtc'); assert.equal(env.packets.length,1);
  commands.settle(last(),undefined,true); await Promise.resolve(); await Promise.resolve();
  assert.equal(mix.snapshot(42,'webrtc').status,'submitted');
  env.peer={}; assert.equal(mix.snapshot(42,'webrtc').status,'staged');
  mix.setTransport('webrtc'); assert.equal(env.packets.length,2);
  const old=last(); mix.remove(42);mix.enroll(42);
  commands.settle(old,undefined,true); await Promise.resolve(); await Promise.resolve();
  assert.notEqual(handle,mix.publicId(42)); assert.equal(mix.effective(42),1);
  await assert.rejects(change({gain:2}),code('invalid_state'));
  await assert.rejects(mix.change(mix.publicId(1),{gain:2},new AbortController().signal,'webrtc'),code('invalid_state'));
  const pending=mix.change(mix.publicId(42),{gain:2},new AbortController().signal,'webrtc');
  mix.clear(); await assert.rejects(pending,code('cancelled'));
});
