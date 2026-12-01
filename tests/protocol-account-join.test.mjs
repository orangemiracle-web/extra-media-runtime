// Synthetic fixtures only: no production origins, accounts or credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {createHubClient} from '../protocol/parent.ts';
import {startRuntimeBridge} from '../protocol/runtime.ts';
import {ProtocolError} from '../protocol/types.ts';
import {validCommand} from '../protocol/wire.ts';
import {createAccountJoin} from '../runtime/account-join.ts';

const hk = 'https://hub.invalid', gz = 'https://runtime.invalid', cap = 'account-join/1';
const challengeId = 'synthetic-challenge-0001', proof = 'p'.repeat(40), socketToken = 't'.repeat(40);
const NativeChannel = globalThis.MessageChannel;
function message(target, origin, source, data, ports = []) {
  target.dispatchEvent(Object.assign(new Event('message'), {origin, source, data, ports}));
}
async function until(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) { assert.ok(Date.now() < deadline, 'condition timed out'); await delay(2); }
}
function empty() {
  return {sessionGeneration:0,ready:true,connection:'idle',directory:'idle',channelId:null,channels:[],members:[],
    microphone:'idle',playback:'idle',error:null,cleanup:'idle',transport:'unknown'};
}
const isCode = code => e => e instanceof ProtocolError && e.code === code;

function fixture(t, {runtimeAccount = false, offer, execute} = {}) {
  const hub = new EventTarget(), runtime = new EventTarget(), frame = new EventTarget();
  const states = [], errors = [], fromHub = [], fromRuntime = [], ports = [], onPort = [], commands = [], scopes = [];
  let state = empty();
  const parentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.MessageChannel = class extends NativeChannel {
    constructor() { super(); ports.push(this.port1); this.port1.addEventListener('message', e => onPort.push(e.data)); }
  };
  frame.contentWindow = {postMessage(data, origin, transferred = []) {
    fromHub.push(data); assert.equal(origin, gz);
    queueMicrotask(() => message(runtime, hk, runtime.parent, data, transferred));
  }};
  runtime.parent = {postMessage(data, origin) {
    fromRuntime.push(data); assert.equal(origin, hk);
    queueMicrotask(() => message(hub, gz, frame.contentWindow, data));
  }};
  const adapter = {
    snapshot: () => state, subscribe() { return () => {}; },
    reset() { state = {...empty(), sessionGeneration: state.sessionGeneration + 1}; },
    execute(cmd, signal, scope) { commands.push(cmd.type); scopes.push(scope); return execute?.(cmd, signal, scope); },
  };
  globalThis.window = runtime;
  const stop = startRuntimeBridge({parentOrigin: hk, adapter, accountJoin: runtimeAccount});
  globalThis.window = hub;
  const client = createHubClient({frame, runtimeOrigin: gz, onState: s => states.push(s), onError: e => errors.push(e),
    ...(offer ? {capabilities: offer} : {})});
  t.after(() => {
    client.dispose(); stop();
    globalThis.MessageChannel = NativeChannel;
    if (parentDescriptor) Object.defineProperty(globalThis, 'window', parentDescriptor);
    else delete globalThis.window;
  });
  const first = kind => fromHub.find(m => m.kind === kind) ?? fromRuntime.find(m => m.kind === kind);
  // Raw request over the bound port, bypassing the parent's own gate.
  async function raw(id, command) {
    const bind = fromHub.find(m => m.kind === 'bind');
    ports[0].postMessage({v:1, instance:bind.instance, epoch:bind.epoch, kind:'request', id, generation:0, timeoutMs:1000, command});
    await until(() => onPort.some(m => m.kind === 'reply' && m.id === id));
    return onPort.find(m => m.kind === 'reply' && m.id === id);
  }
  return {client, states, errors, fromHub, fromRuntime, onPort, commands, scopes, runtime, first, raw,
    ready: () => until(() => states.at(-1)?.ready)};
}

test('account commands are closed vocabulary', () => {
  assert.equal(validCommand({type:'prepareAccountJoin'}), true);
  assert.equal(validCommand({type:'connectAccount', challengeId}), true);
  for (const cmd of [{type:'prepareAccountJoin', instance:'x'}, {type:'connectAccount'}, {type:'connectAccount', challengeId:'short'},
    {type:'connectAccount', challengeId, proof}, {type:'connectAccount', challengeId:'bad id with spaces!!'}]) {
    assert.equal(validCommand(cmd), false);
  }
});

test('v1 peers keep the original wire and connectFixed', async t => {
  const f = fixture(t); await f.ready();
  for (const kind of ['probe', 'hello', 'bind']) assert.equal('capabilities' in f.first(kind), false);
  assert.deepEqual(f.client.capabilities(), []);
  await f.client.request({type:'connectFixed'});
  await assert.rejects(f.client.prepareAccountJoin(), isCode('unavailable'));
  await assert.rejects(f.client.connectAccount(challengeId), isCode('unavailable'));
  assert.deepEqual(f.commands, ['connectFixed']);
});

test('an account-capable parent is not granted account join by a v1-mode runtime', async t => {
  const f = fixture(t, {offer:[cap]}); await f.ready();
  assert.deepEqual(f.first('probe').capabilities, [cap]);
  assert.equal('capabilities' in f.first('hello'), false);
  assert.deepEqual(f.first('bind').capabilities, []);
  assert.deepEqual(f.client.capabilities(), []);
  await assert.rejects(f.client.prepareAccountJoin(), isCode('unavailable'));
  assert.equal((await f.raw(50, {type:'prepareAccountJoin'})).code, 'unavailable');
  assert.equal((await f.raw(51, {type:'connectAccount', challengeId})).code, 'unavailable');
  assert.deepEqual(f.commands, []);
});

test('an account-mode runtime refuses a parent that does not offer account-join/1', async t => {
  const f = fixture(t, {runtimeAccount:true});
  await until(() => f.errors.includes('incompatible_version'));
  assert.equal(f.fromRuntime.some(m => m.kind === 'hello'), false);
  assert.equal(f.fromHub.some(m => m.kind === 'bind'), false);
  assert.equal(f.states.at(-1), null);
});

test('account mode negotiates both ways, forbids connectFixed and returns only the public offer', async t => {
  const f = fixture(t, {runtimeAccount:true, offer:[cap], execute(cmd, _signal, scope) {
    if (cmd.type === 'prepareAccountJoin') return {challengeId, instance:scope.instance, epoch:scope.epoch};
  }});
  await f.ready();
  assert.deepEqual(f.first('hello').capabilities, [cap]);
  assert.deepEqual(f.first('bind').capabilities, [cap]);
  assert.deepEqual(f.client.capabilities(), [cap]);
  await assert.rejects(f.client.request({type:'connectFixed'}), isCode('unavailable'));
  assert.deepEqual(f.commands, []);
  const bind = f.first('bind');
  const offer = await f.client.prepareAccountJoin();
  assert.deepEqual(offer, {challengeId, instance:bind.instance, epoch:bind.epoch});
  assert.deepEqual(f.scopes.at(-1), {instance:bind.instance, epoch:bind.epoch});
  assert.deepEqual(Object.keys(f.onPort.find(m => m.join).join).sort(), ['challengeId', 'epoch', 'instance']);
  await f.client.connectAccount(challengeId);
  assert.deepEqual(f.commands, ['prepareAccountJoin', 'connectAccount']);
  assert.equal((await f.raw(50, {type:'connectFixed'})).code, 'unavailable');
});

test('an adapter result that carries the proof or another binding is refused', async t => {
  let leak = true;
  const f = fixture(t, {runtimeAccount:true, offer:[cap], execute(_cmd, _signal, scope) {
    return leak ? {challengeId, instance:scope.instance, epoch:scope.epoch, proof} : {challengeId, instance:scope.instance, epoch:scope.epoch + 1};
  }});
  await f.ready();
  await assert.rejects(f.client.prepareAccountJoin(), isCode('operation_failed'));
  leak = false;
  await assert.rejects(f.client.prepareAccountJoin(), isCode('operation_failed'));
  assert.equal(JSON.stringify([f.onPort, f.fromRuntime]).includes(proof), false);
});

test('the runtime bind must confirm exactly the granted capability', async t => {
  const f = fixture(t, {runtimeAccount:true, offer:[cap]}); await f.ready();
  const nonce = crypto.randomUUID();
  message(f.runtime, hk, f.runtime.parent, {protocol:'hub-media', kind:'probe', versions:[1], challenge:nonce, capabilities:[cap]});
  const hello = f.fromRuntime.at(-1);
  assert.equal(hello.kind, 'hello'); assert.deepEqual(hello.capabilities, [cap]);
  const pair = new NativeChannel();
  message(f.runtime, hk, f.runtime.parent, {protocol:'hub-media', kind:'bind', v:1, challenge:nonce, instance:hello.instance, epoch:99}, [pair.port2]);
  assert.equal(f.fromRuntime.at(-1).kind, 'reject');
  pair.port1.close();
  message(f.runtime, hk, f.runtime.parent, {protocol:'hub-media', kind:'probe', versions:[1], challenge:crypto.randomUUID(), capabilities:['Not A Capability']});
  assert.equal(f.fromRuntime.at(-1).kind, 'reject');
  assert.equal((await f.client.request({type:'getState'})).ready, true);
});

function backend(responses) {
  const calls = [];
  async function request(path, init) {
    calls.push({path, init, body: JSON.parse(init.body)});
    const r = responses[path];
    const value = typeof r === 'function' ? await r(init) : r;
    return {ok: value !== null && value !== undefined, json: async () => value};
  }
  return {calls, request};
}
const scope = {instance: '00000000-0000-4000-8000-000000000001', epoch: 3};
const live = () => new AbortController().signal;

test('prepare posts only the binding; redeem sends the proof once to the same origin', async () => {
  const b = backend({'/p2/challenge': {challengeId, proof}, '/p2/redeem': {socketToken}, '/p2/retire': {}});
  const join = createAccountJoin({request: b.request});
  const offer = await join.prepare(scope, live());
  assert.deepEqual(offer, {challengeId, ...scope});
  assert.deepEqual(b.calls[0].body, scope);
  assert.deepEqual([b.calls[0].init.method, b.calls[0].init.mode, b.calls[0].init.credentials, b.calls[0].init.redirect],
    ['POST', 'same-origin', 'omit', 'error']);
  const redeem = join.claim(challengeId, scope);
  assert.equal(await redeem(live()), socketToken);
  assert.deepEqual(b.calls[1], {...b.calls[1], path:'/p2/redeem', body:{challengeId, proof, ...scope}});
  await assert.rejects(redeem(live()), isCode('invalid_state'));
  assert.throws(() => join.claim(challengeId, scope), isCode('invalid_state'));
  const retired = b.calls.at(-1);
  assert.deepEqual([retired.path, retired.body, retired.init.keepalive], ['/p2/retire', {challengeId, proof, ...scope}, true]);
  assert.equal(b.calls.filter(c => c.path === '/p2/redeem').length, 1);
  assert.equal(b.calls.some(c => !c.path.startsWith('/p2/')), false);
});

test('wrong binding, expiry and supersession fail closed', async () => {
  let n = 0;
  const b = backend({'/p2/challenge': () => ({challengeId: challengeId + '-' + ++n, proof}), '/p2/retire': {}});
  const join = createAccountJoin({request: b.request, ttlMs: 20});
  let offer = await join.prepare(scope, live());
  assert.throws(() => join.claim(offer.challengeId, {...scope, epoch: 4}), isCode('invalid_state'));
  assert.throws(() => join.claim(offer.challengeId, scope), isCode('invalid_state'));
  offer = await join.prepare(scope, live());
  await delay(40);
  assert.throws(() => join.claim(offer.challengeId, scope), isCode('invalid_state'));
  const older = await join.prepare(scope, live());
  const newer = await join.prepare(scope, live());
  assert.ok(b.calls.some(c => c.path === '/p2/retire' && c.body.challengeId === older.challengeId && c.body.proof === proof));
  assert.throws(() => join.claim(older.challengeId, scope), isCode('invalid_state'));
  assert.throws(() => join.claim(newer.challengeId, scope), isCode('invalid_state'));
  join.retire();
});

test('late, aborted and malformed responses are discarded and released', async () => {
  const waits = [];
  const deferred = () => new Promise(resolve => waits.push(resolve));
  const b = backend({'/p2/challenge': deferred, '/p2/redeem': deferred, '/p2/retire': {}});
  const join = createAccountJoin({request: b.request});
  const late = join.prepare(scope, live());
  await until(() => waits.length === 1);
  join.retire(); waits[0]({challengeId, proof});
  await assert.rejects(late, isCode('cancelled'));
  assert.ok(b.calls.some(c => c.path === '/p2/retire' && c.body.challengeId === challengeId && c.body.proof === proof));
  const controller = new AbortController();
  const aborted = join.prepare(scope, controller.signal);
  await until(() => waits.length === 2);
  controller.abort(); waits[1]({challengeId, proof});
  await assert.rejects(aborted, isCode('cancelled'));
  const ok = join.prepare(scope, live());
  await until(() => waits.length === 3);
  waits[2]({challengeId, proof});
  await ok;
  const pending = join.claim(challengeId, scope)(live());
  await until(() => waits.length === 4);
  join.retire(); waits[3]({socketToken});
  await assert.rejects(pending, isCode('cancelled'));
  const bad = createAccountJoin({request: backend({'/p2/challenge': {challengeId, proof: 'short'}, '/p2/retire': {}}).request});
  await assert.rejects(bad.prepare(scope, live()), isCode('operation_failed'));
});
