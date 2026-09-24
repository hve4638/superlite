// superlite 플러그인 템플릿 — 이 폴더를 ~/.config/superlite-dev/plugins/hello/ 에 복사하거나
// 설정 탭의 개발 폴더에 이 폴더 경로를 적으면 로드된다. 타입은 @superlite/plugin (repo 의 plugin-api/).
/** @param {import('@superlite/plugin').PluginApi} api */
export function activate(api) {
  api.notify('info', 'hello plugin activated');
  return { greet: (name) => `hello, ${name}` };
}
