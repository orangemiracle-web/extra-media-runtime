import { createApp, defineComponent, h, onBeforeUnmount, onMounted } from 'vue';
import { startRuntimeBridge } from '../protocol/runtime';
import { useRuntimeSession } from './session';
import { approvedServerImages } from './server-images';

async function allowedParent(signal: AbortSignal): Promise<{ parentOrigin: string; accountJoin: boolean; serverImageMap: ReadonlyMap<string, string> }> {
  if (window.parent === window || location.protocol !== 'https:' || !window.isSecureContext) {
    throw new Error('Invalid embedding context');
  }
  const response = await fetch('/hub-runtime/config.json', {
    signal, cache: 'no-store', credentials: 'omit', redirect: 'error', mode: 'same-origin',
  });
  if (!response.ok) throw new Error('Unavailable runtime configuration');
  const config: unknown = await response.json();
  if (!config || typeof config !== 'object' || !('parentOrigin' in config) || typeof config.parentOrigin !== 'string') {
    throw new Error('Invalid runtime configuration');
  }
  // Optional `accountJoin: true` explicitly enables account mode; when absent the original fixed join is kept.
  if ('accountJoin' in config && typeof config.accountJoin !== 'boolean') throw new Error('Invalid runtime configuration');
  const origin = new URL(config.parentOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== config.parentOrigin || origin.origin === location.origin) {
    throw new Error('Invalid parent origin');
  }
  return { parentOrigin: origin.origin, accountJoin: 'accountJoin' in config && config.accountJoin === true,
    serverImageMap: approvedServerImages('serverImageMap' in config ? config.serverImageMap : undefined) };
}

const statusLabels = {
  idle: '等待主站连接', connecting: '正在连接语音服务器', connected: '已连接语音服务器',
  disconnecting: '正在释放音频设备', failed: '连接失败，请从主站重试', interrupted: '语音连接已中断',
};

const host = document.querySelector<HTMLElement>('#app');
if (!host) throw new Error('Missing runtime host');

const loading = new AbortController();
window.addEventListener('pagehide', () => loading.abort(), { once: true });
void allowedParent(loading.signal).then(({ parentOrigin, accountJoin, serverImageMap }) => {
  if (loading.signal.aborted) return;
  const app = createApp(defineComponent({
    setup() {
      const { adapter, snapshot, retryMicrophone, unlockPlayback } = useRuntimeSession({ accountJoin, serverImageMap });
      let stop: (() => void) | undefined;
      onMounted(() => { stop = startRuntimeBridge({ parentOrigin, adapter, accountJoin }); });
      onBeforeUnmount(() => stop?.());
      return () => {
        const state = snapshot.value;
        const joined = state.connection === 'connected';
        const needsMic = state.microphone === 'denied' || state.microphone === 'failed' || state.microphone === 'requesting' || state.microphone === 'idle';
        return h('main', [
          h('p', { role: 'status' }, state.cleanup === 'pending' ? '正在释放音频设备' : statusLabels[state.connection]),
          joined && needsMic && h('button', { id: 'allow-microphone', type: 'button', onClick: retryMicrophone }, '允许麦克风'),
          joined && h('button', { id: 'unlock-playback', type: 'button', onClick: unlockPlayback }, '启用播放'),
          state.microphone === 'denied' && h('p', '浏览器已拒绝麦克风访问。请检查此页面的麦克风权限后重试。'),
          state.playback === 'blocked' && h('p', '浏览器已暂停音频，请点击“启用播放”。'),
        ]);
      };
    },
  }));
  app.mount(host);
  window.addEventListener('pagehide', () => app.unmount(), { once: true });
}).catch(() => {
  if (!loading.signal.aborted) host.textContent = '语音运行时配置不可用，请从指定主站打开。';
});

// A page restored from BFCache gets a fresh instance and handshake, without joining.
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
