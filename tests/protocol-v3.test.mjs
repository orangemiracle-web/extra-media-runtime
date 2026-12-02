import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {createHubClient} from '../protocol/parent.ts';
import {startRuntimeBridge} from '../protocol/runtime.ts';
import {confirmationError, validCommand, validState} from '../protocol/wire.ts';

const examples = JSON.parse(readFileSync(new URL('../docs/Media-Runtime-Protocol-v3-examples.json', import.meta.url)));
const rtc = () => structuredClone(examples.scenarios[0].frames.at(-1).state);
const idle = () => structuredClone(examples.scenarios.at(-1).frames[0].state);
const gain = (gain, memberId = '42') => ({type:'setMemberReceiveGain', memberId, gain});
const mute = muted => ({type:'setMemberReceiveMuted',memberId:'42',muted});
const threshold = thresholdPermille => ({type:'setVoiceActivationThreshold',thresholdPermille});
const error = code => exception => exception.code === code;
const capability = 'account-join/1';

function connectedWss() {
  const state = rtc();
  state.transport = 'wss';
  state.voiceActivation.effect = 'send_gate';
  Object.assign(state.receiveMix[0], {gain:1, status:'staged'});
  return state;
}

async function until(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Fixture event did not arrive');
    await delay(2);
  }
}

// Actual parent/bridge endpoints and real MessagePorts; only WindowProxy and the media adapter are synthetic.
function bind(t, {versions = [3,2,1], account = false, offer = account, negotiation = false, execute, approvedImageUrls,
  state = rtc(), supported = [3,2,1]} = {}) {
  const original = globalThis.window;
  const parent = new EventTarget(), runtime = new EventTarget(), frame = new EventTarget();
  const parentOrigin = 'https://parent.invalid', runtimeOrigin = 'https://runtime.invalid';
  const messages = [], states = [], failures = [], executed = [], snapshotVersions = [];
  let notify = () => {};
  const update = next => { Object.assign(state, next); notify(); };
  const deliver = (window, source, origin, data, ports = []) =>
    queueMicrotask(() => window.dispatchEvent(Object.assign(new Event('message'), {data,origin,source,ports})));
  frame.contentWindow = {postMessage(data, origin, ports) {
    assert.equal(origin, runtimeOrigin);
    messages.push(data);
    if (data.kind === 'probe') data = {...data,versions:data.versions.filter(v => supported.includes(v))};
    deliver(runtime, runtime.parent, parentOrigin, data, ports);
  }};
  runtime.parent = {postMessage(data, origin) {
    assert.equal(origin, parentOrigin);
    messages.push(data);
    deliver(parent, frame.contentWindow, runtimeOrigin, data);
  }};
  globalThis.window = runtime;
  const close = startRuntimeBridge({parentOrigin, accountJoin:account, adapter:{
    snapshot(version) { snapshotVersions.push(version); return state; },
    subscribe(callback) { notify = callback; return () => { notify = () => {}; }; },
    reset() {},
    execute(cmd, signal, scope) { executed.push(cmd); return execute?.(cmd,signal,scope,state,update); },
  }});
  globalThis.window = parent;
  const client = createHubClient({frame,runtimeOrigin,onState:s => states.push(s),onError:c => failures.push(c),
    versions, capabilities:[...(offer ? [capability] : []), ...(negotiation ? ['rtc-negotiation/1'] : [])], approvedImageUrls});
  t.after(() => {
    client.dispose();
    close();
    if (original === undefined) delete globalThis.window; else globalThis.window = original;
  });
  return {client,state,update,executed,states,failures,messages,snapshotVersions,ready:()=>until(()=>states.at(-1)?.ready)};
}

test('the complete v3 handoff messages match production validators and request confirmations', () => {
  let snapshots = 0;
  for (const scenario of examples.scenarios) {
    const pending = new Map();
    for (const msg of scenario.frames) {
      assert.equal(msg.v,3);
      if (msg.kind === 'request') pending.set(msg.id,msg);
      if (msg.state) {
        snapshots++;
        assert.ok(validState(msg.state,3), scenario.name);
        assert.equal(validState(msg.state,2),false);
      }
      if (msg.kind !== 'reply') continue;
      const request = pending.get(msg.id);
      assert.ok(request);
      assert.equal(request.instance,msg.instance);
      assert.equal(request.epoch,msg.epoch);
      assert.equal(validCommand(request.command,3),msg.code !== 'invalid_command');
      if (msg.ok) assert.equal(confirmationError(request.command,request.generation,msg.state),undefined);
      pending.delete(msg.id);
    }
    assert.equal(pending.size,0);
  }
  assert.ok(snapshots >= 9);
});

test('v3 validates value bounds, exact nested keys, public member references and truthful path status', () => {
  for (const value of [1,8,80]) assert.ok(validCommand(threshold(value),3));
  for (const value of [0,0.8,81,NaN,Infinity,'8']) assert.equal(validCommand(threshold(value),3),false);
  for (const value of [0,1,2.5,4]) assert.ok(validCommand(gain(value),3));
  for (const value of [-1,4.01,NaN,Infinity,'1']) assert.equal(validCommand(gain(value),3),false);
  assert.equal(validCommand(gain(1,''),3),false);
  assert.equal(validCommand(mute(1),3),false);
  assert.equal(validCommand({...mute(true),extra:0},3),false);
  for (const mutate of [
    s=>{ s.voiceActivation.effect='send_gate'; }, s=>{s.voiceActivation.extra=false;},
    s=>{ s.serverImages.hostButtonIconUrl='http://local.invalid/a'; },
    s=>{ s.serverImages.bannerUrl='https://user@media.invalid/a'; },
    s=>{ s.serverImages.icon='https://media.invalid/a'; },
    s=>{s.receiveMix[0].status='applied';s.receiveMix[0].appliedGain=2.5;},
    s=>{s.receiveMix[0].appliedGain=2.5;}, s=>{s.receiveMix[0].gain=Infinity;},
    s=>{s.receiveMix.push(s.receiveMix[0]);}, s=>{s.receiveMix[0].memberId='gone';},
    s=>{s.directory='loading';}, s=>{delete s.receiveMix;}, s=>{s.receiveMix=[];},
  ]) {const s=rtc(); mutate(s); assert.equal(validState(s,3),false);}
  const wss=connectedWss(); Object.assign(wss.receiveMix[0],{locallyMuted:true,status:'applied',appliedGain:0});
  assert.ok(validState(wss,3));
  wss.receiveMix[0].appliedGain=1;assert.equal(validState(wss,3),false);
});

for (const version of [1,2,3]) {
  test('account capability and exact state projection negotiate independently at v' + version,async t => {
    const f=bind(t,{supported:[version],account:true,state:idle(),execute(cmd, _signal, scope) {
      if (cmd.type==='prepareAccountJoin') return {...scope,challengeId:'synthetic-challenge-0001'};
      if (cmd.type==='connectAccount') return Promise.reject(new Error('authorization refused'));
    }});
    await f.ready();
    assert.equal(f.client.version(),version);
    assert.deepEqual(f.client.capabilities(),[capability]);
    assert.ok(f.snapshotVersions.every(v=>v===version));
    const s=await f.client.request({type:'getState'});
    assert.ok(validState(s,version));
    assert.equal('noiseSuppression' in s,version>=2);
    assert.equal('receiveMix' in s,version===3);
    assert.deepEqual(f.executed,[]);
    const {challengeId}=await f.client.prepareAccountJoin();
    await assert.rejects(f.client.connectAccount(challengeId),error('operation_failed'));
    await assert.rejects(f.client.request({type:'connectFixed'}),error('unavailable'));
    assert.deepEqual(f.executed.map(c=>c.type),['prepareAccountJoin','connectAccount']);
    await assert.rejects(f.client.request(threshold(8)),error(version===3?'invalid_state':'invalid_command'));
  });
}
test('v3 without the account grant cannot prepare or connect an account',async t=>{
  const f=bind(t,{offer:true,account:false}); await f.ready();
  assert.deepEqual(f.client.capabilities(),[]);
  await assert.rejects(f.client.prepareAccountJoin(),error('unavailable'));
  assert.deepEqual(f.executed,[]);
});
test('v3 account runtime rejects an anonymous parent during probe',async t=>{
  const f=bind(t,{account:true,offer:false});
  await until(()=>f.failures.includes('incompatible_version'));
  assert.equal(f.client.version(),null); assert.deepEqual(f.executed,[]);
});

test('approved display addresses are projected independently on pushes and replies',async t=>{
  const state=rtc(), approved=state.serverImages.bannerUrl;
  const f=bind(t,{state,approvedImageUrls:[approved]}); await f.ready();
  assert.equal(f.states.at(-1).serverImages.bannerUrl,approved);
  f.update({serverImages:{bannerUrl:'https://unapproved.invalid/new.png',hostButtonIconUrl:null}});
  await until(()=>f.states.at(-1).serverImages.bannerUrl===null);
  assert.deepEqual((await f.client.request({type:'getState'})).serverImages,{bannerUrl:null,hostButtonIconUrl:null});
});

test('threshold change is committed only after its value is observed on an active microphone',async t=>{
  const f=bind(t,{execute(cmd,_sig,_scope,s,update) {
    if (cmd.thresholdPermille===35) update({voiceActivation:{...s.voiceActivation,thresholdPermille:35}});
  }});
  await f.ready(); f.update({microphone:'muted'});
  const success=await f.client.request(threshold(35)); assert.equal(success.microphone,'muted'); assert.equal(success.voiceActivation.effect,'self_indicator');
  await assert.rejects(f.client.request(threshold(36)),error('operation_failed'));
  f.update({microphone:'requesting'});
  await assert.rejects(f.client.request(threshold(36)),error('invalid_state'));
});
test('member controls share a per-member lock, confirm the requested setting and tolerate staged WSS',async t=>{
  let release;
  const f=bind(t,{state:connectedWss(),execute(cmd,_signal,_scope,s,update) {
    if(cmd.type==='setMemberReceiveGain')return new Promise(resolve=>{release=()=>{
      update({receiveMix:[{...s.receiveMix[0],gain:cmd.gain}]});resolve();
    };});
  }});
  await f.ready();const pending=f.client.request(gain(2.5));
  await until(()=>release);
  await assert.rejects(f.client.request(mute(true)),error('busy'));
  release();const s=await pending;assert.equal(s.receiveMix[0].appliedGain,null);
  await assert.rejects(f.client.request(mute(true)),error('operation_failed'));
  await assert.rejects(f.client.request(gain(1,'11')),error('invalid_state'));
  await assert.rejects(f.client.request(gain(1,'gone')),error('invalid_state'));
});
test('new member settings cannot be confirmed by an old account generation or completed after timeout',async t=>{
  let complete, aborted;
  const f=bind(t,{execute(_cmd,signal){
    aborted=signal;
    return new Promise(resolve=>{complete=resolve;});
  }});
  await f.ready();const retired=assert.rejects(f.client.request(gain(2.5)),error('retired'));
  await until(()=>complete);
  f.update({sessionGeneration:f.state.sessionGeneration+1}); complete();await retired;
  complete=undefined;
  const timeout=assert.rejects(f.client.request(gain(2),{timeoutMs:30}),error('timeout'));
  await until(()=>complete);await timeout;await until(()=>aborted.aborted);complete();
  const s=await f.client.request({type:'getState'});assert.equal(s.receiveMix[0].gain,2.5);
});

for (const version of [1, 2, 3]) {
  test('RTC negotiation observation is scoped to opted-in v3 peers (v' + version + ')', async t => {
    const state = {...idle(), rtcNegotiating:false};
    const f = bind(t, {state, account:true, negotiation:true, supported:[version]});
    await f.ready();
    assert.equal(f.client.capabilities().includes('rtc-negotiation/1'),version === 3);
    assert.equal('rtcNegotiating' in f.states.at(-1),version === 3);
    if (version !== 3) return;
    f.update({connection:'connected',rtcNegotiating:true});
    await until(() => f.states.at(-1)?.rtcNegotiating === true);
    const reply = await f.client.request({type:'getState'});
    assert.equal(reply.transport,'unknown');
    assert.equal(reply.rtcNegotiating,true);
    assert.equal(validState(reply,3),false);
    for (const change of [{connection:'connecting'}, {transport:'webrtc'}, {rtcNegotiating:'yes'}]) {
      assert.equal(validState({...reply,...change},3,['rtc-negotiation/1']),false);
    }
  });
}
test('an old v3 parent receives the original exact snapshot even during negotiation', async t => {
  const f = bind(t,{state:{...idle(),connection:'connected',rtcNegotiating:true}});
  await f.ready();
  assert.equal('rtcNegotiating' in f.states.at(-1),false);
  assert.ok(validState(f.states.at(-1),3));
});
