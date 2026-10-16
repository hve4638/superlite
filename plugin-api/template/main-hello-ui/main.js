// main-hello 의 짝 ui 플러그인 템플릿 — 창 쪽에서 함수 묶음을 공개하면 새 방식 플러그인의 main 이 api.window 로 찾아 부른다
// (이름은 `main-hello-ui/greeter`). 인자·반환값은 JSON 값.
/** @param {import('@superlite/plugin').PluginApi} api */
export function activate(api) {
  api.expose('greeter', {
    show(text) {
      api.notify('info', text);
      return true;
    },
  });
}
