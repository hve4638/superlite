// Vue 플러그인 예시 (ticket plugin-views) — `import ... from 'vue'` 는 앱의 import map 이 앱 번들의 vue(/vue.js)로 잇는다.
// 번들러 없이 h() 렌더 함수로 쓴다 (SFC 를 쓰려면 작성자가 번들에서 vue 를 external 로 두고 이 import 를 남긴다).
// 보여 주는 것: Vue 인스턴스 공유, 카운터 state 의 setState/복원, 사이드바 뷰릿, 설정값 읽기
import { createApp, h, ref, onMounted } from 'vue';

/** @param {import('@superlite/plugin').PluginApi} api */
export function activate(api) {
  api.settings.register({
    title: 'Vue Hello',
    items: [{ key: 'greeting', label: 'Greeting', type: 'string', default: 'Hello' }],
  });

  const apps = new WeakMap();
  const View = {
    props: { ctx: { type: Object, required: true } },
    setup(props) {
      const ctx = props.ctx;
      const count = ref(typeof ctx.state?.count === 'number' ? ctx.state.count : 0);
      const greeting = ref('…');
      onMounted(async () => {
        greeting.value = (await api.settings.get('greeting')) ?? 'Hello';
      });
      api.settings.onChange((key, value) => {
        if (key === 'greeting') greeting.value = String(value ?? 'Hello');
      });
      const bump = () => {
        count.value++;
        ctx.setState({ count: count.value });
        ctx.setBadge(count.value);
        ctx.setTitle(`Vue ×${count.value}`);
      };
      return () =>
        h('div', { style: 'padding:12px;font-size:13px' }, [
          h('style', '.btn{font:inherit;padding:3px 10px;margin-right:6px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;border-radius:2px;cursor:pointer}'),
          h('p', `${greeting.value} from Vue (slot: ${ctx.slot}, tab: ${ctx.tabId ?? 'none'})`),
          h('p', `count = ${count.value}`),
          h('button', { class: 'btn', onClick: bump }, '+1'),
          h('button', { class: 'btn', onClick: () => api.views.open('hello', { count: count.value }, { as: 'card', key: 'card', title: 'Vue card' }) }, 'open as card'),
        ]);
    },
  };

  api.views.register('hello', {
    title: 'Vue Hello',
    icon: 'symbol-event',
    mount(el, ctx) {
      const app = createApp(View, { ctx });
      app.mount(el);
      apps.set(el, app);
    },
    unmount(el) {
      apps.get(el)?.unmount();
      apps.delete(el);
    },
  });
  api.sidebar.register('hello', { icon: 'symbol-event', title: 'Vue Hello', view: 'hello' });
  api.commands.register({ id: 'open', title: 'Vue Hello: Open View', run: () => api.views.open('hello') });
}
