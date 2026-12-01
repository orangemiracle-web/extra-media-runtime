import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createHubClient} from '../protocol/parent.ts';
import {startRuntimeBridge} from '../protocol/runtime.ts';
import {validCommand, validState} from '../protocol/wire.ts';

const hubOrigin = 'https://hub.invalid';
const runtimeOrigin = 'https://voice.invalid';
const cap = 'account-join/1';
const isCode = code => error => error?.code === code;
const noise = level => ({type:'setNoiseSuppressionLevel', level});
const activeNoise = level => ({level, browser:level !== 'off', rnnoise:level === 'strong'});
const empty = () => ({
  sessionGeneration:0, ready:true, connection:'idle', directory:'idle', channelId:null, channels:[], members:[],
  microphone:'idle', playback:'idle', error:null, cleanup:'idle', transport:'unknown',
});
const connected = () => ({...empty(), connection:'connected', microphone:'live', noiseSuppression:activeNoise('strong')});
function message(target, origin, source, data, ports = []) {
  target.dispatchEvent(Object.assign(new Event('message'), {origin, source, data, ports}));
}
async function until(check) {
  const deadline = Date.now() + 1200;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'condition timed out');
    await delay(2);
  }
}

function fixture(t, {versions, legacy = false, downgradeBind = false, account = false, initial = connected(), execute} = {}) {
  const hub = new EventTarget(), child = new EventTarget(), frame = new EventTarget();
  const sent = [], received = [], errors = [], states = [], commands = [];
  let state = initial;
  let notify = () => {};
  const update = fields => {
    state = {...state, ...fields};
    notify();
  };
  frame.contentWindow = {postMessage(data, target, ports = []) {
    assert.equal(target, runtimeOrigin);
    sent.push(data);
    if (legacy && data.kind === 'probe') data = {...data, versions:data.versions.filter(version => version === 1)};
    if (downgradeBind && data.kind === 'bind') data = {...data, v:1};
    queueMicrotask(() => message(child, hubOrigin, child.parent, data, ports));
  }};
  child.parent = {postMessage(data, target) {
    assert.equal(target, hubOrigin);
    received.push(data);
    queueMicrotask(() => message(hub, runtimeOrigin, frame.contentWindow, data));
  }};
  const previousWindow = globalThis.window;
  globalThis.window = child;
  const stop = startRuntimeBridge({parentOrigin:hubOrigin, accountJoin:account, adapter:{
    snapshot:() => state,
    subscribe(listener) { notify = listener; return () => { notify = () => {}; }; },
    reset() { state = {...empty(), sessionGeneration:state.sessionGeneration + 1, noiseSuppression:{level:'strong',browser:null,rnnoise:null}}; },
    execute(command, signal, scope) {
      commands.push(command);
      if (execute) return execute(command, signal, update, scope);
      if (command.type === 'setNoiseSuppressionLevel') update({noiseSuppression:activeNoise(command.level)});
      if (command.type === 'disconnect') update({...empty(), sessionGeneration:state.sessionGeneration + 1});
    },
  }});
  globalThis.window = hub;
  const client = createHubClient({
    frame, runtimeOrigin, versions, capabilities:account ? [cap] : [],
    onState:s => states.push(s), onError:code => errors.push(code),
  });
  t.after(() => {
    client.dispose();
    stop();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });
  return {frame, client, errors, states, sent, received, commands, update,
    ready:() => until(() => states.at(-1)?.ready)};
}

test('snapshot and command validators enforce the exact schema for both versions', () => {
  assert.ok(validState(empty(), 1));
  assert.ok(validState({...empty(), noiseSuppression:null}, 2));
  assert.ok(validState({...empty(), noiseSuppression:{level:'strong', browser:true, rnnoise:null}}, 2));
  assert.equal(validState(empty(), 2), false);
  assert.equal(validState({...empty(), noiseSuppression:null}, 1), false);
  for (const value of [
    undefined, {}, {level:'maximum', browser:true, rnnoise:true},
    {level:'off', browser:'false', rnnoise:null}, {level:'off', browser:false},
    {...activeNoise('strong'), extra:true},
  ]) assert.equal(validState({...empty(), noiseSuppression:value}, 2), false);
  for (const level of ['off', 'standard', 'strong']) {
    assert.equal(validCommand(noise(level), 1), false);
    assert.equal(validCommand(noise(level), 2), true);
  }
  assert.equal(validCommand(noise('maximum'), 2), false);
  assert.equal(validCommand({...noise('strong'), extra:true}, 2), false);
});

test('highest common protocol is bound and confirmed by snapshot and noise reply', async t => {
  const f = fixture(t, {versions:[1,2]});
  await f.ready();
  assert.equal(f.client.version(), 2);
  assert.equal(f.received.find(m => m.kind === 'hello').v, 2);
  assert.equal(f.sent.find(m => m.kind === 'bind').v, 2);
  assert.deepEqual(f.states.at(-1).noiseSuppression, activeNoise('strong'));
  assert.deepEqual((await f.client.request(noise('off'))).noiseSuppression, activeNoise('off'));
  assert.deepEqual((await f.client.request({type:'getState'})).noiseSuppression, activeNoise('off'));
  assert.deepEqual((await f.client.request({type:'getDirectory'})).noiseSuppression, activeNoise('off'));
});

for (const [label, options] of [
  ['new runtime accepts a v1 parent', {versions:[1]}],
  ['new parent falls back to a v1 runtime', {versions:[2,1], legacy:true}],
]) {
  test(label, async t => {
    const f = fixture(t, options);
    await f.ready();
    assert.equal(f.client.version(), 1);
    assert.equal('noiseSuppression' in f.states.at(-1), false);
    assert.equal('noiseSuppression' in await f.client.request({type:'getState'}), false);
    await assert.rejects(f.client.request(noise('off')), isCode('invalid_command'));
    assert.deepEqual(f.commands, []);
  });
}

test('a bind must confirm the version returned in hello', async t => {
  const f = fixture(t, {versions:[2,1], downgradeBind:true});
  await until(() => f.received.some(m => m.kind === 'reject'));
  assert.equal(f.received.find(m => m.kind === 'hello').v, 2);
  assert.equal(f.states.some(state => state?.ready), false);
});

test('unavailable v2 support maps to null and a mic must be live or muted', async t => {
  const f = fixture(t, {versions:[2,1], initial:empty()});
  await f.ready();
  assert.equal(f.states.at(-1).noiseSuppression, null);
  await assert.rejects(f.client.request(noise('off')), isCode('invalid_state'));
  f.update({microphone:'denied', noiseSuppression:{level:'strong', browser:null, rnnoise:null}});
  await assert.rejects(f.client.request(noise('standard')), isCode('invalid_state'));
  assert.equal(f.commands.length, 0);
  f.update({microphone:'muted', noiseSuppression:activeNoise('strong')});
  const result = await f.client.request(noise('off'));
  assert.equal(result.microphone, 'muted');
  assert.deepEqual(result.noiseSuppression, activeNoise('off'));
});

test('success requires the confirmed level, while RNNoise fallback remains observable', async t => {
  const f = fixture(t, {versions:[2], execute(command, _signal, update) {
    if (command.level === 'strong') update({noiseSuppression:{level:'strong', browser:true, rnnoise:false}});
  }});
  await f.ready();
  await assert.rejects(f.client.request(noise('off')), isCode('operation_failed'));
  const result = await f.client.request(noise('strong'));
  assert.deepEqual(result.noiseSuppression, {level:'strong', browser:true, rnnoise:false});
});

test('concurrent changes return busy and disconnect cancels a delayed old generation', async t => {
  let release;
  let startedSignal;
  const f = fixture(t, {versions:[2], execute(command, signal, update) {
    if (command.type === 'disconnect') {
      update({...empty(), sessionGeneration:1, noiseSuppression:{level:'strong', browser:null, rnnoise:null}});
    } else {
      startedSignal = signal;
      return new Promise(resolve => { release = resolve; });
    }
  }});
  await f.ready();
  const pending = assert.rejects(f.client.request(noise('off')), isCode('cancelled'));
  await until(() => startedSignal);
  await assert.rejects(f.client.request(noise('standard')), isCode('busy'));
  const exit = await f.client.request({type:'disconnect'});
  await pending;
  assert.ok(startedSignal.aborted);
  release();
  assert.equal(exit.sessionGeneration, 1);
  assert.deepEqual((await f.client.request({type:'getState'})).noiseSuppression, {level:'strong', browser:null, rnnoise:null});
});

test('v2 account capability shares the binding without changing the join offer', async t => {
  const f = fixture(t, {versions:[2,1], account:true, execute(command, _signal, _update, scope) {
    if (command.type === 'prepareAccountJoin') return {...scope, challengeId:'fixture-challenge-0001'};
  }});
  await f.ready();
  assert.equal(f.client.version(), 2);
  assert.deepEqual(f.client.capabilities(), [cap]);
  const bind = f.sent.find(m => m.kind === 'bind');
  assert.deepEqual(await f.client.prepareAccountJoin(), {instance:bind.instance, epoch:bind.epoch, challengeId:'fixture-challenge-0001'});
  await assert.rejects(f.client.request({type:'connectFixed'}), isCode('unavailable'));
});
