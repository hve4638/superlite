// 플러그인에 앱의 vue 를 노출하는 진입 (ticket plugin-views) — vite.config 가 /vue.js 로 내고 index.html 의 import map 이
// 'vue' 를 여기로 잇는다. 앱 코드는 이 파일을 import 하지 않는다 (앱 번들과 vue 청크를 공유해 인스턴스는 하나)
export * from 'vue';
