// Exercise the real session adapter with Vue and a deterministic in-process voice controller.
// No TS3, browser device, network service or long-lived credential is needed.
import assert from 'node:assert/strict';
import { registerHooks, createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { approvedServerImages, serverImagesFor } from '../runtime/server-images.ts';

const require = createRequire(import.meta.url);
const vueUrl = pathToFileURL(require.resolve('../upstream/webspeak/web/node_modules/vue')).href;
const {createRenderer, reactive, shallowRef, ref, nextTick} = require('../upstream/webspeak/web/node_modules/vue');

test('server image config is an exact source-to-display map and never represents the Host Button', () => {
  const source = 'https://assets.example.invalid/gfx/banner.png';
  const display = 'https://media.example.invalid/approved/banner.webp';
  const map = approvedServerImages({[source]:display, [source + '/other']:'data:image/png;base64,AA', 'https://user@example.invalid/a':display});
  assert.equal(map.size, 1);
  assert.deepEqual(serverImagesFor(source, map), {bannerUrl:display,hostButtonIconUrl:null});
  for (const value of [null, source + '?new=1', display, 'http://assets.example.invalid/gfx/banner.png']) {
    assert.deepEqual(serverImagesFor(value, map), {bannerUrl:null,hostButtonIconUrl:null});
  }
  for (const invalid of [null, undefined, 'bad', [display]]) assert.equal(approvedServerImages(invalid).size,0);
});

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'vue') return {url:vueUrl,shortCircuit:true};
    if (specifier === '@webspeak/composables/useVoiceWebSocket') {
      return {url:'data:text/javascript,export const useVoiceWebSocket=()=>globalThis.__sessionV3Voice',shortCircuit:true};
    }
    if (/^\.\.?\/[\w/-]+$/.test(specifier)) return next(specifier + '.ts', context);
    return next(specifier, context);
  },
});
const {useRuntimeSession} = await import('../runtime/session.ts').finally(()=>hooks.deregister());

test('session keeps v1/v2 IDs, projects reactive v3 controls and separates manual leave from binding retirement', async t => {
  const renderer = createRenderer({
    createComment:()=>({}), insert(){}, remove(){}, nextSibling:()=>null, parentNode:()=>null,
  });
  const source = 'https://assets.example.invalid/banner.png';
  const display = 'https://media.example.invalid/approved/cover.webp';
  const observedPeer = shallowRef(null);
  let sampleMedia;
  const v = {
    state:reactive({connected:false,tsClientId:1,microphoneErrorCode:'',audioNoticeCode:''}),
    ws:shallowRef(null), voxThreshold:ref(.008),serverInfo:shallowRef(null),
    channels:reactive([]),speakingIds:new Set(),microphoneMuted:ref(false),directoryReceived:ref(false),
    socketAudioObserved:ref(true),
    runtimeMedia:()=>({track:'live',pending:false,context:'running',output:null,peer:observedPeer.value}),
    runtimeNoiseSuppression:()=>({level:'off',browser:false,rnnoise:false}),
    checkSupport:()=>false,runtimeCleanup:()=>Promise.resolve(),
    connect(){queueMicrotask(()=>{v.state.connected=true;});},
    disconnect(){v.state.connected=false;v.channels.length=0;v.directoryReceived.value=false;v.serverInfo.value=null;},
    setVoxThreshold(rms){v.voxThreshold.value=rms;},
    runtimeMemberId:id=>'entry-'+id,
    runtimeReceiveMix:id=>({memberId:'entry-'+id,gain:1,locallyMuted:false,status:'staged',appliedGain:null}),
    setRuntimeMixTransport(){},
  };
  const priorWindow=Object.getOwnPropertyDescriptor(globalThis,'window');
  const priorFetch=globalThis.fetch;
  globalThis.window={setInterval(fn){sampleMedia=fn;return 1;},clearInterval(){}};
  globalThis.fetch=async path=>{
    assert.equal(path,'/api/public-config');
    return Response.json({version:'0.3.3',initialized:true,accessMode:'fixed'});
  };
  globalThis.__sessionV3Voice=v;
  let adapter;
  const app=renderer.createApp({setup(){
    adapter=useRuntimeSession({serverImageMap:approvedServerImages({[source]:display})}).adapter;
    return ()=>null;
  }});
  app.mount({});
  t.after(()=>{
    app.unmount();delete globalThis.__sessionV3Voice;globalThis.fetch=priorFetch;
    if (priorWindow) Object.defineProperty(globalThis,'window',priorWindow); else delete globalThis.window;
  });
  const signal=new AbortController().signal;
  const scope={instance:'415187e0-676f-4b63-a44c-fc545d69b88a',epoch:1};
  const execute=command=>adapter.execute(command,signal,scope);
  const threshold={type:'setVoiceActivationThreshold',thresholdPermille:32};
  const states=[];
  const stop=adapter.subscribe(()=>states.push(adapter.snapshot(3)),3);
  t.after(stop);
  await assert.rejects(execute(threshold),{code:'invalid_state'});
  assert.equal(adapter.snapshot(3).voiceActivation.effect,null);
  await execute({type:'connectFixed'});
  v.channels.push({id:'1',parentID:'0',name:'Synthetic',members:[{id:1,nickname:'A'},{id:7,nickname:'B'}]});
  v.directoryReceived.value=true;
  v.serverInfo.value={bannerUrl:source,icon:'data:image/png;base64,AA'};
  v.microphoneMuted.value=true;
  await execute(threshold);await nextTick();
  const active=states.at(-1);
  assert.deepEqual(active.voiceActivation,{thresholdPermille:32,effect:'send_gate'});
  assert.equal(active.microphone,'muted');
  assert.deepEqual(active.serverImages,{bannerUrl:display,hostButtonIconUrl:null});
  assert.deepEqual(active.members.map(m=>m.id),['entry-1','entry-7']);
  assert.deepEqual(active.receiveMix.map(m=>m.memberId),['entry-7']);
  for (const version of [1,2]) {
    assert.deepEqual(adapter.snapshot(version).members.map(m=>m.id),['1','7']);
    assert(!('receiveMix' in adapter.snapshot(version)));
  }
  await assert.rejects(execute({type:'setMemberReceiveGain',memberId:'entry-1',gain:1}),{code:'invalid_state'});
  v.setRuntimeMemberReceive=async (id,change,gotSignal,path)=>{
    assert.equal(id,'entry-7');assert.deepEqual(change,{gain:2.5});assert.equal(gotSignal,signal);assert.equal(path,'wss');
    throw Object.assign(new Error('synthetic timeout'),{code:'timeout'});
  };
  await assert.rejects(execute({type:'setMemberReceiveGain',memberId:'entry-7',gain:2.5}),{code:'timeout'});
  v.serverInfo.value={bannerUrl:source+'?unapproved=1'};
  await nextTick();assert.equal(states.at(-1).serverImages.bannerUrl,null);
  // A signaling-only connection cannot select the path. The current native peer, selected pair
  // and audio packets belong to this media generation. Keep the clock deterministic.
  v.socketAudioObserved.value=false;
  assert.equal(adapter.snapshot(3).transport,'unknown');
  assert.equal(adapter.snapshot(3).rtcNegotiating,false);
  let selected=false, packets=2;
  const peer={connectionState:'new',async getStats(){
    return new Map([['pair',{type:'candidate-pair',state:selected?'succeeded':'in-progress'}],
      ['transport',{type:'transport',selectedCandidatePairId:'pair'}],
      ['audio',{type:'outbound-rtp',kind:'audio',packetsSent:packets}]]);
  }};
  observedPeer.value=peer;
  assert.equal(adapter.snapshot(3).rtcNegotiating,true);
  assert.equal(adapter.snapshot(3).transport,'unknown');
  const sample=async()=>{sampleMedia();await new Promise(resolve=>setImmediate(resolve));};
  peer.connectionState='connected';await sample();
  assert.equal(adapter.snapshot(3).rtcNegotiating,false);
  assert.equal(adapter.snapshot(3).transport,'unknown');
  selected=true;await sample();
  assert.equal(adapter.snapshot(3).transport,'unknown');
  packets++;await sample();
  assert.equal(adapter.snapshot(3).transport,'webrtc');
  observedPeer.value=null;
  assert.equal(adapter.snapshot(3).transport,'unknown');
  v.socketAudioObserved.value=true;
  assert.equal(adapter.snapshot(3).transport,'wss');
  await execute({type:'disconnect'});await nextTick();
  assert.equal(adapter.snapshot(3).transport,'unknown');
  assert.equal(adapter.snapshot(3).rtcNegotiating,false);
  assert.deepEqual(adapter.snapshot(3).receiveMix,[]);
  assert.equal(adapter.snapshot(3).voiceActivation.thresholdPermille,32);
  assert.deepEqual(adapter.snapshot(3).serverImages,{bannerUrl:null,hostButtonIconUrl:null});
  adapter.reset();
  assert.equal(adapter.snapshot(3).voiceActivation.thresholdPermille,8);
});
