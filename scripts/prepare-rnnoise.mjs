import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// The pinned 0.4.0 processor has no initialization acknowledgement. Keep its
// DSP, threading and asset packaging, adding one ready/error message at init.
export function prepareRnnoise(stage) {
  const input = join(stage, 'upstream/webspeak/web/node_modules/@sapphi-red/web-noise-suppressor/dist/rnnoise/workletProcessor.js');
  const source = readFileSync(input);
  const expected = '0a289dcd75f42ce573d70e824b6ab27190fa13940d106b4215cb44c0676f2712';
  if (createHash('sha256').update(source).digest('hex') !== expected) throw new Error('RNNoise processor input changed');
  const original = '(async()=>{let t=await s.loadBinary(e.processorOptions.wasmBinary);this.processor=p(t,{bufferSize:128,maxChannels:e.processorOptions.maxChannels}),this.destroyed&&this.destroy()})()';
  const withAck = `this.port.start(),(async()=>{try {
    const module=await s.loadBinary(e.processorOptions.wasmBinary);
    if (this.destroyed) return;
    this.processor=p(module,{bufferSize:128,maxChannels:e.processorOptions.maxChannels});
    this.port.postMessage("runtime-rnnoise-ready");
  } catch {this.port.postMessage("runtime-rnnoise-failed")}})()`;
  const code = source.toString('utf8');
  if (code.split(original).length !== 2) throw new Error('RNNoise init hook changed');
  const output = join(stage, '.build/webspeak/web/src/voice/runtime-rnnoise-worklet.js');
  writeFileSync(output, '/* @sapphi-red/web-noise-suppressor 0.4.0; runtime init acknowledgement. See third-party licenses. */\n'
    + code.replace(original, withAck).replace('//# sourceMappingURL=workletProcessor.js.map', ''));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('Expected stage directory');
  prepareRnnoise(resolve(process.argv[2]));
}
