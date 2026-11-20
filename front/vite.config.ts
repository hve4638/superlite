import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// 이 파일만 node 에서 실행된다 — DOM tsconfig 에 @types/node 를 끌어오지 않기 위한 최소 선언
declare const process: { env: Record<string, string | undefined> };

// 릴리스 채널 주입 — build.sh --channel dev 가 export 하는 SUPERLITE_CHANNEL 을 <html data-channel>
// 로 굽는다. theme/accent.css 의 :root[data-channel=dev] 가 이걸로 보라 팔레트를 고른다.
// 런타임(/version)에 붙이면 첫 페인트에 stable 색이 잠깐 보이므로 빌드 시점에 박는다.
const channel = process.env.SUPERLITE_CHANNEL;
const channelPlugin = {
  name: 'superlite-channel',
  transformIndexHtml: (html: string) =>
    channel ? html.replace('<html ', `<html data-channel="${channel}" `) : html,
};

// 플러그인의 `import ... from 'vue'` 를 앱의 vue 인스턴스로 잇는 import map (ticket plugin-views, 결정 C "선택적 import map").
// 빌드는 src/vendor-vue.ts 를 고정 이름 /vue.js 진입으로 내고(앱 번들과 vue 청크를 공유해 인스턴스가 하나), dev 서버는 그 소스를
// 그대로 가리킨다. import map 은 문서 단위라 relay 오리진에서 온 플러그인 모듈의 bare specifier 도 여기로 해석된다
const importMapPlugin = {
  name: 'superlite-importmap',
  transformIndexHtml: (html: string, ctx: { server?: unknown }) =>
    html.replace('<head>', `<head>\n    <script type="importmap">{"imports":{"vue":"${ctx.server ? '/src/vendor-vue.ts' : '/vue.js'}"}}</script>`),
};

export default defineConfig({
  plugins: [vue(), channelPlugin, importMapPlugin],
  // 진입 셋 — index.html(데스크톱)·mobile.html(모바일 셸, ticket mobile-shell — relay 가 /mobile 을 mobile.html 로 서빙)·
  // vendor-vue(플러그인용 /vue.js, 위 import map)
  build: {
    rollupOptions: {
      input: { main: 'index.html', mobile: 'mobile.html', notify: 'notify.html', vue: 'src/vendor-vue.ts' },
      // 진입의 export 를 그대로 남긴다 — 기본(앱 빌드)은 진입 export 를 버려 /vue.js 가 빈 모듈이 된다
      preserveEntrySignatures: 'strict',
      output: { entryFileNames: (c: { name: string }) => (c.name === 'vue' ? 'vue.js' : 'assets/[name]-[hash].js') },
    },
  },
  server: {
    host: true,
    port: 8793,
    // /ws 만 백엔드로 프록시 — 3층 토폴로지 (_docs/decision/process-topology.md).
    // 타깃은 backend 의 SUPERLITE_HTTP 기본값과 맞춰야 한다.
    proxy: {
      '/ws': {
        target: `http://${process.env.SUPERLITE_HTTP ?? '127.0.0.1:8795'}`,
        ws: true,
      },
      // 임베드 nvim (편집기 vim 모드) — relay 자체 엔드포인트, 같은 백엔드
      '/nvim': {
        target: `http://${process.env.SUPERLITE_HTTP ?? '127.0.0.1:8795'}`,
        ws: true,
      },
    },
  },
});
