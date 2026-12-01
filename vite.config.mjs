import {fileURLToPath} from 'node:url';
const here = relative=>fileURLToPath(new URL(relative,import.meta.url));
export default {
  base:'/hub-runtime/', publicDir:false,
  resolve:{alias:[
    {find:'@webspeak',replacement:here('./.build/webspeak/web/src')},
    {find:/^vue$/,replacement:here('./upstream/webspeak/web/node_modules/vue/dist/vue.runtime.esm-bundler.js')}
  ]},
  define:{__VUE_OPTIONS_API__:false,__VUE_PROD_DEVTOOLS__:false,__VUE_PROD_HYDRATION_MISMATCH_DETAILS__:false},
  build:{target:'es2022',assetsInlineLimit:0,manifest:true},
  plugins:[{name:'runtime-source-inventory',generateBundle(_,bundle){
    const files=new Set();
    for(const output of Object.values(bundle)) if(output.type==='chunk') for(const [id,mod] of Object.entries(output.modules)){
      if(mod.renderedLength>0 && id.includes('/.build/webspeak/') && !id.includes('/node_modules/'))
        files.add(id.split('/.build/webspeak/')[1].split('?')[0]);
    }
    this.emitFile({type:'asset',fileName:'upstream-modules.json',source:JSON.stringify([...files].sort(),null,2)+'\n'});
  }}]
};
