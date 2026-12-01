import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const root = fileURLToPath(new URL('../',import.meta.url));
const source = path.join(root,'upstream/webspeak');
const build = path.join(root,'.build');
fs.mkdirSync(build,{recursive:true});
const stage = fs.mkdtempSync(path.join(build,'stage-'));
try {
  for (const line of fs.readFileSync(path.join(root,'scripts/upstream-inputs.sha256'),'utf8').trim().split('\n')) {
    const [,hash,relative] = /^([0-9a-f]{64})  (.+)$/.exec(line) ?? [];
    if (!relative || relative.split('/').some(p=>p==='..'||p==='')) throw Error('Invalid upstream manifest');
    const bytes=fs.readFileSync(path.join(source,relative));
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw Error('Upstream input changed: '+relative);
    const dest=path.join(stage,relative);
    fs.mkdirSync(path.dirname(dest),{recursive:true}); fs.writeFileSync(dest,bytes);
  }
  const patches=path.join(root,'patches');
  if (fs.existsSync(patches)) for (const name of fs.readdirSync(patches).filter(n=>n.endsWith('.patch')).sort()) {
    execFileSync('patch',['--fuzz=0','--batch','--forward','-p1','-i',path.join(patches,name)],{cwd:stage,stdio:'inherit'});
  }
  for (const dir of ['','web']) {
    const deps=path.join(source,dir,'node_modules');
    if (!fs.statSync(deps).isDirectory()) throw Error('Run npm run bootstrap first');
    fs.symlinkSync(deps,path.join(stage,dir,'node_modules'),'dir');
  }
  // This directory is exclusively generated from pinned, verified inputs.
  const dest=path.join(build,'webspeak');
  fs.rmSync(dest,{recursive:true,force:true}); fs.renameSync(stage,dest);
} finally { fs.rmSync(stage,{recursive:true,force:true}); }
const { prepareRnnoise } = await import('./prepare-rnnoise.mjs');
prepareRnnoise(root);
