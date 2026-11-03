# @superlite/plugin

superlite 플러그인 API 의 타입 선언. 런타임 코드는 없고 npm 에 올리지 않는다.

플러그인은 `plugin.json` + ESM `main.js` 폴더다. `~/.config/superlite[-dev]/plugins/<id>/` 에 놓으면 시작 때 로드되고, 설정 탭의 개발 폴더에 적으면 파일이 바뀔 때 다시 로드된다. `template/hello/` 가 최소 예시다.

화면은 `api.views.register(id, { mount(el, ctx), unmount, files? })` 로 등록한다. `el` 은 Shadow DOM 안이라 플러그인 CSS 가 앱과 갈리고, `files` glob 에 맞는 파일을 열면 편집기 대신 그 뷰가 탭으로 뜬다. 같은 뷰가 탭·카드(`views.open(id, state, { as: 'card' })`)·사이드바 뷰릿(`api.sidebar.register`)에 들어간다. `template/csv-view/` 는 순수 DOM 예시(.csv 표), `template/vue-hello/` 는 Vue 예시다 — `import ... from 'vue'` 는 앱의 import map 이 앱 번들의 vue 로 잇는다.

`plugin.json` 에 `"apiVersion": 2` 를 적으면 새 방식이다. `main` 은 창이 아니라 세션 머신(원격 세션이면 그 원격)의 node 에서 한 번 돌고 `MainApi` 를 받는다. 셸 동사(`verbs`)와 설정(`settings`)은 `plugin.json` 에 선언하고, main 은 `api.verbs.handle(name, run)` 으로 처리 함수만 붙인다. 화면 일은 창의 플러그인이 `api.expose` 로 공개한 함수를 main 이 `api.window` 로 찾아 부른다. `template/main-hello/` 와 짝 ui 플러그인 `template/main-hello-ui/` 가 예시다. apiVersion 이 없는 기존 방식 workspace 플러그인은 원격 머신에서 당분간 그대로 돌고, slcode 가 새 방식으로 옮긴 다음 판부터는 원격 머신에서 로드하지 않는다.

새 방식 플러그인이 `plugin.json` 의 `env` 에 셸 환경변수 이름을 적으면, 셸에서 그 플러그인의 동사를 실행할 때 그 이름의 값만 `ctx.env` 로 받는다. 이름은 정확히 같아야 하고 와일드카드는 없다. 셸에 없는 이름은 빠진다. 값은 셸에서 누구나 바꿔 넣을 수 있으니 권한 판단에 쓰지 말고 정보로만 쓴다. 사용자는 Install 과 Update 때 이 목록을 보고 설치를 정한다. `template/env-hello/` 가 어느 에이전트 세션이 불렀는지 알리는 예시다.

새 방식 플러그인이 `plugin.json` 의 `bin` 에 명령 이름과 플러그인 폴더 기준 경로를 적으면(`{ "slcode": "bin/linux-x64/bin/slcode" }`), superlite 터미널 카드와 서비스 카드에서 그 이름으로 실행할 수 있다. superlite 는 세션 머신의 `~/.config/superlite/plugin-bin/` 에 그 파일을 가리키는 링크를 두고 이 폴더를 superlite 터미널의 PATH 에만 넣는다. 바깥 셸의 PATH 는 그대로다. 파일은 설치 뒤에 받아도 되고, 받은 순간부터 실행된다. 설치·Update·끄기·제거는 이미 열린 터미널에도 다음 실행부터 반영된다. 같은 머신의 다른 플러그인이 이미 쓰는 이름은 설치할 수 없고, `superlite`·`sl` 은 쓸 수 없다. 지금은 Linux·macOS 에서만 동작한다. `template/bin-hello/` 가 예시다.

새 방식의 창 쪽 코드는 격리된 iframe(`sandbox="allow-scripts"`)에서 돈다. `renderer` 는 창마다 하나 돌며 명령·사이드바·인터페이스 공개를 맡고(`RendererApi`), 화면은 `views` 에 뷰마다 진입 파일을 적어 그 파일의 `mount(el, ctx)` 가 카드·탭·사이드바마다 따로 돈다(`ViewCtx`). 둘은 변수를 함께 쓰지 못해 `views.post`·`ctx.post` 로 주고받고, 짝 main 은 `main.call` 로 부른다. api 의 함수는 모두 Promise 를 돌려준다. 진입 파일은 번들된 ESM 한 파일이어야 한다(상대 import 와 `vue` import map 은 없다). form 제출, alert, 새 창, `navigator.clipboard`, localStorage 는 iframe 안에서 동작하지 않는다. 화면 안에 넣은 서비스 웹(`webUrl()`)도 같은 제약을 받는다(목록과 대신 쓸 것은 `index.d.ts` 의 새 방식 절). `template/main-hello/` 의 `renderer.js`·`card.js` 가 예시다.

카드는 같은 자리에서 다른 카드로 바꿀 수 있다. `views.open(id, state, { as: 'card', replace: 대상 })` 의 대상은 터미널 카드의 tmux id(동사가 받은 `ctx.tmux`)나 이 플러그인의 카드의 `ctx.tabId` 다. 새 카드가 대상 자리에 들어가고 대상은 닫을 때처럼 끝난다(터미널은 tmux 세션 종료, owned 서비스 release, `card.removed` reason `replaced`). `staged: true` 를 함께 주면 새 카드가 숨긴 채 떠서 준비하고, 새 카드가 `ctx.commitReplace()` 를 부를 때 자리를 넘겨받는다. 실패하면 `ctx.cancelReplace()`, 대상 카드가 기다리다 끊을 때는 `ctx.cancelStaged()` 를 부른다. 취소된 숨긴 카드는 `card.removed` reason `cancelled` 와 `replacing`(대상의 `ctx.card`)으로 알린다.

`api.llm.experiment.chat(input, { past })` 는 설정 › AI Model 에 적은 OpenAI 호환 모델에 묻는다. 실험 API 라 언제든 바뀐다. 돌려받은 결과를 `past` 로 다시 넣으면 대화가 이어진다. main 에는 없다. `template/llm-hello/`(기존 방식)와 `template/llm-hello-v2/`(새 방식 화면)가 예시다.

타입을 쓰려면 플러그인의 package.json 에 이 폴더를 건다.

```json
{ "devDependencies": { "@superlite/plugin": "file:../code-superlight/plugin-api" } }
```
