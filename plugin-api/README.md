# @superlite/plugin

superlite 플러그인 API 의 타입 선언. 런타임 코드는 없고 npm 에 올리지 않는다.

플러그인은 `plugin.json` + ESM `main.js` 폴더다. `~/.config/superlite[-dev]/plugins/<id>/` 에 놓으면 시작 때 로드되고, 설정 탭의 개발 폴더에 적으면 파일이 바뀔 때 다시 로드된다. `template/hello/` 가 최소 예시다.

타입을 쓰려면 플러그인의 package.json 에 이 폴더를 건다.

```json
{ "devDependencies": { "@superlite/plugin": "file:../code-superlight/plugin-api" } }
```
