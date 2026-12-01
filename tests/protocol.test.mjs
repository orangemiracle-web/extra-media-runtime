import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {createHubClient} from '../protocol/parent.ts';
import {startRuntimeBridge} from '../protocol/runtime.ts';
import {ProtocolError} from '../protocol/types.ts';
import {requireOrigin, validState, validCommand} from '../protocol/wire.ts';

const hk = 'https://hub.invalid', gz = 'https://runtime.invalid';
const NativeChannel = globalThis.MessageChannel;
function message(target, origin, source, data, ports = []) {
  target.dispatchEvent(Object.assign(new Event('message'), {origin, source, data, ports}));
}
async function until(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'condition timed out');
    await delay(2);
  }
}
function empty() {
  return {sessionGeneration:0,ready:true,connection:'idle',directory:'idle',channelId:null,channels:[],members:[],
    microphone:'idle',playback:'idle',error:null,cleanup:'idle',transport:'unknown'};
}
const isCode = code => e => e instanceof ProtocolError && e.code === code;

function fixture(t, setup) {
  const hub = new EventTarget(), runtime = new EventTarget(), frame = new EventTarget();
  const states = [], errors = [], fromHub = [], fromRuntime = [], ports = [], commands = [];
  let resets = 0, listener = () => {}, state = empty();
  const parentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.MessageChannel = class extends NativeChannel {
    constructor() { super(); ports.push(this.port1); }
  };
  frame.contentWindow = {postMessage(data, origin, transferred = []) {
    fromHub.push(data);
    assert.equal(origin, gz);
    queueMicrotask(() => message(runtime, hk, runtime.parent, data, transferred));
  }};
  runtime.parent = {postMessage(data, origin) {
    fromRuntime.push(data);
    assert.equal(origin, hk);
    queueMicrotask(() => message(hub, gz, frame.contentWindow, data));
  }};
  const ctx = {hub,runtime,frame,states,errors,fromHub,fromRuntime,ports,commands,
    get resets() {return resets;}, get state() {return state;}, publish() {listener();}};
  const adapter = {
    snapshot:()=>state, subscribe(fn) { listener=fn; return () => {listener=()=>{};}; },
    reset() {resets++; state={...empty(),sessionGeneration:state.sessionGeneration+1};},
    execute(cmd, signal) {commands.push(cmd.type); return setup?.(cmd,signal,ctx);}
  };
  globalThis.window = runtime;
  const stop = startRuntimeBridge({parentOrigin:hk,adapter});
  globalThis.window = hub;
  const client = createHubClient({frame,runtimeOrigin:gz,onState:s=>states.push(s),onError:e=>errors.push(e)});
  t.after(() => {
    client.dispose(); stop();
    globalThis.MessageChannel=NativeChannel;
    if (parentDescriptor) Object.defineProperty(globalThis,'window',parentDescriptor);
    else delete globalThis.window;
  });
  return Object.assign(ctx,{client,stop,ready:()=>until(()=>states.at(-1)?.ready)});
}

test('only canonical HTTPS origins and the closed command vocabulary are accepted', () => {
  requireOrigin(gz);
  for (const origin of ['*','null','http://runtime.invalid',gz+'/',gz+'/path',gz+'?x','https://user@runtime.invalid']) {
    assert.throws(()=>requireOrigin(origin));
  }
  for (const cmd of [{type:'connectFixed',url:gz},{type:'setMicrophoneMuted',muted:'false'},
    {type:'switchChannel',channelId:{}},{type:'raw'},{type:'disconnect',password:'fixture'}]) {
    assert.equal(validCommand(cmd),false);
  }
});

test('public state explicitly rejects credentials, nested extras, binaries and unknown transport values', () => {
  assert.ok(validState(empty()));
  for (const state of [{...empty(), extra:true},{...empty(),transport:'configured'},
    {...empty(),members:[{id:'1',name:'Member',channelId:'2',speaking:false,muted:false,extra:'private'}]},
    {...empty(), channels:new Uint8Array()}, {...empty(),members:Object.assign([], {extra:'private'})},
    {...empty(),channels:new Array(1)}]) assert.equal(validState(state),false);
});

test('window handshake validates source and origin, replies and updates have session ownership', async t => {
  const f=fixture(t, cmd => {
    if (cmd.type==='switchChannel') throw new ProtocolError('unknown_channel');
  });
  await f.ready();
  assert.equal(f.ports.length,1);
  const request={protocol:'hub-media',kind:'probe',versions:[1],challenge:crypto.randomUUID()};
  message(f.runtime,hk,{},request);
  message(f.runtime,'https://other.invalid',f.runtime.parent,request);
  assert.equal(f.fromRuntime.filter(m=>m.challenge===request.challenge).length,0);
  message(f.hub,gz,{}, {protocol:'hub-media',kind:'online',instance:crypto.randomUUID()});
  message(f.hub,'https://other.invalid',f.frame.contentWindow,{protocol:'hub-media',kind:'online',instance:crypto.randomUUID()});
  message(f.hub,gz,f.frame.contentWindow,{protocol:'hub-media',kind:'online',instance:crypto.randomUUID()});
  assert.equal((await f.client.request({type:'getState'})).transport,'unknown');
  assert.equal(f.ports.length,1);
  assert.deepEqual(f.commands,[]);
  await assert.rejects(f.client.request({type:'switchChannel',channelId:'2'}),isCode('unknown_channel'));
  f.state.microphone='denied'; f.publish();
  await until(()=>f.states.at(-1)?.microphone==='denied');
});

test('both ends explicitly reject incompatible versions and delayed hellos cannot bind', async t => {
  const f=fixture(t); await f.ready();
  const challenge=crypto.randomUUID();
  message(f.runtime,hk,f.runtime.parent,{protocol:'hub-media',kind:'probe',versions:[99],challenge});
  assert.equal(f.fromRuntime.at(-1).code,'incompatible_version');
  f.frame.dispatchEvent(new Event('load'));
  const nonce=f.fromHub.at(-1).challenge;
  const instance=f.fromRuntime.find(m=>m.kind==='hello').instance;
  message(f.hub,gz,f.frame.contentWindow,{protocol:'hub-media',kind:'hello',v:9,instance,challenge:nonce});
  assert.equal(f.errors.at(-1),'incompatible_version');
  message(f.hub,gz,f.frame.contentWindow,{protocol:'hub-media',kind:'hello',v:1,instance,challenge:nonce});
  assert.equal(f.ports.length,1);
});

test('runtime validates bindings, duplicate ids, command fields and generations before dispatch', async t => {
  const f=fixture(t); await f.ready();
  const meta=f.fromHub.find(m=>m.kind==='bind');
  const wire={v:1,instance:meta.instance,epoch:meta.epoch,kind:'request',generation:0,timeoutMs:1000};
  const replies=[];
  f.ports[0].addEventListener('message',e=>{if(e.data.kind==='reply') replies.push(e.data);});
  const send=extra=>f.ports[0].postMessage({...wire,...extra});
  send({id:1, instance:crypto.randomUUID(),command:{type:'connectFixed'}});
  send({id:1, epoch:meta.epoch+9,command:{type:'connectFixed'}});
  send({id:1, command:{type:'disconnect',target:'fixture'}});
  send({id:1, command:{type:'connectFixed'}});
  send({id:2, generation:3,command:{type:'connectFixed'}});
  send({id:3, command:{type:'setMicrophoneMuted',muted:true}});
  await until(()=>replies.length===3);
  assert.deepEqual(replies.map(r=>[r.id,r.code??r.ok]),[[1,'invalid_command'],[2,'retired'],[3,true]]);
  assert.deepEqual(f.commands,['setMicrophoneMuted']);
});

test('abort and timeout stop pending work and suppress late successes', async t => {
  let cancelled=0;
  const finish=[];
  const f=fixture(t,(_cmd,signal)=>new Promise(resolve=>{
    signal.addEventListener('abort',()=>cancelled++,{once:true}); finish.push(resolve);
  }));
  await f.ready();
  const controller=new AbortController();
  const first=assert.rejects(f.client.request({type:'connectFixed'},{signal:controller.signal}),isCode('cancelled'));
  await until(()=>finish.length===1); controller.abort(); await first;
  await until(()=>cancelled===1);
  await assert.rejects(f.client.request({type:'connectFixed'},{timeoutMs:35}),isCode('timeout'));
  await until(()=>cancelled===2);
  const count=f.states.length;
  finish.forEach(resolve=>resolve()); await delay(15);
  assert.equal(f.states.length,count);
  assert.equal((await f.client.request({type:'getDirectory'})).directory,'idle');
});

test('disconnect preempts pending connect, duplicate connect is suppressed', async t => {
  let aborted=false;
  const f=fixture(t,(cmd,signal)=>{
    if(cmd.type==='connectFixed') return new Promise(resolve=>signal.addEventListener('abort',()=>{
      aborted=true; resolve();
    },{once:true}));
  });
  await f.ready();
  const first=assert.rejects(f.client.request({type:'connectFixed'}),isCode('cancelled'));
  await until(()=>f.commands.length===1);
  await assert.rejects(f.client.request({type:'connectFixed'}),isCode('busy'));
  await f.client.request({type:'disconnect'}); await first;
  assert.equal(aborted,true);
  assert.deepEqual(f.commands,['connectFixed','disconnect']);
});

test('reload retires old ports, clears state, rejects pending work and does not rejoin', async t => {
  const f=fixture(t,(cmd,signal)=>{if(cmd.type==='connectFixed')return new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));});
  await f.ready();
  const pending=assert.rejects(f.client.request({type:'connectFixed'}),isCode('retired'));
  await until(()=>f.commands.length===1);
  f.frame.dispatchEvent(new Event('load'));
  assert.equal(f.states.at(-1),null);
  await pending; await f.ready();
  const binds=f.fromHub.filter(m=>m.kind==='bind');
  assert.equal(binds.length,2); assert.ok(binds[1].epoch>binds[0].epoch);
  f.ports[0].postMessage({...binds[0],kind:'request',id:10,generation:0,timeoutMs:1000,command:{type:'connectFixed'}});
  assert.equal((await f.client.request({type:'getState'})).connection,'idle');
  assert.deepEqual(f.commands,['connectFixed']);
  assert.equal(f.resets,1);
  f.client.dispose(); await until(()=>f.resets===2);
  await assert.rejects(f.client.request({type:'getState'}),isCode('unavailable'));
});


test('parent remount leaves one client per iframe and never overlaps sessions', async t => {
  const f=fixture(t); await f.ready();
  const states=[];
  const next=createHubClient({frame:f.frame,runtimeOrigin:gz,onState:s=>states.push(s)});
  t.after(()=>next.dispose());
  await assert.rejects(f.client.request({type:'getState'}),isCode('unavailable'));
  await until(()=>states.at(-1)?.ready);
  assert.equal(f.resets,1);
  assert.equal((await next.request({type:'getState'})).connection,'idle');
  assert.deepEqual(f.commands,[]);
});

test('child pagehide cancels binding and ignores probes until restored', async t => {
  const f=fixture(t); await f.ready();
  f.runtime.dispatchEvent(new Event('pagehide'));
  await until(()=>f.states.at(-1)===null);
  const count=f.fromRuntime.length;
  message(f.runtime,hk,f.runtime.parent,{protocol:'hub-media',kind:'probe',versions:[1],challenge:crypto.randomUUID()});
  assert.equal(f.fromRuntime.length,count);
  assert.equal(f.resets,1);
  f.runtime.dispatchEvent(new Event('pageshow'));
  await f.ready();
  assert.equal(f.commands.length,0);
});

test('lost heartbeat independently releases media without an exit notification', async t => {
  const timers = [];
  t.mock.method(globalThis,'setInterval',(callback,ms)=>{assert.equal(ms,15000); timers.push(callback); return {};});
  const f=fixture(t); await f.ready();
  assert.equal(timers.length,2);
  // Four child timer deliveries without letting parent replies run simulate a lost controlling page.
  for(let i=0;i<4;i++) timers[1]();
  assert.equal(f.resets,1);
  assert.deepEqual(f.commands,[]);
});
