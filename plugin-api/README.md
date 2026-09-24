# @superlite/plugin

superlite 플러그인 API 의 타입 선언. 런타임 코드는 없고 npm 에 올리지 않는다.

플러그인은 `plugin.json` + ESM `main.js` 폴더다. `~/.config/superlite[-dev]/plugins/<id>/` 에 놓으면 시작 때 로드되고, 설정 탭의 개발 폴더에 적으면 파일이 바뀔 때 다시 로드된다. `template/hello/` 가 최소 예시다.

화면은 `api.views.register(id, { mount(el, ctx), unmount, files? })` 로 등록한다. `el` 은 Shadow DOM 안이라 플러그인 CSS 가 앱과 갈리고, `files` glob 에 맞는 파일을 열면 편집기 대신 그 뷰가 탭으로 뜬다. 같은 뷰가 탭·카드(`views.open(id, state, { as: 'card' })`)·사이드바 뷰릿(`api.sidebar.register`)에 들어간다. `template/csv-view/` 는 순수 DOM 예시(.csv 표), `template/vue-hello/` 는 Vue 예시다 — `import ... from 'vue'` 는 앱의 import map 이 앱 번들의 vue 로 잇는다.

타입을 쓰려면 플러그인의 package.json 에 이 폴더를 건다.

```json
{ "devDependencies": { "@superlite/plugin": "file:../code-superlight/plugin-api" } }
```
