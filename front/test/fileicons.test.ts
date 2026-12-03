// 파일 아이콘 매칭 (ticket file-icon-compound-ext) — `node --test front/test/fileicons.test.ts` (Node 22 타입 스트리핑).
// 기대값은 vs-seti-icon-theme.json 의 어두운 테마 정의다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileIcon } from '../src/theme/fileicons.ts';

const TS = '\uE099';
const JS = '\uE051';
const REACT = '\uE07D';
const BLUE = '#519aba';
const ORANGE = '#e37933';
const YELLOW = '#cbcb41';
const DEFAULT = { char: '\uE023', color: '#d4d7d6' };

test('겹친 확장자는 긴 것부터 본다 — test·spec 은 주황, 보통 파일은 원래 색', () => {
  assert.deepEqual(fileIcon('changes.test.ts'), { char: TS, color: ORANGE });
  assert.deepEqual(fileIcon('changes.spec.ts'), { char: TS, color: ORANGE });
  assert.deepEqual(fileIcon('changes.ts'), { char: TS, color: BLUE });
  assert.deepEqual(fileIcon('a.test.js'), { char: JS, color: ORANGE });
  assert.deepEqual(fileIcon('a.spec.mjs'), { char: JS, color: ORANGE });
  assert.deepEqual(fileIcon('a.js'), { char: JS, color: YELLOW });
  assert.deepEqual(fileIcon('a.spec.jsx'), { char: REACT, color: ORANGE });
  assert.deepEqual(fileIcon('a.test.tsx'), { char: REACT, color: ORANGE });
  assert.deepEqual(fileIcon('a.tsx'), { char: REACT, color: BLUE });
});

test('확장자가 셋 이상 겹쳐도 가장 긴 일치를 고른다', () => {
  assert.deepEqual(fileIcon('async-migration.rejection.test.ts'), { char: TS, color: ORANGE });
  assert.deepEqual(fileIcon('a.d.ts'), { char: TS, color: BLUE });
});

test('이름 전체가 확장자보다 먼저다', () => {
  assert.deepEqual(fileIcon('tsconfig.json'), { char: '\uE097', color: BLUE });
  assert.deepEqual(fileIcon('webpack.config.js'), { char: '\uE0A0', color: BLUE });
  assert.deepEqual(fileIcon('LICENSE'), { char: '\uE05A', color: YELLOW });
  // Seti 는 package.json 에 따로 아이콘을 두지 않는다 — 보통 json 과 같다.
  assert.deepEqual(fileIcon('package.json'), { char: '\uE055', color: YELLOW });
  assert.deepEqual(fileIcon('a.json'), { char: '\uE055', color: YELLOW });
});

test('언어 감지의 이름 — Dockerfile · Makefile · .gitignore', () => {
  assert.deepEqual(fileIcon('Dockerfile'), { char: '\uE025', color: BLUE });
  assert.deepEqual(fileIcon('Makefile'), { char: '\uE05F', color: ORANGE });
  assert.deepEqual(fileIcon('.gitignore'), { char: '\uE034', color: '#41535b' });
});

test('대소문자를 가리지 않는다', () => {
  assert.deepEqual(fileIcon('README.MD'), fileIcon('readme.md'));
  assert.deepEqual(fileIcon('A.Test.TS'), { char: TS, color: ORANGE });
  assert.deepEqual(fileIcon('DOCKERFILE'), fileIcon('Dockerfile'));
});

test('언어 감지의 이름 패턴 — Dockerfile.dev · .env.local', () => {
  assert.deepEqual(fileIcon('Dockerfile.dev'), fileIcon('Dockerfile'));
  assert.deepEqual(fileIcon('.env.local'), fileIcon('.env'));
});

test('표에 없으면 기본 아이콘 — Object.prototype 의 키에 걸리지 않는다', () => {
  assert.deepEqual(fileIcon('notes'), DEFAULT);
  assert.deepEqual(fileIcon('a.unknownext'), DEFAULT);
  assert.deepEqual(fileIcon('constructor'), DEFAULT);
  assert.deepEqual(fileIcon('a.constructor'), DEFAULT);
  assert.deepEqual(fileIcon('__proto__'), DEFAULT);
  assert.deepEqual(fileIcon(''), DEFAULT);
});
