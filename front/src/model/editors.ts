import { markRaw, reactive, watch } from '@vue/reactivity';
import type { FileContent, ThinBackend, Unopenable, WriteResult } from '../backend/types';
import { ctx, viewOf } from './ctx';
import { errText, notify } from './notifications';
import { configLabel, configReadOnly, isConfigPath, readConfig, writeConfig } from './configfiles';
import { confirm } from './dialog';
import { languageOf } from './languages';
import { settings, wordWrapDefault } from './settings';

export interface FileTab extends TabMeta {
  kind: 'file';
  /** 탭 식별자. file 탭은 path, diff 탭은 'diff:'+path */
  id: string;
  path: string;
  name: string;
  dirty: boolean;
  /** preview 탭(이탤릭). 다른 파일을 preview 로 열면 교체된다. */
  preview: boolean;
  /** 자동 줄바꿈 탭별 임시 override (Alt+Z) — 없으면 언어별 설정 기본값(settings.wordWrapDefault). 탭과 함께 사라진다 */
  wrap?: boolean;
  /** 이 탭에서만 읽기 전용 (ticket superlite-only-viewer — .slview 의 readonly 칸). 같은 문서의 다른 탭은 그대로 편집된다 */
  readOnly?: boolean;
}

export interface DiffTab extends TabMeta {
  kind: 'diff';
  id: string;
  path: string;
  /** 탭 라벨: "format.ts (Working Tree)" */
  name: string;
  /** diff 의 modified 쪽은 워킹트리 파일 그 자체라 편집·저장이 가능하다 (VS Code 동일) */
  dirty: boolean;
  preview: boolean;
  /** 워킹트리에서 지워진 파일 — diff 가 아니라 HEAD 내용을 읽기 전용 편집기로 보여 준다 (문서 없음, dirty 불가) */
  deleted?: boolean;
  /** 커밋 diff (ticket scm-commit-detail) — 이 해시의 부모 대비 diff. 양쪽 다 git 내용이라 문서가 없고
   *  읽기 전용이며 id 는 'diff:'+hash+':'+path (같은 파일의 워킹트리 diff 와 공존). rename 이관 대상 아님 */
  commit?: string;
  /** commit 과 함께 — 이름 변경된 파일의 부모 시점 경로 (original 쪽). 없으면 path */
  from?: string;
  /** 두 파일 비교 (ticket explorer-compare-selected) — original 쪽 워킹트리 파일. path 가 modified 쪽이고 양쪽 다 문서라
   *  편집·저장이 된다 (VS Code Compare Selected). id 는 compareTabId — rename 이관·닫기 확인·창 이동이 이 경로도 함께 본다 */
  against?: string;
  /** 자동 줄바꿈 탭별 임시 override — FileTab.wrap 과 같다 */
  wrap?: boolean;
}

/** hex 뷰어 탭 — 바이트는 docs 가 아니라 editors.hex 에 산다 (텍스트 문서와 공존). 편집 없음 */
export interface HexTab extends TabMeta {
  kind: 'hex';
  /** 'hex:'+path */
  id: string;
  path: string;
  /** "x (Hex)" */
  name: string;
  dirty: boolean;
  preview: boolean;
}

/** HTML 프리뷰 탭 — 같은 path 의 doc 을 공유하되 savedContent(저장분)만 그린다 (편집 버퍼는 반영하지 않는다). 편집 없음 */
export interface PreviewTab extends TabMeta {
  kind: 'preview';
  /** 'preview:'+path */
  id: string;
  path: string;
  /** "Preview x" */
  name: string;
  dirty: boolean;
  preview: boolean;
}

/** 터미널 탭 — 하단 패널 대신 편집기 탭에 산다 (terminal-usability). 문서 없음(path ''),
 *  본체는 model/terminal 의 인스턴스(term = 인스턴스 id, 페이지 전역 유일). dirty·preview·복원 이력 없음 */
export interface TerminalTab extends TabMeta {
  kind: 'terminal';
  /** 'terminal:'+term */
  id: string;
  /** 문서가 없다 — 경로 키 맵·rename·삭제 경로가 자연히 비껴간다 */
  path: '';
  /** 셸 이름 */
  name: string;
  dirty: false;
  preview: false;
  term: number;
}

/** 덱 탭 (ticket card-hierarchy·deck-unify-all-tabs) — 자기 내용이 없고 카드 목록만 있는 탭. 모든 탭은 덱이다 (사용자 결정
 *  2026-10-02): card 가 하나뿐인 single 덱은 그 card 를 그룹에 바로 두고(TabMeta 에 덱 이름·연동을 싣는다), 명시적으로 card 를 더하면
 *  그 자리에서 이 탭으로 감싸 multi 가 된다 (addCard). 터미널처럼 보관소 열쇠가 필요한 card 는 single 이어도 이 탭에 산다 — multi
 *  가 single/multi 를 가른다. single→multi 는 일방향 (card 가 다시 하나가 돼도 multi). 제목(name) = deckName ?? 첫 card 이름, card 가
 *  여럿이면 "(+N)" (refreshDeckTitle). 마지막 card 가 닫히면 탭이 사라진다. id 는 이 창 안 일련번호 deck:N */
export interface DeckTab {
  kind: 'deck';
  /** 'deck:'+n (이 창 안 일련번호 — 보관소 열쇠는 key) */
  id: string;
  path: '';
  /** 탭 제목 — refreshDeckTitle 이 맞춘다 */
  name: string;
  dirty: false;
  preview: false;
  /** 덱 표시 이름 — null 이면 첫 card 이름을 따른다. key 가 있으면 보관소의 이름 (model/decks) */
  deckName: string | null;
  cards: CardSet;
  /** TabMeta.cardBar 와 같다 */
  cardBar?: boolean;
  /** multi 덱 — card 를 명시적으로 더한 적이 있다 (card 가 둘 이상이면 늘 참). 되돌아가지 않는다 */
  multi?: boolean;
  /** TabMeta.unlinked 와 같다 (single 일 때만 뜻이 있다) */
  unlinked?: boolean;
  /** 덱 탭은 card 가 아니라 card 이름이 없다 (탭을 훑는 코드가 kind 를 가리지 않고 label 을 읽게) */
  label?: undefined;
  /** 같은 까닭으로 닫기 요청 표시도 없다 — 덱 탭 제목의 꾸밈은 tabCloseRequested 가 card 들에서 정한다 */
  closeRequested?: undefined;
  /** 상태 보관소의 덱 열쇠 (와이어 v34, ticket deck-card-model) — 보존 card 가 하나라도 있으면 붙는다. 같은 열쇠의 덱 탭이 여러
   *  자리(같은 창 분할·보조 창·다른 브라우저 탭)에 열릴 수 있고, 보존 card 와 그 순서만 보관소에 맞춘다 (model/decks). 비보존 card 는
   *  그 자리의 것이다. 없으면 이 창만의 덱 (보존 card 가 없거나 보관소가 없는 백엔드) */
  key?: string;
  /** .slview 구성 파일의 경로 (ticket superlite-only-viewer) — 있으면 이 덱은 그 파일이 정한 card 들을 한 페이지에 모두 펼쳐 그린다
   *  (SlviewView). card 는 model/slview 가 파일에 맞춰 넣고 빼므로 card 바가 없고, card 가 없어도 탭이 남는다. 제목은 파일명 */
  slview?: string;
}

/** 폴더 탭 — 탐색기 폴더를 메인 영역으로 끌어오면 yazi 식 3열(부모/현재/미리보기) 탐색 화면이
 *  탭으로 열린다 (explorer-folder-tab). path 는 현재 폴더('' = 루트) — 탭 안 이동(navigateFolderTab)이
 *  id·path·name 을 같이 바꾼다. 문서 없음, dirty·preview 없음. 커서는 path 키 folderView 맵 */
export interface FolderTab extends TabMeta {
  kind: 'folder';
  /** 'folder:'+path */
  id: string;
  path: string;
  /** 폴더명 (루트는 '/') */
  name: string;
  dirty: boolean;
  preview: boolean;
  /** 보기 스타일 — columns(yazi 3열) / details(Windows 탐색기 자세히) / icons(큰 아이콘). 탭마다, 새 탭은 folderPrefs.style */
  style: FolderStyle;
  /** 뒤로/앞으로 이력 (탭 단위) — history[histIndex] 가 현재 path */
  history: string[];
  histIndex: number;
  /** 정렬 (details·icons) — columns 는 항상 이름순 */
  sort: { key: FolderSortKey; asc: boolean };
}
export type FolderStyle = 'columns' | 'details' | 'icons';
export type FolderSortKey = 'name' | 'mtime' | 'type' | 'size';

/** 카드 (ticket terminal-tab-panes·deck-unify-all-tabs) — 덱 안의 한 장. 설정·다운로드 같은 고정 탭을 뺀 모든 종류가 card 다.
 *  card 는 기존 탭 타입을 그대로 쓴다 — 렌더링 분기(TabBody) 재사용, single(그룹에 바로 선 card)↔multi(덱 탭의 card) 사이에 타입
 *  변환이 없다. 카드 중첩 없음. 덱 안의 카드는 복원 이력(recentlyClosed)에 없다 */
export type Card = FileTab | DiffTab | HexTab | PreviewTab | TerminalTab | PluginTab | FolderTab | UrlTab;

/** 탭의 카드 목록 — activeTabId null 이면 탭 자신이 보인다. EditorGroup 과 같은 모양(TabHolder)이라 탭을 훑는 코드
 *  (holders())와 본문(TabBody·MonacoHost)이 그룹과 카드 목록을 같은 prop 으로 받는다 */
export interface CardSet {
  tabs: Card[];
  activeTabId: string | null;
}

/** 덱의 card 이벤트 (ticket deck-card-membership-events, 사용자 결정 2026-10-10) — card 를 덱 탭에 넣고 옮기는 함수가 끝에서 낸다.
 *  added 는 card 가 덱에 새로 들어옴(addCard·attachCards·새 덱), moved 는 덱에 있던 card 의 자리가 바뀜(moveCards — 같은 덱 안 순서면
 *  from 과 to 가 같다. 덱 간 이동도 left+joined 둘이 아니라 이것 하나). index 는 deck·to 안의 (첫) card 자리. card 제거는 model/decks 의
 *  onCardRemoved 다. 플러그인 버스에는 내지 않는다 */
export type CardEvent =
  | { kind: 'card.added'; card: Card; groupId: number; deck: DeckTab; index: number }
  | { kind: 'card.moved'; cards: Card[]; from: { groupId: number; deck: DeckTab }; to: { groupId: number; deck: DeckTab }; index: number };

/** 탭 목록 + 활성 탭 — 그룹과 카드 목록이 공유하는 모양 */
export interface TabHolder {
  tabs: Tab[];
  activeTabId: string | null;
}

/** 모든 탭 종류의 공통 선택 항목 — card 이름과, 그룹에 바로 선 single 덱의 덱 몫 (ticket deck-unify-all-tabs, 사용자 결정 2026-10-02).
 *  덱 탭(DeckTab)으로 감싸지면 덱 몫(deckName·unlinked·cardBar)은 덱 탭으로 옮겨 가고 label 만 card 에 남는다 */
interface TabMeta {
  /** card 표시 이름 — null·없음이면 기본 이름(name: 파일명·폴더명·주소·tmux 세션 이름 등)을 따른다. 바꿔도 파일·세션 이름은 그대로 */
  label?: string | null;
  /** 닫기 요청을 받은 card (ticket card-close-request-style) — 이름을 흐린 이탤릭·취소선으로 그린다. 보존 card 는 보관소 값을 따른다 */
  closeRequested?: boolean;
  /** single 덱의 덱 이름 — 없으면 card 이름을 따른다 */
  deckName?: string | null;
  /** 덱 이름과 card 이름의 연동이 깨졌다 — single 에서 card 바로 card 이름을 고치면 선다. 연동 중이면 덱 이름 변경이 card 이름도 바꾼다 */
  unlinked?: boolean;
  /** card 바(오른쪽 카드 목록)를 사용자가 직접 켜고 끈 값 — 없으면 multi 덱만 보인다(cardBarShown). 한 번 토글하면 그 값을 따른다 */
  cardBar?: boolean;
  /** 연결된 card 의 출처 (ticket card-link-drawer) — 이 card 를 연 card 의 id(보존이면 보관소 id, 아니면 탭 id). 그룹·순서와 무관한
   *  표시용 기록이고 부모가 닫혀도 남는다 */
  linkedFrom?: string;
  /** 연결한 때의 부모 이름 — 부모가 닫힌 뒤에도 "어디서 왔는지" 를 보이려고 */
  linkedName?: string;
}

/** 연결 열기의 자리 (ticket card-link-drawer, 사용자 결정 2026-11-27) — deck: 부모와 같은 덱의 부모 뒤 (휠 클릭). window: 보통 열기
 *  (그냥 클릭). new: 늘 새 탭 (Ctrl+클릭). 자세한 규칙은 editors.openLinked */
export type LinkMode = 'deck' | 'window' | 'new';

/** URL 탭 — sandbox iframe 으로 임의 URL 을 띄운다 (ticket browser-tab-iframe, dev 서버 미리보기 용도).
 *  문서 없음(path ''). id 는 탭마다 유일('url:'+난수) — url 은 주소칸 입력으로 바뀌므로 id 에 넣지 않는다.
 *  url 은 사용자가 입력한 값('' = 빈 탭, 주소칸만) — iframe 안에서 링크를 따라간 현재 URL 은 cross-origin 이라
 *  읽을 수 없어 추적하지 않는다 (browser-tab-full 의 자식 웹뷰 몫). 창 이동·워크스페이스 복원에는 이 값이 실린다 */
export interface UrlTab extends TabMeta {
  kind: 'url';
  /** 'url:'+난수 */
  id: string;
  path: '';
  /** 주소칸 값에서 스킴·쿼리·해시를 뗀 것, 빈 탭은 'New Tab' */
  name: string;
  dirty: boolean;
  preview: boolean;
  url: string;
  /** 데몬 위치 기준 접속 (ticket remote-port-forward) — 켜면 UrlView 가 relay 포워드(model/forward)를 거쳐 127.0.0.1:N 을
   *  프레임에 넣는다. url 은 사용자가 입력한 주소 그대로. 원격 세션의 앱에서만 의미가 있고 그 밖은 무시된다. 창 이동·
   *  워크스페이스 복원에 실린다 (포워드 주소는 싣지 않는다 — 복원 때 다시 연다) */
  proxy?: boolean;
  /** 이 탭을 연 url 앱의 키 `<plugin>/<app>` (ticket plugin-url-app) — 앱 stop 때 pluginApps 가 이 값으로 탭을 찾아 닫는다.
   *  창 이동·워크스페이스 복원에 실린다 (재시작 뒤 stop 해도 닫힌다) */
  app?: string;
}

/** 설정 탭 (ticket user-settings) — 사용자 설정 폼(SettingsView). 문서 없음(path ''), 창에 하나만(id 고정) —
 *  다시 열면 있는 탭을 활성화한다. dirty·preview·복원 이력 없음, 원문 편집은 superlite:/settings.json 파일 탭 */
export interface SettingsTab extends TabMeta {
  kind: 'settings';
  /** 'settings:' 고정 */
  id: string;
  path: '';
  /** 'Settings' */
  name: string;
  dirty: boolean;
  preview: boolean;
  /** 왼쪽 분류 목록에서 고른 분류 — 없으면 첫 분류 (ticket notify-box-options-design) */
  page?: SettingsPage;
}

/** 설정 탭의 분류 — 첫째가 기본 */
export const SETTINGS_PAGES = ['links', 'window', 'editor', 'ai', 'plugins', 'notifications'] as const;
export type SettingsPage = (typeof SETTINGS_PAGES)[number];

/** 다운로드 기록 탭 (ticket cli-control-discussion) — 셸 심 download 요청 전체 목록(DownloadsView, 크롬의 "모든
 *  다운로드 보기"). 설정 탭과 같은 규칙: 문서 없음, 창에 하나(id 고정), dirty·preview·복원 이력 없음 */
export interface DownloadsTab extends TabMeta {
  kind: 'downloads';
  /** 'downloads:' 고정 */
  id: string;
  path: '';
  /** 'Downloads' */
  name: string;
  dirty: boolean;
  preview: boolean;
}

/** 플러그인 뷰 탭 (ticket plugin-views, 결정 C) — kind 는 이것 하나, 어느 플러그인의 어느 뷰인지(pluginId·viewId)와 그 뷰가 준
 *  state(JSON) 만 기억한다. 그리는 것은 플러그인(model/pluginViews·ui/editor/PluginView). 문서 없음(path ''), preview 없음,
 *  복원 이력 없음. id 는 'plugin:'+pluginId+'/'+viewId(+':'+key) — key 없는 뷰는 창에 하나. state 는 워크스페이스 저장에 그대로
 *  실려 세션 전환·재실행 뒤 같은 값으로 mount 된다. 플러그인이 없거나 꺼져 있으면 탭은 자리만 남기고 안내를 보인다.
 *  카드로도 들어간다 (Card) — 덱 탭의 카드. name·icon·badge 는 뷰가 ctx.setTitle/setIcon/setBadge 로 바꾼다 */
export interface PluginTab extends TabMeta {
  kind: 'plugin';
  id: string;
  path: '';
  name: string;
  dirty: boolean;
  preview: boolean;
  pluginId: string;
  viewId: string;
  state?: unknown;
  /** 보존 card (ticket deck-card-model) — views.open 의 preserve. 켜져 있으면 상태 보관소에 등록되어 같은 덱을 연 모든 자리에 보인다 */
  preserve?: boolean;
  /** 보관소가 발급한 card id (보존 card) — 창과 무관한 id 라 서비스 owner·ctx.card 가 된다. 등록 전이면 없다 */
  card?: string;
  /** codicon 이름 (package 기본) */
  icon?: string;
  /** 라벨 옆 상태 배지 */
  badge?: string;
}

export type Tab = FileTab | DiffTab | HexTab | PreviewTab | TerminalTab | DeckTab | FolderTab | UrlTab | SettingsTab | DownloadsTab | PluginTab;

/** hex 뷰어 청크 크기 — 범위 읽기(readFile offset) 단위. 4KB 이상이라 항상 payload 프레임으로 온다 */
export const HEX_CHUNK = 64 * 1024;
/** 경로당 캐시 청크 상한 — 넘으면 가장 오래된 것부터 버린다 (GB 파일 스크롤에도 메모리 상수) */
const HEX_CHUNK_CAP = 64;

/** hex 뷰어 문서 — 전체 크기(stat)와 읽어 둔 청크(인덱스 → 바이트). 편집 없음 */
export interface HexDoc {
  size: number;
  chunks: Map<number, Uint8Array>;
}

/** URL 탭 이름 — 스킴·쿼리·해시를 뗀 주소, 빈 주소는 'New Tab'. 쿼리는 토큰처럼 길고 보이면 안 되는 값이 많다 (ticket editor-tab-max-width) */
export function urlTabName(url: string): string {
  return url === '' ? 'New Tab' : url.replace(/^https?:\/\//, '').replace(/[?#].*$/, '');
}

/** 탭 id 규칙 — kind 별 접두 (file 은 path 그대로) */
export function tabIdOf(kind: Tab['kind'], path: string): string {
  return kind === 'file' ? path : `${kind}:${path}`;
}

/** 비교 탭 id·라벨 (DiffTab.against) — 경로에 어떤 문자가 와도 두 쪽이 섞이지 않게 JSON 으로 */
function compareTabId(left: string, right: string): string {
  return `compare:${JSON.stringify([left, right])}`;
}
function compareTabName(left: string, right: string): string {
  return `${baseName(left)} ↔ ${baseName(right)}`;
}
/** 탭이 보이는 문서 경로 — 비교 탭은 양쪽 (왼쪽 먼저: 닫기 확인이 이 순서로 묻는다) */
function docPathsOf(t: Tab): string[] {
  return t.kind === 'diff' && t.against !== undefined ? [t.against, t.path] : [t.path];
}

/** 탭 라벨 규칙 — diff 는 호출측이 상태 접미를 붙인다. 클라이언트 설정 파일(configfiles)은 종류·프로필명 */
export function tabNameOf(kind: Tab['kind'], path: string): string {
  if (kind === 'file' && isConfigPath(path)) return configLabel(path);
  const base = baseName(path);
  if (kind === 'folder') return base || '/';
  return kind === 'hex' ? `${base} (Hex)` : kind === 'preview' ? `Preview ${base}` : base;
}

export interface EditorGroup extends TabHolder {
  id: number;
  /** 최근 본 순서(MRU) — 앞이 최근. 활성화(activate)마다 앞으로 올리고, 활성 탭을 닫으면 이웃이 아니라
   *  여기 다음 탭이 활성이 된다 (VS Code focusRecentEditorAfterClose). 스냅샷(창 이동·워크스페이스 복원)에
   *  그대로 실린다. 옛 저장본엔 없어 optional — 없으면 빈 것으로 본다 (ticket tab-open-next-mru-close) */
  mru?: string[];
  /** 그룹 잠금 — 다른 그룹이 마지막 탭을 잃어도 자동으로 접히지 않게 배치를 지킨다 (삭제로 인한
   *  자동 병합 방지만 — 사용자가 직접 닫거나 드래그로 재배치하는 것은 막지 않는다). 잠긴 그룹
   *  자신이 비면 종전대로 접히고 잠금도 사라진다 — 잠금은 탭이 있는 그룹에만 존재한다.
   *  스냅샷(창 이동·워크스페이스 복원)에 그대로 실린다 */
  locked?: boolean;
  /** 열기 우선순위 (ticket editor-group-open-priority) — 그룹을 지정하지 않는 열기(탐색기·퀵오픈·터미널 링크·검색·
   *  SCM·URL·Hex 등)는 openTarget() 이 고른 그룹으로 간다: high 그룹이 있으면 그중, 없으면 보통(undefined) 그중,
   *  low 만 남으면 low 그중 — 같은 순위끼리는 최근 포커스한 그룹(editors.groupMru) 순. 새 그룹·분할은 보통.
   *  스냅샷(창 이동·워크스페이스 복원)에 그대로 실린다 */
  openPriority?: OpenPriority;
}

export type OpenPriority = 'high' | 'low';

/** 다른 창으로 넘기는 열기 (setRemoteOpener) — 그룹을 지정하지 않은 열기 중 자기 탭을 바꾸는 것(Hex·HTML 프리뷰 전환)을
 *  뺀 전부. 받은 창이 종류별 열기 함수로 되돌린다 (sessions.openHere) */
export type OpenRequest =
  | { kind: 'file'; path: string; preview?: boolean; line?: number; focus?: boolean }
  | { kind: 'diff'; path: string; deleted?: boolean; commit?: string; from?: string; against?: string }
  | { kind: 'url'; url: string; proxy?: boolean; app?: string }
  | { kind: 'folder'; path: string }
  | { kind: 'settings'; page?: SettingsPage }
  /** 연결 열기 (openLinked, ticket card-link-cross-window) — 부모는 보낸 창에 있다. 받은 창은 자기 안에서만 자리를 고른다 */
  | { kind: 'linked'; from: { id: string; name: string }; what: LinkWhat; mode: 'window' | 'new' };

/** 연결 열기의 대상 — file 은 편집기가 쓰는 경로(wire) */
export type LinkWhat = { file: string; line?: number } | { url: string; proxy?: boolean };

/** 같은 묶음의 다른 창에 있는 card (ticket card-link-cross-window) — sessions 가 창 사이 방송으로 모은다. 서랍의 연결 목록·사슬 색·
 *  Back to·연결 열기가 창을 넘어 본다 */
export interface OtherCard {
  window: string;
  /** 탭 id */
  id: string;
  /** 서랍 id (cardDrawer.drawerId — 보존 card 는 보관소 id) */
  did: string;
  name: string;
  kind: Card['kind'];
  /** 플러그인 card 의 플러그인 id·아이콘 (아이콘이 SVG 경로면 그 플러그인 폴더에서 찾는다) */
  pluginId?: string;
  icon?: string;
  /** 파일·프리뷰는 경로, URL 은 주소 */
  target?: string;
  linkedFrom?: string;
  linkedName?: string;
  /** 그 창 어느 그룹의 활성 card 인가 */
  shown: boolean;
  /** 이 card 를 든 그룹 탭을 마지막으로 본 시각 (ms) — 연결 창 고르기(linkedWindowOf)가 창을 넘어 견준다 */
  seen: number;
}

/** 다른 창 seam (ticket card-link-cross-window) — editors 가 창을 모르기 위한 것 (setRemoteOpener 와 같은 꼴). sessions 가 건다 */
export interface OtherWindows {
  /** 다른 창들의 card — 이 창에도 있는 id 는 sessions 가 아니라 otherCards 가 거른다 (옮긴 직후 옛 방송) */
  cards(): OtherCard[];
  /** 그 창을 앞으로 올리고 그 card 를 보인다 */
  show(c: OtherCard): void;
  /** 그 창에서 연다 */
  open(window: string, req: OpenRequest): void;
}

/** 화면 배치 트리 — 리프는 그룹 id, 분기는 행(row: 좌우)/열(column: 상하) 컨테이너.
 *  그룹 순회는 flat 한 editors.groups 로 하고, 이 트리는 배치·분할 위치만 담당한다. */
export interface LayoutBranch {
  dir: 'row' | 'column';
  children: LayoutNode[];
  /** 자식별 flex 비율 — 생략 시 균등. 인덱스가 children 과 정렬된다 */
  sizes?: number[];
}
export type LayoutNode = number | LayoutBranch;

export type SplitSide = 'left' | 'right' | 'up' | 'down';

export interface Doc {
  content: string;
  savedContent: string;
  /** savedContent 가 읽힌/쓰인 시점의 디스크 etag — 저장 시 낙관적 충돌 검사에 쓴다 */
  etag: string;
  /** 열 수 없는 사유(크기 초과·이진) — 있으면 편집기 대신 안내 화면이 뜨고 content 는 '' 다.
   *  '' === '' 라 dirty 가 될 수 없어 저장 경로는 자연히 막힌다 */
  unopenable?: Unopenable;
  /** 이미지·PDF 문서의 base64 데이터 — 있으면 편집기 대신 이미지·PDF 뷰어가 뜬다 (어느 쪽인지는 확장자).
   *  content 는 unopenable 과 같은 '' 고정이라 dirty·저장 경로가 자연히 막힌다 */
  image?: string;
  /** 읽기 전용 — 편집기가 readOnly 로 열어 dirty 가 생기지 않는다 (내장 default tmux 프로필, configfiles) */
  readOnly?: boolean;
}

const RECENTLY_CLOSED_CAP = 20;

/** 세션 탭 창 이동 핸드오프의 에디터 몫 — 그룹·배치·문서 버퍼 전부 (undo·커서는 잃는다) */
export interface EditorsSnapshot {
  groups: EditorGroup[];
  layout: LayoutNode;
  activeGroupId: number;
  nextGroupId: number;
  docs: [string, Doc][];
}

/** 에디터 탭 한 개의 창 이동 핸드오프 — 탭 + 그 문서 버퍼 (다른 탭이 같은 문서를 계속 보면
 *  출처에도 남는다). doc null = 문서가 아직 로드되지 않았던 탭 — 받는 쪽이 디스크에서 연다 */
export interface TabHandoff {
  tab: Tab;
  doc: Doc | null;
  /** 카드가 있는 탭 — 문서가 있는 카드들의 버퍼 (터미널 카드는 호출측 sessions 가 PTY 스냅샷으로 따로 싣는다) */
  docs?: [string, Doc][];
}

/** 덱 탭의 덱 몫 — 터미널 card 로 다시 세워지는 덱(창 이동 스냅샷·워크스페이스 저장의 터미널 항목)이 함께 나른다. at 은 그 항목의
 *  터미널 card 가 덱 안에서 서 있던 자리 (터미널 아닌 card 가 앞에 있었으면 0 이 아니다) */
export interface DeckMeta {
  deckName: string | null;
  multi?: boolean;
  unlinked?: boolean;
  cardBar?: boolean;
  at?: number;
}

/** 덱 탭에서 덱 몫을 뜬다 — card 는 at 을 잴 card */
export function deckMetaOf(t: DeckTab, card?: Card): DeckMeta {
  const at = card ? t.cards.tabs.indexOf(card) : -1;
  return {
    deckName: t.deckName, ...(t.multi ? { multi: true } : {}), ...(t.unlinked ? { unlinked: true } : {}),
    ...(t.cardBar !== undefined ? { cardBar: t.cardBar } : {}), ...(at > 0 ? { at } : {}),
  };
}

/** card 바가 보이는가 — 사용자가 토글한 값, 없으면 multi 덱일 때 (사용자 결정 2026-10-02: single 은 숨김, multi 는 펼침) */
export function cardBarShown(t: Tab): boolean {
  if (t.kind === 'deck' && t.slview !== undefined) return false;
  return t.cardBar ?? (t.kind === 'deck' && t.multi === true);
}

/** card 의 표시 이름 — 사용자가 붙인 이름, 없으면 기본 이름 */
export function cardLabel(c: Tab): string {
  return c.label ?? c.name;
}

/** 그룹 탭의 제목 — 덱 탭은 refreshDeckTitle 이 맞춘 name, single card 는 덱 이름 ?? card 이름 */
export function tabTitle(t: Tab): string {
  if (t.kind === 'deck') return t.name;
  return t.deckName ?? cardLabel(t);
}

/** 그룹 탭 제목을 닫기 요청 꾸밈으로 그리는가 — 덱의 card 가 모두 닫기 요청을 받았을 때 (ticket card-close-request-style) */
export function tabCloseRequested(t: Tab): boolean {
  const cs = cardsOf(t);
  return cs.length > 0 && cs.every((c) => c.closeRequested === true);
}

/** 덱의 card 들 — 덱 탭은 카드 목록, single card(그룹에 바로 선 card)는 자기 하나, 고정 탭은 없음 */
export function cardsOf(t: Tab): Card[] {
  if (t.kind === 'deck') return t.cards.tabs;
  if (t.kind === 'settings' || t.kind === 'downloads') return [];
  return [t];
}

/** multi 덱인가 (single→multi 는 일방향) */
export function isMulti(t: Tab): boolean {
  return t.kind === 'deck' && t.multi === true;
}

/** 덱에 터미널 카드가 있는가 — 저장·복원이 터미널 항목으로 되돌리는 덱(참)과 그대로 싣는 덱(거짓 — 플러그인 카드만)을 가른다 */
export function deckHasTerminal(t: DeckTab): boolean {
  return t.cards.tabs.some((c) => c.kind === 'terminal');
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** 이미지 뷰어로 여는 확장자 → MIME — VS Code 내장 Media Preview 의 이미지 세트와 동일 */
const IMAGE_MIMES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
};

/** 이미지 확장자면 MIME, 아니면 null — 순수 함수, 세션 무관 (svg 는 VS Code 기본대로 텍스트) */
export function imageMime(path: string): string | null {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  // dot<=0 제외 — 확장자 없는 파일·dotfile(.png 같은 이름)은 이미지가 아니다
  if (dot <= 0) return null;
  return IMAGE_MIMES[name.slice(dot + 1).toLowerCase()] ?? null;
}

/** PDF 뷰어 대상 판별 (ticket viewer-pdf) — 순수 함수, 세션 무관 */
export function isPdf(path: string): boolean {
  return /\.pdf$/i.test(path);
}

/** base64 로 읽어 doc.image 에 담는 뷰어 대상 (이미지·PDF) — 이진 판별(binary unopenable)을 타지 않는다 */
export function readsBase64(path: string): boolean {
  return imageMime(path) !== null || isPdf(path);
}

/** HTML 프리뷰 대상 판별 — 순수 함수, 세션 무관 */
export function isHtml(path: string): boolean {
  return /\.html?$/i.test(path);
}

/** .slview 구성 파일 판별 (ticket superlite-only-viewer) — 열면 편집기 대신 그 파일이 정한 화면들을 펼친 덱 탭이 선다 */
export function isSlview(path: string): boolean {
  return /\.slview$/i.test(path);
}

/** 마크다운 프리뷰 대상 판별 (ticket markdown-preview) — 편집기로 열고 Ctrl+Shift+V 로만 프리뷰가 된다 (htmlOpen 같은 설정 없음) */
export function isMarkdown(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

/** 뷰어 자동 갱신 스위치 — 뷰어 종류별, 세션 무관 전역 (localStorage). HTML 은 재렌더가 싸서 on,
 *  PDF 는 재렌더 비용이 커서 off 가 기본 (viewer-cache-refresh). ponytail: 설정 체계(config-system)가
 *  생기면 그쪽으로 옮긴다 */
const AUTO_RELOAD_KEY = 'superlite.viewerAutoReload';
export const viewerAutoReload = reactive(loadAutoReload());
function loadAutoReload(): { html: boolean; pdf: boolean } {
  const d = { html: true, pdf: false };
  try {
    const p = JSON.parse(localStorage.getItem(AUTO_RELOAD_KEY) ?? '') as Partial<typeof d>;
    return { html: p.html ?? d.html, pdf: p.pdf ?? d.pdf };
  } catch {
    return d;
  }
}
export function toggleViewerAutoReload(kind: keyof typeof viewerAutoReload): void {
  viewerAutoReload[kind] = !viewerAutoReload[kind];
  localStorage.setItem(AUTO_RELOAD_KEY, JSON.stringify(viewerAutoReload));
}

export const EDITOR_ZOOM_MIN = 50;
export const EDITOR_ZOOM_MAX = 200;
export const EDITOR_ZOOM_STEP = 10;
// editorView 초기화가 loadWindowZoom 을 부르므로 이 셋은 그보다 위에 있어야 한다 (const TDZ — vite dev 는 모듈 순서 그대로라 부팅이 깨졌다)
const EDITOR_ZOOM_KEY = 'superlite.editorZoom';
function clampZoom(percent: number): number {
  const snapped = Math.round(percent / EDITOR_ZOOM_STEP) * EDITOR_ZOOM_STEP;
  return Math.min(EDITOR_ZOOM_MAX, Math.max(EDITOR_ZOOM_MIN, snapped));
}
/** 배율 저장 (편집기·터미널 공용, ticket zoom-per-window — 배율은 창마다 따로다). 창의 값은 sessionStorage 에
 *  둔다 — 창(웹뷰)마다 별도라 다른 창에 번지지 않고, 새로고침에는 남고, 창이 닫히면 사라진다. localStorage 는
 *  마지막으로 조절한 값의 사본 — 재시작 첫 창·두 번째 실행 창처럼 물려받을 부모가 없는 창의 시작값이다.
 *  분리로 생긴 새 창은 핸드오프(fontZoom)로 출처 창 값을 물려받은 뒤 독립한다 (2026-09-09 사용자 결정) */
export function loadWindowZoom(key: string): number {
  const n = Number(sessionStorage.getItem(key) ?? localStorage.getItem(key));
  return Number.isFinite(n) && n > 0 ? clampZoom(n) : 100;
}
export function saveWindowZoom(key: string, percent: number): void {
  sessionStorage.setItem(key, String(percent));
  localStorage.setItem(key, String(percent));
}
// 임시 (ticket monaco-keyboard-dead) — editorView.editContext 의 기억 키. 원인 확정 뒤 지운다
const EDIT_CONTEXT_KEY = 'superlite.editContext';
/** zoom 은 편집기 전용 줌(퍼센트) — 웹뷰 줌(Ctrl+Shift+=, 창 단위)과 별개로 Monaco 글꼴 크기만 바꾼다.
 *  세션 무관·창 단위라 loadWindowZoom 으로 기억한다. editContext 는 임시 A/B 스위치 (toggleEditorEditContext) */
export const editorView = reactive({ zoom: loadWindowZoom(EDITOR_ZOOM_KEY), editContext: localStorage.getItem(EDIT_CONTEXT_KEY) !== '0' });
/** 탭의 자동 줄바꿈 — 탭별 override(Alt+Z)가 있으면 그것, 없으면 언어별 설정 기본값 (ticket user-settings).
 *  종전 전역 토글은 폐지 — 새 탭은 항상 설정값으로 시작한다 (사용자 결정 2026-09-12) */
export function wordWrapOf(tab: FileTab | DiffTab): boolean {
  return tab.wrap ?? wordWrapDefault(languageOf(tab.path));
}
/** Alt+Z — 활성 편집기 탭만 뒤집는다 (탭별 임시 override). 편집기가 아닌 탭은 무동작 */
export function toggleWordWrap(): void {
  const t = ctx().editors.activeLeaf();
  if (t !== null && (t.kind === 'file' || t.kind === 'diff')) t.wrap = !wordWrapOf(t);
}

/** 폴더 탭 기본값 — 마지막으로 고른 스타일이 새 탭의 기본, 미리보기 창(Windows 탐색기의 '미리보기 창')
 *  펼침은 전역. 세션 무관이라 localStorage (explorer-folder-tab) */
const FOLDER_PREFS_KEY = 'superlite.folderPrefs';
export const folderPrefs = reactive(loadFolderPrefs());
function loadFolderPrefs(): { style: FolderStyle; previewPane: boolean } {
  const d = { style: 'columns' as FolderStyle, previewPane: false };
  try {
    const p = JSON.parse(localStorage.getItem(FOLDER_PREFS_KEY) ?? '') as Partial<typeof d>;
    if (p.style === 'columns' || p.style === 'details' || p.style === 'icons') d.style = p.style;
    if (typeof p.previewPane === 'boolean') d.previewPane = p.previewPane;
  } catch { /* 없음·손상 — 기본값 */ }
  return d;
}
function saveFolderPrefs(): void {
  localStorage.setItem(FOLDER_PREFS_KEY, JSON.stringify(folderPrefs));
}
export function toggleFolderPreviewPane(): void {
  folderPrefs.previewPane = !folderPrefs.previewPane;
  saveFolderPrefs();
}

/** 편집기 줌 설정 — 10 단위 스냅·50~200 클램프 후 저장. MonacoHost 가 지켜보다 fontSize 갱신 */
export function setEditorZoom(percent: number): void {
  editorView.zoom = clampZoom(percent);
  saveWindowZoom(EDITOR_ZOOM_KEY, editorView.zoom);
}
export function stepEditorZoom(dir: 1 | -1): void {
  setEditorZoom(editorView.zoom + dir * EDITOR_ZOOM_STEP);
}
/** 임시 (ticket monaco-keyboard-dead) — Monaco 입력 방식 A/B: 켬(기본)은 Chromium EditContext, 끔은 종전 textarea.
 *  Windows 실기의 키 입력 전부 무반응이 EditContext 탓인지 가른다. MonacoHost 가 지켜보다 열린 편집기에도 바로 적용 */
export function toggleEditorEditContext(): boolean {
  editorView.editContext = !editorView.editContext;
  localStorage.setItem(EDIT_CONTEXT_KEY, editorView.editContext ? '1' : '0');
  return editorView.editContext;
}

/** 프리뷰 수동 갱신 신호 — path 별 tick. 자동 갱신 off 인 프리뷰가 이걸 보고 iframe 을 다시 만든다 */
export const previewReloadTick = reactive(new Map<string, number>());
export function reloadPreview(path: string): void {
  previewReloadTick.set(path, (previewReloadTick.get(path) ?? 0) + 1);
}

/** base64 길이에서 원본 바이트 수 복원 — 패딩 보정 (와이어가 크기를 따로 나르지 않는다) */
export function base64Bytes(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return (b64.length / 4) * 3 - pad;
}

/**
 * 외부 변경을 열린 monaco 모델에 편집으로 반영하는 훅 — ui/editor/monaco.ts 가 등록한다.
 * (model 계층이 UI 를 모른 채 재로드를 완결하기 위한 seam)
 * 세션 공용 슬롯 — 훅은 경로를 받는 UI 능력이지 세션 상태가 아니다.
 */
let applyExternalEdit: ((state: EditorsState, path: string, content: string) => void) | null = null;
export function setApplyExternalEdit(fn: (state: EditorsState, path: string, content: string) => void): void {
  applyExternalEdit = fn;
}

/**
 * rename/delete 시 열린 monaco 모델을 버리는 훅 — ui/editor/monaco.ts 가 등록한다.
 * 새 경로의 모델은 doc 스냅샷에서 재생성된다 (VS Code 의 "새 경로 재해석" 과 동일 감각 —
 * 언어도 새 확장자로 재판정된다. 커서·undo 는 잃는다).
 */
let disposeModels: ((state: EditorsState, path: string) => void) | null = null;
export function setDisposeModels(fn: (state: EditorsState, path: string) => void): void {
  disposeModels = fn;
}

/** 줄 끝 (ticket editor-eol-crlf) — monaco 모델은 한 종류만 담는다 */
export type Eol = '\n' | '\r\n';

/** 세션 머신의 기본 줄 끝 — 데몬이 Windows 면 CRLF, 그 외 LF. 데몬 머신은 워크스페이스 루트의 드라이브 문자로 가린다
 *  (host.requestPath 와 같은 판정 — relay 왕복·원격 uname 없이 동기로). 루트를 아직 모르면 LF */
export function sessionEol(rootPath: string): Eol {
  return /^[a-zA-Z]:/.test(rootPath) ? '\r\n' : '\n';
}

/** 글의 줄 끝 — monaco 가 모델을 만들 때와 같은 규칙(CR 계열이 줄바꿈의 절반을 넘으면 CRLF), 줄바꿈이 없으면 null.
 *  mixed 는 두 종류 이상이 섞였는가 — monaco 는 열 때 eol 로 통일하므로 디스크 원문으로만 알 수 있다 */
export function eolOf(text: string): { eol: Eol | null; mixed: boolean } {
  const count = (s: string) => {
    let n = 0;
    for (let i = text.indexOf(s); i !== -1; i = text.indexOf(s, i + s.length)) n++;
    return n;
  };
  const crlf = count('\r\n');
  const cr = count('\r') - crlf;
  const lf = count('\n') - crlf;
  const total = cr + lf + crlf;
  return {
    eol: total === 0 ? null : cr + crlf > total / 2 ? '\r\n' : '\n',
    mixed: [cr, lf, crlf].filter((n) => n > 0).length > 1,
  };
}

/** 문서의 줄 끝을 바꾸는 훅 — ui/editor/monaco.ts 가 등록한다 (setApplyExternalEdit 와 같은 seam).
 *  바꾼 뒤의 모델 내용을 돌려준다, 모델이 없으면 undefined */
let changeEolHook: ((state: EditorsState, path: string, eol: Eol) => string | undefined) | null = null;
export function setChangeEol(fn: (state: EditorsState, path: string, eol: Eol) => string | undefined): void {
  changeEolHook = fn;
}

/** 활성 편집기 모델의 들여쓰기 — 값은 monaco 가 모델을 열 때 내용으로 감지한다 */
export type Indent = { tabSize: number; insertSpaces: boolean };
/** 문서의 들여쓰기 설정을 바꾸는 훅 — ui/editor/monaco.ts 가 등록한다 (setChangeEol 과 같은 seam) */
let changeIndentHook: ((state: EditorsState, path: string, indent: Indent) => void) | null = null;
export function setChangeIndent(fn: (state: EditorsState, path: string, indent: Indent) => void): void {
  changeIndentHook = fn;
}

/** 세션의 editors 상태 객체 — monaco 훅(applyExternalEdit·disposeModels)이 어느 세션의 모델인지 가리는 키.
 *  모델 캐시가 세션별이라(ticket session-tab-editor-persist) 배경 세션의 재로드도 자기 모델에 바로 반영된다 */
export type EditorsState = ReturnType<typeof createEditors>['editors'];

/** 세션별 에디터 모듈 — 탭·그룹·문서 상태와 열기/저장/충돌 처리가 팩토리 안에 산다. */
/** 플러그인 뷰로 열기 (ticket plugin-views) — model/pluginViews 가 등록한 훅 (플러그인은 세션 무관이라 모듈 전역). 파일 열기가
 *  편집기 탭을 만들기 전에 묻는다: files glob 이 맞는 뷰가 있으면 그 뷰의 탭을 열고 true. editors 가 플러그인을 모르기 위한
 *  seam (setRemoteOpener 와 같은 꼴) */
let viewOpener: ((path: string) => Promise<boolean>) | null = null;
export function setViewOpener(fn: (path: string) => Promise<boolean>): void {
  viewOpener = fn;
}

/** 열기가 편집기 포커스를 요청하지 말아야 하는가 — 창의 UI 가 등록한다 (SideBar: 플로팅 사이드바 안 단일 클릭으로 연 것은
 *  사이드바 뒤에서 열리고 포커스는 사이드바에 남는다, 사용자 요청 2026-10-07). 창 단위 판정이라 세션 무관 모듈 전역 */
let focusHold: () => boolean = () => false;
export function setFocusHold(fn: () => boolean): void {
  focusHold = fn;
}

export function createEditors(backend: ThinBackend) {
  let nextGroupId = 1;
  const applyExternalEditHook = (path: string, content: string) => applyExternalEdit?.(editors, path, content);
  const disposeModelsHook = (path: string) => disposeModels?.(editors, path);

  const editors = reactive({
    groups: [{ id: 0, tabs: [], activeTabId: null }] as EditorGroup[],
    layout: 0 as LayoutNode,
    activeGroupId: 0,
    /** 그룹 간 최근 포커스 순서 (앞이 최근) — activeGroupId 가 바뀔 때마다 앞으로 올린다. 열기 대상 선택(openTarget)의
     *  동순위 결정용. 스냅샷에는 싣지 않는다 — 복원 뒤엔 활성 그룹부터 다시 쌓인다 */
    groupMru: [0] as number[],
    /** path → 문서 내용. 그룹/탭과 분리 — 같은 파일을 여러 탭이 공유한다. */
    docs: new Map<string, Doc>(),
    /** 커서 위치 (statusbar 표시용, 1-based) */
    cursor: { line: 1, col: 1 },
    /** 활성 편집기 모델의 줄 끝 (statusbar 표시용) — MonacoHost 가 커서처럼 적는다 (ticket editor-eol-crlf) */
    eol: '\n' as Eol,
    /** 활성 편집기 모델의 들여쓰기 (statusbar 표시용) — eol 과 같은 자리에서 MonacoHost 가 적는다 */
    indent: { tabSize: 4, insertSpaces: true } as Indent,
    /** 이미지 뷰어 상태 (path 키) — ImageView 가 세우고 statusbar 가 활성 탭 경로로 읽는다.
     *  배율(zoom)은 'fit'(영역 맞춤, 초기값) 또는 원본 대비 배율 숫자(1 = 100%, 휠 줌).
     *  뷰 상태지만 문서(docs)처럼 경로 단위 공유 — 같은 이미지를 보는 그룹들이 함께
     *  움직인다. 해상도(w·h)는 이미지 로드 시점에 채워진다 */
    imageView: new Map<string, { w: number; h: number; zoom: 'fit' | number }>(),
    /** 폴더 탭 뷰 상태 (현재 폴더 path 키) — 현재 열의 커서 항목 경로와 그 인덱스(항목이 사라지면
     *  같은 자리로 물러난다). FolderView 가 세운다. 탭 전환·재열기에도 살아 있고, rename·삭제·창 이동
     *  정리는 pathMaps 로 함께 (커서는 핸드오프에 실리지 않는다 — 받는 쪽은 첫 항목부터) */
    folderView: new Map<string, { cursor: string; index: number }>(),
    /** hex 뷰어 문서 (path 키) — docs 와 분리: 텍스트 문서·이진 unopenable 과 무관하게 같은
     *  경로를 hex 로도 볼 수 있다. HexView 가 ensureHex(크기)·loadHexChunk(보이는 범위)로
     *  채우고, 외부 변경·rename·삭제 시 비우거나 이관한다 (비우면 다음 표시가 다시 읽는다).
     *  창 이동 스냅샷에는 싣지 않는다 — 받는 쪽이 같은 경로로 다시 읽는다 */
    hex: new Map<string, HexDoc>(),
    /** 열림 직후 특정 라인으로 스크롤할 요청 (검색 결과 클릭 등). MonacoHost 가 소비 후 null 로 되돌린다. */
    pendingReveal: null as { path: string; line: number } | null,
    /** 저장 충돌(디스크가 더 새것) 중인 파일 path — 토스트가 Overwrite/Revert 를 띄운다.
     *  ponytail: 슬롯 하나 — 동시 다발 충돌은 마지막 것만 표시 (저장은 어차피 파일별 재시도) */
    saveConflict: null as string | null,
    /** 외부 삭제로 디스크에서 사라진 열린 파일 path — 탭에 strikethrough, 저장하면 부활.
     *  (탭은 유지 — VS Code closeOnFileDelete=false. 앱 내 삭제는 closePathTabs 가 닫는다) */
    orphaned: new Set<string>(),
    /** 닫은 탭 복원 이력 (최근이 뒤) — Ctrl+Shift+T 가 pop 한다 */
    recentlyClosed: [] as { kind: Tab['kind']; path: string; deleted?: boolean; commit?: string; from?: string; against?: string }[],
    /** 탐색기 Select for Compare 로 고른 기준 파일 — Compare with Selected 가 왼쪽으로 쓴다 (ticket explorer-compare-selected).
     *  세션마다 하나, 트리(메인·추가 섹션)와 무관 */
    compareBase: null as string | null,
    /** diff 편집기에서 마지막으로 포커스를 받은 쪽이 original 인가 — 비교 탭의 저장(saveActive)이 커서 있는 쪽 파일을 고른다.
     *  포커스는 한 번에 한 편집기라 전역 하나로 족하다 (MonacoHost 가 세운다) */
    diffOriginalFocused: false,
    /** 닫기 확인 대기 — dirty 문서의 마지막 탭을 닫을 때 Save/Don't Save/Cancel 대화상자
     *  (VS Code 동일 — 조용히 닫으면 버퍼가 몰래 살아남아 "닫았는데 편집이 남는" 혼동을 낳는다) */
    /** 에디터 포커스 요청 — MonacoHost 가 소비. 트리 단일 클릭(preview)은 세우지 않아
     *  포커스가 트리에 남는다 (VS Code 동일 — Delete 가 파일 삭제로 이어져야 한다) */
    pendingFocus: false,
    /** 로드가 800ms 를 넘긴 탭 id — 그룹 본문 상단에 진행선이 뜬다 (VS Code editorOperation 의
     *  800ms 지연 progress). 파일 탭은 readFile, hex 탭은 stat·청크 읽기가 대상. 창 이동
     *  스냅샷에는 싣지 않는다 (진행 중 요청은 창을 따라가지 않는다) */
    slowTabs: new Set<string>(),
    /** 워크스페이스 상태 복원(hydrate)으로 문서를 읽는 중인 탭 id — 탭마다 진행선 (지연 없음, 탭 단위).
     *  slowTabs 와 달리 복원 전용 — 사용자가 연 탭의 800ms 규칙은 그대로 */
    loadingTabs: new Set<string>(),
    /** 파일별 monaco 뷰 상태(커서·스크롤 — ICodeEditorViewState JSON) — path 키. MonacoHost 가 커서·스크롤
     *  변화마다 적고 모델을 끼운 뒤 되돌린다. 워크스페이스 상태 저장에 실린다 (ticket workspace-state-restore).
     *  markRaw — 반응형이면 커서 이동마다 저장 effect 가 깨어난다 */
    viewStates: markRaw(new Map<string, unknown>()),
  });
  const viewStates = editors.viewStates;

  /** 탭 id 별 진행 중 로드 수 — 마지막 로드가 끝나야 slowTabs 에서 내린다 (hex 청크는 겹친다) */
  const loadCount = new Map<string, number>();

  /** 탭의 로드를 지켜본다 — 800ms 를 넘기면 slowTabs 에 올리고, 끝나면(성공·실패 모두) 내린다 */
  async function trackLoad<T>(tabId: string, p: Promise<T>): Promise<T> {
    loadCount.set(tabId, (loadCount.get(tabId) ?? 0) + 1);
    const timer = setTimeout(() => editors.slowTabs.add(tabId), 800);
    try {
      return await p;
    } finally {
      clearTimeout(timer);
      const n = (loadCount.get(tabId) ?? 1) - 1;
      if (n > 0) {
        loadCount.set(tabId, n);
      } else {
        loadCount.delete(tabId);
        editors.slowTabs.delete(tabId);
      }
    }
  }

  // WHY: 터미널 탭 × 는 PTY 정리로 이어져야 하는데 editors 는 terminal 모듈을 모른다 —
  //      createTerminals 가 disposeTerminal 을 등록한다 (세션별 슬롯)
  let terminalCloser: ((term: number) => void) | null = null;
  function setTerminalCloser(fn: (term: number) => void): void {
    terminalCloser = fn;
  }

  // 덱 card 이벤트 (CardEvent) — 같은 세션의 덱 모델(model/decks)이 듣고 보관소 소속·순서를 맞춘다. 호출부가 따로 고치지 않게 card 를
  // 넣고 옮기는 함수가 여기로 낸다
  const cardHooks = new Set<(ev: CardEvent) => void>();
  function onCardEvent(fn: (ev: CardEvent) => void): () => void {
    cardHooks.add(fn);
    return () => cardHooks.delete(fn);
  }
  // 문서 저장 알림 (ticket superlite-only-viewer) — 같은 세션의 model/slview 가 듣고 그 파일을 지켜보는 trigger 를 실행한다
  const savedHooks = new Set<(path: string) => void>();
  function onDocSaved(fn: (path: string) => void): () => void {
    savedHooks.add(fn);
    return () => savedHooks.delete(fn);
  }
  function emitCard(ev: CardEvent): void {
    for (const fn of cardHooks) {
      try {
        fn(ev);
      } catch (e) {
        console.warn(`card 이벤트 훅 실패: ${errText(e)}`);
      }
    }
  }

  // ---- 카드 (ticket terminal-tab-panes·deck-unify-all-tabs) — 덱 탭의 카드 목록(DeckTab.cards). 그룹의 탭 목록과 카드 목록은 같은
  //      모양(TabHolder)이라 탭을 훑는 코드는 holders() 로 둘을 함께 돈다 (터미널 대조·경로 정리·복원·닫기 확인의 참조 세기)

  /** 탭을 담는 자리 전부 — 그룹과 덱 탭의 카드 목록. hostTabId 가 있으면 그 덱 탭의 카드 목록 */
  function holders(): { groupId: number; holder: TabHolder; hostTabId?: string }[] {
    const out: { groupId: number; holder: TabHolder; hostTabId?: string }[] = [];
    for (const g of editors.groups) {
      out.push({ groupId: g.id, holder: g });
      for (const t of g.tabs) if (t.kind === 'deck') out.push({ groupId: g.id, holder: t.cards, hostTabId: t.id });
    }
    return out;
  }

  /** 그룹 탭 찾기 — groupId 가 있으면 그 그룹에서, 없으면 전 그룹 (같은 id 의 탭이 여러 그룹에 있을 수 있어 첫 것). 그룹 탭에 없는 id 면
   *  그것을 card 로 든 덱 탭 — single card 가 덱 탭으로 감싸진 뒤에도(addCard) 옛 탭 id 로 덱을 찾는다 (복원·핸드오프의 host 좌표) */
  function hostOf(tabId: string, groupId?: number): { group: EditorGroup; tab: Tab } | null {
    for (const g of editors.groups) {
      if (groupId !== undefined && g.id !== groupId) continue;
      const tab = g.tabs.find((t) => t.id === tabId);
      if (tab) return { group: g, tab };
    }
    for (const g of editors.groups) {
      if (groupId !== undefined && g.id !== groupId) continue;
      const tab = g.tabs.find((t) => t.kind === 'deck' && t.cards.tabs.some((c) => c.id === tabId));
      if (tab) return { group: g, tab };
    }
    return null;
  }

  /** 그룹 탭이든 덱의 card 든 id 로 찾는다 — 탭 종류별 조작(폴더 이동·URL 주소·HTML 전환)이 card 에도 듣게. groupId 가 있으면 그 그룹만 */
  function locate(tabId: string, groupId?: number): { group: EditorGroup; holder: TabHolder; tab: Tab; deck?: DeckTab } | null {
    for (const g of editors.groups) {
      if (groupId !== undefined && g.id !== groupId) continue;
      const tab = g.tabs.find((t) => t.id === tabId);
      if (tab) return { group: g, holder: g, tab };
      for (const d of g.tabs) {
        if (d.kind !== 'deck') continue;
        const c = d.cards.tabs.find((t) => t.id === tabId);
        if (c) return { group: g, holder: d.cards, tab: c, deck: d };
      }
    }
    return null;
  }

  /** 이 그룹의 덱 안에 같은 id 의 card 가 있으면 그것을 보인다 (열기 경로의 중복 열기 규칙 — 덱의 card 도 그 그룹의 것) */
  function showInDeck(group: EditorGroup, id: string, focus = true): boolean {
    const deck = group.tabs.find((t): t is DeckTab => t.kind === 'deck' && t.cards.tabs.some((c) => c.id === id));
    if (!deck) return false;
    deck.cards.activeTabId = id;
    activate(group, deck.id);
    editors.activeGroupId = group.id;
    if (focus) requestFocus();
    return true;
  }

  /** single card 를 그 자리에서 덱 탭으로 감싼다 (single→multi, ticket deck-unify-all-tabs) — 덱 몫(덱 이름·연동·card 바)은 덱 탭으로
   *  옮기고 card 에는 label 만 남긴다. 활성·MRU 의 자리도 따라간다 */
  function wrapInDeck(group: EditorGroup, tab: Card): DeckTab {
    const { deckName, unlinked, cardBar, ...card } = tab;
    const deck: DeckTab = {
      kind: 'deck', id: `deck:${nextDeckId++}`, path: '', name: '', dirty: false, preview: false,
      deckName: deckName ?? null, cards: { tabs: [card as Card], activeTabId: card.id }, multi: true,
      ...(unlinked ? { unlinked } : {}), ...(cardBar !== undefined ? { cardBar } : {}),
    };
    card.preview = false;
    group.tabs.splice(group.tabs.indexOf(tab), 1, deck);
    if (group.activeTabId === tab.id) group.activeTabId = deck.id;
    renameMru(group, tab.id, deck.id);
    refreshDeckTitle(deck);
    return deck;
  }

  /** 덱에 카드 추가 + 활성화 (index 생략 시 끝) — 같은 id 카드가 있으면 활성화만. host 가 single card 면 덱 탭으로 감싸 multi 가 된다
   *  (명시적 추가, 사용자 결정 2026-10-02). 문서가 필요한 카드(file·preview·삭제 아닌 diff)는 버퍼가 없으면 읽기 시작한다 (탭이 먼저
   *  뜨는 openFile 과 같은 순서). 터미널 카드는 openTerminalTab(at.host) 이 여기로 온다. quiet 는 보관소 맞추기(다른 자리·창이 더한
   *  보존 card) — 보는 카드·그룹을 바꾸지 않는다 */
  function addCard(hostTabId: string, card: Card, opts: { groupId?: number; index?: number; quiet?: boolean } = {}): boolean {
    const found = hostOf(hostTabId, opts.groupId);
    if (!found || found.tab.kind === 'settings' || found.tab.kind === 'downloads') return false;
    const { group } = found;
    const tab = found.tab.kind === 'deck' ? found.tab : wrapInDeck(group, found.tab);
    const cards = tab.cards;
    const at = cards.tabs.some((t) => t.id === card.id) ? -1 : Math.min(opts.index ?? cards.tabs.length, cards.tabs.length);
    if (at >= 0) {
      cards.tabs.splice(at, 0, card);
      if ((card.kind === 'file' || card.kind === 'preview' || (card.kind === 'diff' && !card.deleted)) && !editors.docs.has(card.path)) {
        void ensureDoc(card.path).catch((e) => notify('error', `Open ${baseName(card.path)}: ${errText(e)}`));
      }
      if (card.kind === 'diff' && card.against !== undefined && !editors.docs.has(card.against)) {
        const p = card.against;
        void ensureDoc(p).catch((e) => notify('error', `Open ${baseName(p)}: ${errText(e)}`));
      }
    }
    if (!opts.quiet) {
      cards.activeTabId = card.id;
      group.activeTabId = tab.id;
      editors.activeGroupId = group.id;
    } else if (cards.activeTabId === null) {
      cards.activeTabId = card.id;
    }
    refreshDeckTitle(tab);
    // 감싼 덱(wrapInDeck)은 날 객체라 반응형으로 넘긴다 — 듣는 쪽이 key·card 를 적어도 화면·watch 가 따라오게
    const deck = reactive(tab) as DeckTab;
    if (at >= 0) emitCard({ kind: 'card.added', card: deck.cards.tabs[at]!, groupId: group.id, deck, index: at });
    return true;
  }

  /** 덱 탭 제목 — deckName 이 있으면 그것, 없으면 첫 card 이름, card 가 여럿이면 "(+N)" (사용자 결정 2026-10-02). card 가 둘 이상이면
   *  multi 로 굳힌다 (일방향) */
  function refreshDeckTitle(t: DeckTab): void {
    if (t.slview !== undefined) {
      t.name = baseName(t.slview);
      return;
    }
    const n = t.cards.tabs.length;
    if (n >= 2) t.multi = true;
    const first = t.cards.tabs[0];
    t.name = t.deckName ?? `${first ? cardLabel(first) : 'deck'}${n > 1 ? ` (+${n - 1})` : ''}`;
  }
  /** 모든 덱 제목을 다시 잰다 — card 이름이 덱 밖의 사정으로 바뀌었을 때 (rename 이관·읽기 실패로 걷힌 card) */
  function refreshAllDeckTitles(): void {
    for (const g of editors.groups) for (const t of g.tabs) if (t.kind === 'deck') refreshDeckTitle(t);
  }
  /** 덱 이름 반영 — 보관소가 없는 백엔드에서 model/terminal 이 tmux 목록의 deckName 을 덱 탭에 맞춘다 */
  function setDeckName(tabId: string, deckName: string | null): void {
    const t = hostOf(tabId)?.tab;
    if (t?.kind !== 'deck' || t.deckName === deckName) return;
    t.deckName = deckName;
    refreshDeckTitle(t);
  }

  /** 덱 이름 바꾸기 (탭 더블클릭·Sessions 뷰 deck 행) — 표시 이름만, 빈 값·null 은 기본으로 되돌린다. single 이고 연동 중이면 card
   *  이름도 같이 (사용자 결정 2026-10-02). multi 에서 고치면 card 는 그대로 — 연동은 single 에서만 뜻이 있다. 보관소 몫은 model/decks */
  function renameDeck(groupId: number, tabId: string, name: string | null): void {
    const t = hostOf(tabId, groupId)?.tab;
    if (!t || t.kind === 'settings' || t.kind === 'downloads') return;
    const v = name?.trim() || null;
    if (t.kind !== 'deck') {
      t.deckName = v;
      if (!t.unlinked) t.label = v;
      return;
    }
    t.deckName = v;
    if (!t.multi && !t.unlinked && t.cards.tabs[0]) t.cards.tabs[0].label = v;
    refreshDeckTitle(t);
  }

  /** card 이름 바꾸기 (card 바 더블클릭·Rename, Sessions 뷰 card 행) — 표시 이름만. single 에서 고치면 덱 이름과의 연동이 깨진다
   *  (덱 이름은 그대로 null 이라 card 이름이 보인다) */
  function renameCard(groupId: number, hostTabId: string, cardId: string, name: string | null): void {
    const host = hostOf(hostTabId, groupId)?.tab;
    if (!host || host.kind === 'settings' || host.kind === 'downloads') return;
    const v = name?.trim() || null;
    if (host.kind !== 'deck') {
      if (host.id !== cardId) return;
      host.label = v;
      host.unlinked = true;
      return;
    }
    const c = host.cards.tabs.find((x) => x.id === cardId);
    if (!c) return;
    c.label = v;
    if (!host.multi) host.unlinked = true;
    refreshDeckTitle(host);
  }

  /** 복원·핸드오프가 넘어온 카드 묶음을 덱에 붙인다 — 이미 카드가 있으면 뒤에 잇는다(single card 면 덱 탭으로 감싼다). 문서 없는
   *  카드는 읽기 시작 */
  function attachCards(hostTabId: string, cards: CardSet, groupId?: number): boolean {
    const found = hostOf(hostTabId, groupId);
    if (!found || cards.tabs.length === 0 || found.tab.kind === 'settings' || found.tab.kind === 'downloads') return false;
    const tab = found.tab.kind === 'deck' ? found.tab : wrapInDeck(found.group, found.tab);
    const mine = tab.cards;
    const added: number[] = [];
    for (const c of cards.tabs) {
      if (mine.tabs.some((t) => t.id === c.id)) continue;
      if (c.kind === 'file' || c.kind === 'diff') c.dirty = docPathsOf(c).some(isDirty);
      for (const p of c.kind === 'diff' && !c.deleted ? docPathsOf(c) : c.kind === 'file' || c.kind === 'preview' ? [c.path] : []) {
        if (!editors.docs.has(p)) void ensureDoc(p).catch((e) => notify('error', `Open ${baseName(p)}: ${errText(e)}`));
      }
      added.push(mine.tabs.push(c) - 1);
    }
    if (cards.activeTabId !== null && mine.tabs.some((t) => t.id === cards.activeTabId)) mine.activeTabId = cards.activeTabId;
    refreshDeckTitle(tab);
    const deck = reactive(tab) as DeckTab;
    for (const i of added) emitCard({ kind: 'card.added', card: deck.cards.tabs[i]!, groupId: found.group.id, deck, index: i });
    return true;
  }

  /** card 묶음으로 새 덱 탭을 세운다 (워크스페이스 복원 — 그 덱의 첫 터미널이 돌아오지 않았을 때 남은 card 를 살린다). 새 탭 id */
  function openCardsDeck(cards: CardSet, meta: DeckMeta | undefined, at?: { groupId?: number; index?: number }): string | null {
    if (cards.tabs.length === 0) return null;
    const deck: DeckTab = { kind: 'deck', id: `deck:${nextDeckId++}`, path: '', name: '', dirty: false, preview: false, deckName: null, cards: { tabs: [], activeTabId: null } };
    const group = (at?.groupId !== undefined ? editors.groups.find((g) => g.id === at.groupId) : undefined) ?? activeGroup();
    group.tabs.splice(Math.min(at?.index ?? group.tabs.length, group.tabs.length), 0, deck);
    // 덱 몫을 먼저 — card.added 를 들은 덱 모델이 보관소 deck 을 만들 때 이름이 실리게
    if (meta) applyDeckMeta(deck.id, { ...meta, at: undefined });
    attachCards(deck.id, { tabs: cards.tabs, activeTabId: cards.activeTabId ?? cards.tabs[0].id }, group.id);
    return deck.id;
  }

  /** 다시 세운 덱 탭에 덱 몫을 되돌린다 (복원·창 이동) — card 는 meta.at 자리로 옮길 card id */
  function applyDeckMeta(tabId: string, meta: DeckMeta, cardId?: string): void {
    const t = hostOf(tabId)?.tab;
    if (t?.kind !== 'deck') return;
    t.deckName = meta.deckName;
    if (meta.multi) t.multi = true;
    if (meta.unlinked) t.unlinked = true;
    if (meta.cardBar !== undefined) t.cardBar = meta.cardBar;
    const i = cardId !== undefined ? t.cards.tabs.findIndex((c) => c.id === cardId) : -1;
    if (i >= 0 && meta.at !== undefined && meta.at !== i) {
      const [c] = t.cards.tabs.splice(i, 1);
      t.cards.tabs.splice(Math.min(meta.at, t.cards.tabs.length), 0, c);
    }
    refreshDeckTitle(t);
  }

  /** card 바 숨기기/보이기 (Alt+C·탭 우클릭) — 지금 보이는 상태를 뒤집어 그 탭에 기억한다. 고정 탭은 무동작 */
  function toggleCardBar(groupId: number, tabId: string): void {
    const t = hostOf(tabId, groupId)?.tab;
    if (t && t.kind !== 'settings' && t.kind !== 'downloads') t.cardBar = !cardBarShown(t);
  }

  /** 카드 목록 클릭 — 덱의 활성 카드 + 그 탭·그룹 활성화 + 포커스 요청. single card(덱 탭이 아닌 그룹 탭)는 그 탭 활성화 */
  function setActiveCard(groupId: number, hostTabId: string, cardId: string | null): void {
    const found = hostOf(hostTabId, groupId);
    if (!found) return;
    if (found.tab.kind !== 'deck') return setActiveTab(groupId, found.tab.id);
    if (cardId === null || !found.tab.cards.tabs.some((t) => t.id === cardId)) return;
    found.tab.cards.activeTabId = cardId;
    activate(found.group, found.tab.id);
    editors.activeGroupId = groupId;
    requestFocus();
  }

  /** 카드 자리 옮기기 (ticket card-hierarchy·deck-card-membership-events) — target 은 기준 카드와 앞뒤(after), null 이면 맨 앞. 여러 장은
   *  뭉쳐서 간다. to 가 있으면 다른 덱으로 옮긴다 (card 바 사이 끌기): target 은 to 의 카드를 가리키고, to 가 single card 면 덱 탭으로
   *  감싸며(multi), 옮긴 card 가 to 에서 보이고, 원래 덱은 card 가 남지 않으면 사라진다. to 가 hostTabId 대신 index 면 그 그룹의 그 자리에
   *  새 덱 탭을 세워 옮긴다 (card 를 탭 바에 놓기 — target 은 null). single card(덱 탭이 아닌 그룹 탭)는 다른 덱으로만 간다 — 덱 탭으로
   *  감싼 뒤 옮기고 빈 덱은 닫히니 그 탭이 사라진다. to 에 같은 id 의 card 가 있으면 무동작 — 같은
   *  보존 card 가 이미 서 있는 자리(같은 보관소 열쇠의 다른 자리, 터미널은 인스턴스마다 id 가 다르다)로 옮기는 것은 보관소 id 를 아는
   *  호출측이 막는다 (CardList — 보관소 기준으로는 이동이 아니다). 활성
   *  카드는 id 로 가리키므로 순서가 바뀌어도 그대로다. 그룹은 tmux 세션 환경이라 여기 관여하지 않는다 — 목록 UI 가 놓인 자리의 그룹으로
   *  groupTerminal 을 따로 부른다. 끝에서 card.moved 를 낸다 — 보관소 소속·순서는 model/decks 가 듣고 맞춘다 */
  function moveCards(
    groupId: number, hostTabId: string, cardIds: string[], target: { id: string; after: boolean } | null,
    to?: { groupId: number; hostTabId: string } | { groupId: number; index: number },
  ): void {
    const src = hostOf(hostTabId, groupId);
    if (!src || src.tab.kind === 'settings' || src.tab.kind === 'downloads' || cardIds.length === 0 || (target !== null && cardIds.includes(target.id))) return;
    const lone = src.tab.kind !== 'deck';
    if ((lone && (to === undefined || !('hostTabId' in to))) || !cardsOf(src.tab).some((t) => cardIds.includes(t.id))) return;
    let dst = to === undefined ? src : 'hostTabId' in to ? hostOf(to.hostTabId, to.groupId) : null;
    if (lone && dst?.tab === src.tab) return;
    if (to !== undefined && 'index' in to) {
      const group = editors.groups.find((g) => g.id === to.groupId);
      if (!group) return;
      const fresh: DeckTab = { kind: 'deck', id: `deck:${nextDeckId++}`, path: '', name: '', dirty: false, preview: false, deckName: null, cards: { tabs: [], activeTabId: null } };
      group.tabs.splice(Math.min(to.index, group.tabs.length), 0, fresh);
      dst = { group, tab: reactive(fresh) as DeckTab };
    }
    if (!dst || dst.tab.kind === 'settings' || dst.tab.kind === 'downloads') return;
    if (dst.tab !== src.tab && cardsOf(dst.tab).some((c) => cardIds.includes(c.id))) return;
    // 감싸면 card 는 덱 몫을 뺀 새 객체라 옮길 card 는 감싼 뒤에 고른다
    const from = lone ? (reactive(wrapInDeck(src.group, src.tab as Card)) as DeckTab) : (src.tab as DeckTab);
    const moving = from.cards.tabs.filter((t) => cardIds.includes(t.id));
    if (dst.tab === from) from.cards.tabs = from.cards.tabs.filter((t) => !cardIds.includes(t.id));
    else for (const c of moving) takeFrom(from.cards, c.id);
    const deck = dst.tab.kind === 'deck' ? dst.tab : (reactive(wrapInDeck(dst.group, dst.tab)) as DeckTab);
    const at = target === null ? -1 : deck.cards.tabs.findIndex((t) => t.id === target.id);
    const index = target === null ? 0 : at < 0 ? deck.cards.tabs.length : at + (target.after ? 1 : 0);
    deck.cards.tabs.splice(index, 0, ...moving);
    refreshDeckTitle(deck);
    if (deck !== from) {
      deck.cards.activeTabId = moving[0]!.id;
      activate(dst.group, deck.id);
      editors.activeGroupId = dst.group.id;
      if (from.cards.tabs.length === 0) closeTab(src.group.id, from.id, true);
      else refreshDeckTitle(from);
    }
    emitCard({ kind: 'card.moved', cards: moving, from: { groupId: src.group.id, deck: from }, to: { groupId: dst.group.id, deck }, index });
  }

  /** 카드 닫기 (목록의 ×) — closeTab 과 같은 확인 규칙. 덱의 마지막 카드가 닫히면 덱 탭이 사라진다. single card 는 탭 닫기 */
  function closeCard(groupId: number, hostTabId: string, cardId: string, force = false): void {
    const found = hostOf(hostTabId, groupId);
    if (!found) return;
    if (found.tab.kind !== 'deck') {
      if (found.tab.id === cardId) closeTab(groupId, cardId, force);
      return;
    }
    closeIn(found.tab.cards, { groupId, tabId: cardId, hostTabId: found.tab.id }, force);
    // 덱은 카드가 없으면 사라진다 (사용자 결정 2026-09-23) — 카드가 남았으면 제목만 다시. multi 는 하나로 줄어도 multi
    if (found.tab.cards.tabs.length === 0 && found.tab.slview === undefined) closeTab(groupId, found.tab.id, true);
    else refreshDeckTitle(found.tab);
  }

  /** card 교체 (ticket plugin-card-replace) — 덱의 oldId 자리에 card 를 넣는다. 보이던 card 면 card 가 보인다. card 수가 그대로라 single
   *  덱은 single 로 남는다. 옛 card 는 정리 없이 빠진다 (터미널 detach·서비스·보관소는 model/decks.replaceCard). 이벤트는 내지 않는다.
   *  덱 안에 넣은 card(반응형)를 돌려준다 — 덱이 아니거나 oldId 가 없으면 null */
  function swapCard(groupId: number, hostTabId: string, oldId: string, card: Card): Card | null {
    const found = hostOf(hostTabId, groupId);
    if (found?.tab.kind !== 'deck') return null;
    const cards = found.tab.cards;
    const i = cards.tabs.findIndex((c) => c.id === oldId);
    if (i < 0) return null;
    cards.tabs.splice(i, 1, card);
    if (cards.activeTabId === oldId) cards.activeTabId = card.id;
    refreshDeckTitle(found.tab);
    return cards.tabs[i]!;
  }

  /** 활성 탭이 덱이면 그 활성 카드, 아니면 활성 탭 — 실제로 본문에 보이는 것 (statusbar·저장·terminal 의 포커스 이력이 본다) */
  function activeLeaf(): Tab | null {
    const t = activeTab();
    if (t?.kind !== 'deck') return t;
    return t.cards.tabs.find((c) => c.id === t.cards.activeTabId) ?? t;
  }

  /** 터미널 열기 — model/terminal 의 register 가 부른다. at.host 면 그 탭의 카드로(못 찾으면 새 덱), 아니면 at 그룹·index
   *  (기본 활성 그룹 끝)에 새 덱 탭을 만들어 그 첫 카드로. 터미널은 언제나 카드다 (덱 탭, 사용자 결정 2026-09-23) */
  let nextDeckId = 1;
  function openTerminalTab(term: number, name: string, at?: { groupId?: number; index?: number; host?: string; quiet?: boolean }): void {
    const tab: TerminalTab = { kind: 'terminal', id: `terminal:${term}`, path: '', name, dirty: false, preview: false, term };
    if (at?.host !== undefined && addCard(at.host, tab, { groupId: at.groupId, index: at.index, quiet: at.quiet })) return;
    openInNewDeck(tab, at);
  }

  /** 카드 하나로 새 덱 탭을 만든다 — at 그룹·index (기본 활성 그룹의 열기 자리). 터미널(openTerminalTab)과 플러그인 카드가 쓴다 */
  function openInNewDeck(card: Card, at?: { groupId?: number; index?: number }): void {
    const deck: DeckTab = { kind: 'deck', id: `deck:${nextDeckId++}`, path: '', name: '', dirty: false, preview: false, deckName: null, cards: { tabs: [card], activeTabId: card.id } };
    refreshDeckTitle(deck);
    const group = (at?.groupId !== undefined ? editors.groups.find((g) => g.id === at.groupId) : undefined) ?? activeGroup();
    group.tabs.splice(Math.min(at?.index ?? openIndex(group), group.tabs.length), 0, deck);
    activate(group, deck.id);
    editors.activeGroupId = group.id;
    const d = reactive(deck) as DeckTab;
    emitCard({ kind: 'card.added', card: d.cards.tabs[0]!, groupId: group.id, deck: d, index: 0 });
  }

  /** 보관소 덱 열쇠의 빈 덱 탭을 연다 (ticket deck-card-model — Sessions 뷰의 숨긴 deck 꺼내기·다른 자리에 열기). 카드는 호출측(덱 모델의
   *  맞추기)이 곧바로 채운다 — 채우지 못하면 호출측이 닫는다. at 이 없으면 열기 자리. 새 탭 id 를 돌려준다 */
  function openDeckTab(key: string, deckName: string | null, at?: { groupId?: number; index?: number }): string {
    const deck: DeckTab = { kind: 'deck', id: `deck:${nextDeckId++}`, path: '', name: deckName ?? 'deck', dirty: false, preview: false, deckName, cards: { tabs: [], activeTabId: null }, key };
    const group = (at?.groupId !== undefined ? editors.groups.find((g) => g.id === at.groupId) : undefined) ?? openTarget();
    group.tabs.splice(Math.min(at?.index ?? openIndex(group), group.tabs.length), 0, deck);
    activate(group, deck.id);
    editors.activeGroupId = group.id;
    return deck.id;
  }

  /** 문서 없는 탭을 열기 자리에 끼우고 활성화 (ticket plugin-views — 플러그인 뷰 탭). 같은 id 가 이 그룹에 있으면 활성화만 */
  function insertTab(tab: Tab): void {
    const group = openTarget();
    if (!group.tabs.some((t) => t.id === tab.id)) group.tabs.splice(openIndex(group), 0, tab);
    activate(group, tab.id);
    editors.activeGroupId = group.id;
    requestFocus();
  }

  /** 덱에 카드 붙이기 (ticket plugin-views — views.open as:'card') — deck 은 덱 탭 id('deck:N') 또는 덱 이름(deckName). 못 찾거나
   *  없으면 새 덱 탭. 같은 id 의 카드가 어느 덱에든 이미 있으면 그 카드를 활성화만 */
  function openCardInDeck(card: Card, deck?: string): void {
    for (const { groupId, holder, hostTabId } of holders()) {
      if (hostTabId === undefined || !holder.tabs.some((c) => c.id === card.id)) continue;
      setActiveCard(groupId, hostTabId, card.id);
      return;
    }
    if (deck !== undefined) {
      for (const g of editors.groups) {
        const t = g.tabs.find((t) => t.kind === 'deck' && (t.id === deck || t.key === deck || t.deckName === deck));
        if (t && addCard(t.id, card, { groupId: g.id })) return;
      }
    }
    openInNewDeck(card);
  }

  /** 연결된 card 로 열기 (ticket card-link-drawer, 사용자 결정 2026-11-25·27) — 새 card 의 linkedFrom 에 출처를 적는다 (출처만 기억 — 그룹·
   *  순서 규칙은 그대로). 자리는 mode 로:
   *  - deck: 부모와 같은 덱의 부모 바로 뒤 (같은 부모에서 먼저 연 card 들이 이어져 있으면 그 뒤).
   *  - window: 같은 부모에서 연 같은 대상(파일 경로·URL)이 어디든 있으면 그것을 보인다. 없으면 같은 부모의 연결 창 — 부모 탭이 아닌 그룹
   *    탭 중 그 부모에 연결된 card 를 든 것 — 가운데 마지막으로 본 창의 덱 끝에 더한다 (single 이면 덱으로 감싼다). 그것도 없으면 열기
   *    우선순위(openTarget)의 그룹에 새 탭.
   *  - new: 늘 열기 우선순위의 그룹에 새 탭. 그 뒤 window 열기는 마지막으로 본 연결 창으로 간다.
   *  넣을 그룹에 같은 파일 card 가 이미 있으면(파일 card id 는 경로로 정해져 한 그룹에 둘을 둘 수 없다) 그것을 보이기만 하고 출처는 바꾸지
   *  않는다. 부모가 이 창에 없으면 보통 열기. 파일은 openFile 과 같은 종류(HTML 은 설정대로 프리뷰)이고, 플러그인 뷰가 맡는 파일과
   *  .slview 는 openFile 그대로 연다 (연결 없이 — 그 탭은 플러그인·slview 가 만든다).
   *  다른 창 (ticket card-link-cross-window, 사용자 결정 2026-11-28 A안): window 의 "같은 대상" 과 "연결 창" 은 같은 묶음의 다른 창까지
   *  찾는다 — 연결 창은 이 창 것과 다른 창 것 가운데 마지막으로 본 것. 다른 창이면 그 창에 연결 열기를 넘긴다. 연결 창이 어디에도 없을
   *  때(와 new)는 창 간 열기 우선순위(openElsewhere)를 따른다. deck 은 부모 자리라 넘기지 않는다.
   *  parentTabId 가 null 이면 다른 창이 넘긴 열기다 — 부모가 없고, 이 창 안에서만 고른다 (다시 넘기면 핑퐁) */
  async function openLinked(
    parentTabId: string | null,
    from: { id: string; name: string },
    what: LinkWhat,
    mode: LinkMode = 'window',
  ): Promise<void> {
    if (!('url' in what) && (isSlview(what.file) || (what.line === undefined && viewOpener !== null && (await viewOpener(what.file))))) {
      if (isSlview(what.file)) await openFile(what.file);
      return;
    }
    const passed = parentTabId === null;
    const loc = passed ? null : locate(parentTabId);
    if (!passed && loc === null) {
      if ('url' in what) openUrl(what.url, { proxy: what.proxy });
      else if (what.line !== undefined) void openFileAt(what.file, what.line);
      else void openFile(what.file);
      return;
    }
    const reveal = (): void => {
      if (!('url' in what) && what.line !== undefined) editors.pendingReveal = { path: what.file, line: what.line };
    };
    const pass = (window: string): void => others!.open(window, { kind: 'linked', from, what, mode: 'window' });
    if (mode === 'window') {
      const same = linkedCardOf(from.id, what);
      if (same) {
        setActiveCard(same.group.id, same.hostTabId, same.card.id);
        reveal();
        return;
      }
      const there = passed ? undefined : otherCards().find((o) => o.linkedFrom === from.id && sameTarget(o, what));
      if (there) return pass(there.window);
    }
    // 파일은 id 가 경로로 정해진다 — 넣을 그룹에 이미 있으면 보이기만
    const fileKind = 'url' in what ? null : what.line === undefined && isHtml(what.file) && settings.htmlOpen === 'preview' ? 'preview' : 'file';
    const fileId = 'url' in what ? null : tabIdOf(fileKind!, what.file);
    const showIfOpen = (group: EditorGroup): boolean => {
      if (fileId === null) return false;
      if (group.tabs.some((t) => t.id === fileId)) setActiveTab(group.id, fileId);
      else if (!showInDeck(group, fileId)) return false;
      reveal();
      return true;
    };
    const parentTop = loc === null ? null : loc.deck ?? loc.tab;
    const host = mode === 'deck' ? { group: loc!.group, tab: parentTop! } : mode === 'window' ? linkedWindowOf(from.id, parentTop?.id ?? null) : null;
    if (mode === 'window' && !passed) {
      // 다른 창의 연결 창 — 그 창의 그룹 탭마다 본 시각이 실려 온다 (card 마다 같은 탭이면 같은 값). 이 창 것보다 나중에 봤으면 그리로
      const seenHere = host !== null && 'seen' in host ? host.seen : -1;
      const best = otherCards().filter((o) => o.linkedFrom === from.id).reduce<OtherCard | null>((b, o) => (b === null || o.seen > b.seen ? o : b), null);
      if (best !== null && best.seen > seenHere) return pass(best.window);
    }
    if (host === null && mode !== 'deck' && !passed && openElsewhere({ kind: 'linked', from, what, mode })) return;
    const group = host?.group ?? openTarget();
    if (showIfOpen(group)) return;

    let card: Card;
    if ('url' in what) {
      const id = `url:${Math.random().toString(36).slice(2, 10)}`;
      markUrlTabOpen(id);
      card = { kind: 'url', id, path: '', name: urlTabName(what.url), dirty: false, preview: false, url: what.url, ...(what.proxy ? { proxy: true } : {}) };
    } else {
      const doc = editors.docs.get(what.file);
      card = { kind: fileKind!, id: fileId!, path: what.file, name: tabNameOf(fileKind!, what.file), dirty: fileKind === 'file' && doc !== undefined && doc.content !== doc.savedContent, preview: false } as FileTab | PreviewTab;
    }
    card.linkedFrom = from.id;
    card.linkedName = from.name;
    if (host) {
      // deck: 부모 뒤로 — 같은 부모에서 먼저 연 card 들이 이어져 있으면 그 뒤. window: 연결 창의 끝
      let at: number | undefined;
      if (mode === 'deck') {
        const cards = loc!.deck?.cards.tabs ?? [];
        at = loc!.deck ? cards.indexOf(loc!.tab as Card) + 1 : 1;
        while (at < cards.length && cards[at].linkedFrom === from.id) at++;
      }
      if (!addCard(host.tab.id, card, { groupId: group.id, index: at })) return;
    } else {
      group.tabs.splice(openIndex(group), 0, card);
      activate(group, card.id);
      editors.activeGroupId = group.id;
      if (card.kind !== 'url' && !editors.docs.has(card.path)) {
        const path = card.path;
        void trackLoad(card.id, ensureDoc(path)).catch((e) => notify('error', `Open ${baseName(path)}: ${errText(e)}`));
      }
    }
    requestFocus();
    reveal();
  }

  /** 부모 fromId 에서 연 같은 대상의 card (window 열기의 "이미 있으면 그리로") */
  function linkedCardOf(fromId: string, what: { file: string } | { url: string }): { group: EditorGroup; hostTabId: string; card: Card } | null {
    for (const g of editors.groups) {
      for (const t of g.tabs) {
        if (t.kind === 'settings' || t.kind === 'downloads') continue;
        for (const c of t.kind === 'deck' ? t.cards.tabs : [t]) {
          if (c.linkedFrom !== fromId) continue;
          const hit = 'url' in what ? c.kind === 'url' && c.url === what.url : (c.kind === 'file' || c.kind === 'preview') && c.path === what.file;
          if (hit) return { group: g, hostTabId: t.id, card: c };
        }
      }
    }
    return null;
  }

  /** 다른 창 card 가 대상과 같은가 (linkedCardOf 의 같은 대상 규칙) */
  function sameTarget(o: OtherCard, what: LinkWhat): boolean {
    return 'url' in what ? o.kind === 'url' && o.target === what.url : (o.kind === 'file' || o.kind === 'preview') && o.target === what.file;
  }

  /** 부모 fromId 의 연결 창 가운데 마지막으로 본 것 — 부모가 선 그룹 탭(parentTopId)은 빼고, 그 부모에 연결된 card 를 든 그룹 탭.
   *  본 차례(seenAt)가 없으면(새로고침 직후) 최근 포커스한 그룹·그 그룹의 탭 MRU 순. seen 은 그 본 시각 (다른 창 것과 견준다) */
  function linkedWindowOf(fromId: string, parentTopId: string | null): { group: EditorGroup; tab: Tab; seen: number } | null {
    const ahead = (a: number[], b: number[]): boolean => {
      const i = a.findIndex((v, j) => v !== b[j]);
      return i !== -1 && a[i] > b[i];
    };
    let best: { group: EditorGroup; tab: Tab; key: number[] } | null = null;
    for (const g of editors.groups) {
      const gi = editors.groupMru.indexOf(g.id);
      for (const t of g.tabs) {
        if (t.id === parentTopId || t.kind === 'settings' || t.kind === 'downloads') continue;
        const cards = t.kind === 'deck' ? t.cards.tabs : [t];
        if (!cards.some((c) => c.linkedFrom === fromId)) continue;
        const seen = Math.max(seenAt.get(t.id) ?? 0, ...cards.map((c) => seenAt.get(c.id) ?? 0));
        const ti = g.mru?.indexOf(t.id) ?? -1;
        // 큰 것이 앞: 본 차례, 그다음 그룹 MRU·탭 MRU 의 앞쪽 (없으면 맨 뒤)
        const key = [seen, -(gi === -1 ? 1e6 : gi), -(ti === -1 ? 1e6 : ti)];
        if (best === null || ahead(key, best.key)) best = { group: g, tab: t, key };
      }
    }
    return best === null ? null : { group: best.group, tab: best.tab, seen: best.key[0] };
  }

  /** 터미널 탭 제목 갱신 — tmux 세션 이름이 오면(termTmux) 'bash' 자리에 들어간다 (카드 포함) */
  function renameTerminalTab(term: number, name: string): void {
    for (const { holder, hostTabId } of holders()) {
      for (const t of holder.tabs) {
        if (t.kind === 'terminal' && t.term === term) t.name = name;
      }
      const host = hostTabId !== undefined ? hostOf(hostTabId)?.tab : undefined;
      if (host?.kind === 'deck') refreshDeckTitle(host);
    }
  }

  /** 인스턴스 id 의 터미널 탭(카드면 그 탭까지)을 앞으로 — 사이드바에서 이미 열린 세션을 골랐을 때. 없으면 false */
  function focusTerminalTab(term: number): boolean {
    for (const { groupId, holder, hostTabId } of holders()) {
      const t = holder.tabs.find((t) => t.kind === 'terminal' && t.term === term);
      if (t) {
        const g = editors.groups.find((g) => g.id === groupId)!;
        if (hostTabId !== undefined) { holder.activeTabId = t.id; activate(g, hostTabId); }
        else activate(g, t.id);
        editors.activeGroupId = g.id;
        return true;
      }
    }
    return false;
  }

  /** 인스턴스 id 의 터미널 탭·카드를 모든 그룹에서 닫는다 — 셸 종료·세션 회수 (PTY 는 이미 정리됨) */
  function closeTerminalTabs(term: number): void {
    for (const { groupId, holder, hostTabId } of holders()) {
      for (const t of [...holder.tabs]) {
        if (t.kind !== 'terminal' || t.term !== term) continue;
        // 카드(덱 탭이면 마지막 카드가 빠질 때 탭도 사라진다 — closeCard). 그룹에 직접 선 터미널 탭은 옛 저장본 호환
        if (hostTabId !== undefined) closeCard(groupId, hostTabId, t.id, true);
        else closeTab(groupId, t.id, true);
      }
    }
  }

  /** 편집기 포커스 요청 — 열기·탭 활성화의 포커스는 전부 이 한 곳을 지난다. 창의 focusHold 가 서 있으면 세우지 않고, 앞서
   *  소비되지 않은 요청도 지운다 (보류한 열기 뒤에 묵은 요청이 포커스를 가져가지 않게) */
  function requestFocus(): void {
    editors.pendingFocus = !focusHold();
  }

  function activeGroup(): EditorGroup {
    return editors.groups.find((g) => g.id === editors.activeGroupId) ?? editors.groups[0];
  }

  watch(() => editors.activeGroupId, (id) => {
    const i = editors.groupMru.indexOf(id);
    if (i !== -1) editors.groupMru.splice(i, 1);
    editors.groupMru.unshift(id);
  }); // @vue/reactivity 의 watch 는 스케줄러가 없어 동기 — 대입 직후 openTarget 이 새 순서를 본다

  /** 탭·card 를 마지막으로 본 시각 (이 창 메모리, ticket card-link-drawer) — 연결 창 고르기(linkedWindowOf)가 쓴다. 덱으로 감싸면 탭 id
   *  가 바뀌므로 보이는 card id 도 함께 적는다. 다른 창 것과 견주므로 차례가 아니라 시각(ms)이고, 같은 ms 에도 앞서도록 늘 1 이상 는다
   *  (ticket card-link-cross-window) */
  const seenAt = new Map<string, number>();
  let seenSeq = 0;
  watch(() => {
    const t = activeTab();
    return t === null ? '' : t.kind === 'deck' ? `${t.id}\n${t.cards.activeTabId ?? ''}` : t.id;
  }, (k) => {
    seenSeq = Math.max(seenSeq + 1, Date.now());
    for (const id of k.split('\n')) if (id !== '') seenAt.set(id, seenSeq);
  }, { immediate: true });

  /** 다른 창으로 열기 넘김 (ticket editor-group-open-priority, 다중 창) — sessions 가 등록한 훅이 이 창의 최고 순위보다
   *  높은 그룹을 가진 같은 묶음의 다른 창으로 열기를 보낸다. true 면 넘겼으니 여기서는 열지 않는다.
   *  editors 가 창·세션을 모르기 위한 seam (setTerminalCloser 와 같은 꼴) */
  let remoteOpener: ((req: OpenRequest) => boolean) | null = null;
  function setRemoteOpener(fn: (req: OpenRequest) => boolean): void {
    remoteOpener = fn;
  }
  function openElsewhere(req: OpenRequest): boolean {
    return remoteOpener?.(req) ?? false;
  }

  let others: OtherWindows | null = null;
  function setOtherWindows(o: OtherWindows): void {
    others = o;
  }
  /** 이 창의 card — 탭 id 와 서랍 id(didOf, 보관소를 아는 쪽이 준다). 다른 창에 방송하는 목록 (ticket card-link-cross-window) */
  function cardsHere(didOf: (c: Card) => string): Omit<OtherCard, 'window'>[] {
    const out: Omit<OtherCard, 'window'>[] = [];
    for (const g of editors.groups) {
      const top = g.tabs.find((t) => t.id === g.activeTabId);
      const shownId = top === undefined ? undefined : top.kind === 'deck' ? top.cards.activeTabId : top.id;
      for (const t of g.tabs) {
        if (t.kind === 'settings' || t.kind === 'downloads') continue;
        const cards = t.kind === 'deck' ? t.cards.tabs : [t];
        const seen = Math.max(seenAt.get(t.id) ?? 0, ...cards.map((c) => seenAt.get(c.id) ?? 0));
        for (const c of cards) {
          const target = c.kind === 'url' ? c.url : c.kind === 'file' || c.kind === 'preview' ? c.path : undefined;
          out.push({
            id: c.id, did: didOf(c), name: c.label ?? c.name, kind: c.kind, shown: t === top && c.id === shownId, seen,
            ...(c.kind === 'plugin' ? { pluginId: c.pluginId, ...(c.icon !== undefined ? { icon: c.icon } : {}) } : {}),
            ...(target !== undefined ? { target } : {}),
            ...(c.linkedFrom !== undefined ? { linkedFrom: c.linkedFrom, linkedName: c.linkedName } : {}),
          });
        }
      }
    }
    return out;
  }
  /** 다른 창의 card — 이 창에도 있는 id 는 뺀다 (옮겨 온 직후 그 창의 옛 방송) */
  function otherCards(): OtherCard[] {
    const list = others?.cards() ?? [];
    if (list.length === 0) return list;
    const here = new Set<string>();
    for (const g of editors.groups) for (const t of g.tabs) {
      here.add(t.id);
      if (t.kind === 'deck') for (const c of t.cards.tabs) here.add(c.id);
    }
    return list.filter((o) => !here.has(o.id));
  }
  function showOther(c: OtherCard): void {
    others?.show(c);
  }

  /** 그룹을 지정하지 않은 열기의 대상 그룹 (ticket editor-group-open-priority) — 순위(high > 보통 > low)가 가장
   *  높은 그룹들 중 최근 포커스한 것. 순위가 전부 같으면 활성 그룹이라 종전 동작과 같다 */
  function openTarget(): EditorGroup {
    const rank = (g: EditorGroup) => (g.openPriority === 'high' ? 0 : g.openPriority === 'low' ? 2 : 1);
    const best = Math.min(...editors.groups.map(rank));
    const candidates = editors.groups.filter((g) => rank(g) === best);
    const act = activeGroup();
    if (candidates.includes(act)) return act;
    for (const id of editors.groupMru) {
      const g = candidates.find((g) => g.id === id);
      if (g) return g;
    }
    return candidates[0];
  }

  function activeTab(): Tab | null {
    const g = activeGroup();
    return g.tabs.find((t) => t.id === g.activeTabId) ?? null;
  }

  /** 탭 활성화 — activeTabId 를 세우고 MRU 맨 앞으로 올린다. activeTabId 를 직접 대입하지 않고 이것만 쓴다 */
  function activate(group: EditorGroup, tabId: string | null): void {
    group.activeTabId = tabId;
    if (tabId === null) return;
    const mru = (group.mru ??= []);
    const i = mru.indexOf(tabId);
    if (i !== -1) mru.splice(i, 1);
    mru.unshift(tabId);
  }

  function forgetMru(group: EditorGroup, tabId: string): void {
    const i = group.mru?.indexOf(tabId) ?? -1;
    if (i !== -1) group.mru!.splice(i, 1);
  }

  /** 탭 id 가 제자리에서 바뀔 때(rename·폴더 이동·프리뷰 전환) MRU 의 자리도 따라간다 */
  function renameMru(group: EditorGroup, from: string, to: string): void {
    const i = group.mru?.indexOf(from) ?? -1;
    if (i !== -1) group.mru![i] = to;
  }

  /** 자리를 지정하지 않은 새 탭의 삽입 위치 — 활성 탭 바로 오른쪽, 활성 탭이 없으면 끝
   *  (VS Code openPositioning: right) */
  function openIndex(group: EditorGroup): number {
    const i = group.tabs.findIndex((t) => t.id === group.activeTabId);
    return i === -1 ? group.tabs.length : i + 1;
  }

  // WHY: 클라이언트 설정 파일(superlite:/ 가상 경로)은 데몬 파일이 아니라 relay HTTP 로 읽고 쓴다 —
  //      문서·탭·dirty·저장 흐름은 그대로 두고 IO 만 갈아 끼운다. etag 없음('') — 충돌 검사 없이 덮어쓴다
  function readDoc(path: string, opts?: { encoding?: 'base64' }): Promise<FileContent> {
    if (isConfigPath(path)) return readConfig(path).then((content) => ({ content, etag: '' }));
    return backend.readFile(path, opts);
  }
  function writeDoc(path: string, content: string, etag?: string): Promise<WriteResult> {
    if (isConfigPath(path)) return writeConfig(path, content).then(() => ({ etag: '' }));
    return backend.writeFile(path, content, etag);
  }

  async function ensureDoc(path: string): Promise<Doc> {
    let doc = editors.docs.get(path);
    if (!doc) {
      // 이미지·PDF 확장자는 base64 로 읽는다 — 이진 판별(binary unopenable)을 타지 않고
      // 크기 상한(large)만 공유한다
      const image = readsBase64(path);
      const r = await readDoc(path, image ? { encoding: 'base64' } : undefined);
      doc = r.unopenable !== undefined
        ? { content: '', savedContent: '', etag: r.etag, unopenable: r.unopenable }
        : image
          ? { content: '', savedContent: '', etag: r.etag, image: r.content }
          : { content: r.content, savedContent: r.content, etag: r.etag };
      if (isConfigPath(path) && configReadOnly(path)) doc.readOnly = true;
      editors.docs.set(path, doc);
    }
    return doc;
  }

  /**
   * 파일 열기. preview=true(트리 단일 클릭)면 기존 preview 탭을 교체하고,
   * preview=false(더블 클릭/명시적 오픈)면 고정 탭으로 연다.
   * 탭은 읽기 전에 즉시 뜬다 — 문서가 없는 파일 탭은 UI 가 빈 본문(+800ms 뒤 진행선)으로
   * 그리고, 읽기가 끝나면 docs 반응형이 편집기·뷰어를 채운다 (VS Code: 큰 파일도 탭이 먼저).
   */
  /** @returns 열기 성공 여부 — 읽기 실패는 탭을 걷고 notify 후 false (호출측 후속 동작 가드용) */
  async function openFile(
    path: string,
    opts?: { preview?: boolean; groupId?: number; focus?: boolean; source?: boolean },
  ): Promise<boolean> {
    if (opts?.groupId === undefined && openElsewhere({ kind: 'file', path, preview: opts?.preview, focus: opts?.focus })) return true;
    // 플러그인 뷰가 맡는 파일(.csv 등)은 그 뷰 탭으로 (HTML 프리뷰와 같은 감각). source 는 줄 이동 진입점 — 편집기로
    if (!opts?.source && viewOpener !== null && (await viewOpener(path))) return true;
    const group = opts?.groupId !== undefined
      ? editors.groups.find((g) => g.id === opts.groupId) ?? openTarget()
      : openTarget();

    // HTML 은 설정(htmlOpen, 기본 preview)에 따라 프리뷰 탭으로 (ticket html-open-as-preview). 같은 path 의 편집기
    // 탭이 이 그룹에 이미 있으면 그것을 활성화 — 중복 열기 방지 규칙이 우선. source 는 줄 이동이 붙은 진입점(openFileAt)
    // .slview 는 구성 파일이 정한 화면들을 펼친 덱 탭으로 (ticket superlite-only-viewer). source 는 구성 파일 자체를 편집기로
    if (!opts?.source && isSlview(path)) {
      openSlview(path, group, opts?.focus !== false);
      return true;
    }
    const kind = !opts?.source && isHtml(path) && settings.htmlOpen === 'preview' && !group.tabs.some((t) => t.id === path)
      ? 'preview' : 'file';
    const id = tabIdOf(kind, path);
    const existing = group.tabs.find((t) => t.id === id);
    if (existing) {
      if (!opts?.preview) existing.preview = false;
      activate(group, existing.id);
      editors.activeGroupId = group.id;
      if (opts?.focus !== false) requestFocus();
      return true;
    }
    // 이 그룹의 덱 안 card 로 열려 있으면 그 card 를 보인다 (중복 열기 규칙은 그룹 안 — 덱의 card 도 그 그룹의 것)
    if (showInDeck(group, id, opts?.focus !== false)) return true;

    const doc = editors.docs.get(path);
    const tab: FileTab | PreviewTab = {
      kind, id, path, name: tabNameOf(kind, path),
      // WHY: dirty 인 채 닫힌 문서를 다시 열 수 있다 — 버퍼가 살아 있으므로 doc 상태에서 파생해야
      //      "clean 탭 아래 미저장 내용" 이 생기지 않는다. 아직 안 읽은 문서는 clean. 프리뷰 탭은 편집이 없어 늘 clean
      dirty: kind === 'file' && doc !== undefined && doc.content !== doc.savedContent,
      preview: opts?.preview ?? false,
    };
    const previewIdx = group.tabs.findIndex((t) => t.preview);
    if (tab.preview && previewIdx !== -1) {
      const [replaced] = group.tabs.splice(previewIdx, 1, tab);
      forgetMru(group, replaced.id);
    } else {
      group.tabs.splice(openIndex(group), 0, tab);
    }
    activate(group, tab.id);
    editors.activeGroupId = group.id;
    if (opts?.focus !== false) requestFocus();

    if (doc === undefined) {
      try {
        await trackLoad(tab.id, ensureDoc(path));
      } catch (e) {
        notify('error', `Unable to open '${baseName(path)}': ${errText(e)}`);
        // 읽지 못한 탭은 걷는다 — 왕복 중 사용자가 이미 닫았으면 takeTab 이 null 로 비껴간다
        if (takeTab(group.id, tab.id)) collapseIfEmpty(group.id);
        return false;
      }
    }
    return true;
  }

  /** .slview 덱 탭 열기 — 이 그룹에 같은 파일의 것이 있으면 활성화만. card 는 비워 두고 model/slview 가 파일을 읽어 채운다 */
  function openSlview(path: string, group: EditorGroup, focus: boolean): void {
    let deck = group.tabs.find((t) => t.kind === 'deck' && t.slview === path);
    if (!deck) {
      deck = { kind: 'deck', id: `deck:${nextDeckId++}`, path: '', name: baseName(path), dirty: false, preview: false, deckName: null, cards: { tabs: [], activeTabId: null }, slview: path };
      group.tabs.splice(openIndex(group), 0, deck);
    }
    activate(group, deck.id);
    editors.activeGroupId = group.id;
    if (focus) requestFocus();
  }

  /** 파일을 열고 지정 라인으로 이동 (검색 결과 클릭). line 은 1-based. */
  async function openFileAt(path: string, line: number): Promise<void> {
    if (openElsewhere({ kind: 'file', path, preview: true, line })) return;
    // 열기 실패 시 reveal 을 남기면 다음 성공적 열기 때 엉뚱한 스크롤이 튄다
    if (!(await openFile(path, { preview: true, source: true }))) return;
    editors.pendingReveal = { path, line };
  }

  /** SCM 에서 diff 탭 열기 (original: HEAD, modified: 워킹트리).
   *  deleted: 워킹트리에서 지워진 파일 — 워킹트리 문서가 없으므로 diff 대신 HEAD 내용을
   *  읽기 전용 편집기로 보여 준다 (MonacoHost 가 분기). 문서를 만들지 않아 dirty·저장 경로가 없다.
   *  commit: 그 커밋의 부모 대비 diff — 양쪽 다 git 내용(문서 없음, 읽기 전용), 탭 라벨은 짧은 해시 */
  async function openDiff(path: string, opts?: { deleted?: boolean; commit?: string; from?: string }): Promise<void> {
    if (openElsewhere({ kind: 'diff', path, ...opts })) return;
    let dirty = false;
    if (!opts?.deleted && !opts?.commit) {
      try {
        const doc = await ensureDoc(path);
        dirty = doc.content !== doc.savedContent;
      } catch (e) {
        notify('error', `Unable to open '${baseName(path)}': ${errText(e)}`);
        return;
      }
    }
    const group = openTarget();
    const id = opts?.commit ? `diff:${opts.commit}:${path}` : `diff:${path}`;
    if (showInDeck(group, id)) return;
    if (!group.tabs.some((t) => t.id === id)) {
      const suffix = opts?.commit ? opts.commit.slice(0, 7) : opts?.deleted ? 'Deleted' : 'Working Tree';
      group.tabs.splice(openIndex(group), 0, {
        kind: 'diff', id, path, name: `${baseName(path)} (${suffix})`,
        dirty, preview: false, deleted: opts?.deleted, commit: opts?.commit, from: opts?.from,
      });
    }
    activate(group, id);
    editors.activeGroupId = group.id;
    requestFocus();
  }

  /** 두 워킹트리 파일 비교 탭 (ticket explorer-compare-selected) — 탐색기 Compare Selected·Compare with Selected. 왼쪽(original)이
   *  left, 오른쪽(modified)이 right 이고 둘 다 문서라 양쪽 편집·저장이 된다. 한쪽이라도 텍스트로 열 수 없으면(이진·이미지·크기
   *  초과) 탭을 열지 않고 알린다 — 메뉴는 항상 켜 둔다 (사용자 결정 2026-10-17: 우클릭 때 파일을 읽지 않는다) */
  async function openCompare(left: string, right: string): Promise<void> {
    if (openElsewhere({ kind: 'diff', path: right, against: left })) return;
    // 열지 못하면 이 열기로 읽기만 하고 보이는 탭이 없는 문서는 버린다
    const had = [left, right].filter((p) => editors.docs.has(p));
    const dropRead = () => {
      for (const p of [left, right]) {
        if (!had.includes(p) && !holders().some(({ holder }) => holder.tabs.some((t) => docPathsOf(t).includes(p)))) editors.docs.delete(p);
      }
    };
    let docs: Doc[];
    try {
      docs = await Promise.all([ensureDoc(left), ensureDoc(right)]);
    } catch (e) {
      dropRead();
      notify('error', `Unable to compare: ${errText(e)}`);
      return;
    }
    const bad = docs.findIndex((d) => d.unopenable !== undefined || d.image !== undefined);
    if (bad !== -1) {
      dropRead();
      const why = docs[bad].unopenable?.kind === 'large' ? 'is too large' : 'is not a text file';
      notify('warning', `Unable to compare: '${baseName([left, right][bad])}' ${why}`);
      return;
    }
    const group = openTarget();
    const id = compareTabId(left, right);
    if (showInDeck(group, id)) return;
    if (!group.tabs.some((t) => t.id === id)) {
      group.tabs.splice(openIndex(group), 0, {
        kind: 'diff', id, path: right, against: left, name: compareTabName(left, right),
        dirty: isDirty(left) || isDirty(right), preview: false,
      });
    }
    activate(group, id);
    editors.activeGroupId = group.id;
    requestFocus();
  }

  /** hex 뷰어 탭 열기 — 활성 그룹에 고정 탭. 바이트 로드는 HexView 가 ensureHex 로 한다
   *  (창 이동·복원·재열기 모두 같은 경로로 수렴) */
  /** URL 탭 열기 — 활성 그룹의 활성 탭 오른쪽에 새 탭. url 이 없으면 빈 탭(주소칸에 포커스, UrlView 몫). 같은 URL 의 탭이
   *  있어도 새로 연다 (주소칸으로 URL 이 바뀌므로 중복 판정에 의미가 없다) */
  function openUrl(url = '', opts?: { proxy?: boolean; app?: string }): void {
    if (openElsewhere({ kind: 'url', url, proxy: opts?.proxy, app: opts?.app })) return;
    const group = openTarget();
    const id = `url:${Math.random().toString(36).slice(2, 10)}`;
    markUrlTabOpen(id);
    pushUrlDiag(id, `open ${url || '(empty)'}`);
    const tab: UrlTab = {
      kind: 'url', id, path: '', name: urlTabName(url), dirty: false, preview: false, url,
      ...(opts?.proxy ? { proxy: true } : {}), ...(opts?.app !== undefined ? { app: opts.app } : {}),
    };
    group.tabs.splice(openIndex(group), 0, tab);
    activate(group, id);
    editors.activeGroupId = group.id;
    requestFocus();
  }

  /** 주소칸 확정 — 탭의 url·name 을 바꾼다 (iframe 교체는 UrlView 가 url 을 지켜보다 한다) */
  function navigateUrlTab(tabId: string, url: string): void {
    const loc = locate(tabId);
    if (loc?.tab.kind !== 'url') return;
    loc.tab.url = url;
    loc.tab.name = urlTabName(url);
    if (loc.deck) refreshDeckTitle(loc.deck);
  }

  /** 페이지 제목을 탭 이름으로 (ticket browser-tab-full — 자식 웹뷰만 제목을 안다). 빈 제목이면 주소 */
  function setUrlTabTitle(tabId: string, title: string): void {
    const loc = locate(tabId);
    if (loc?.tab.kind !== 'url') return;
    loc.tab.name = title.trim() || urlTabName(loc.tab.url);
    if (loc.deck) refreshDeckTitle(loc.deck);
  }

  /** View: Open Browser (Ctrl+Shift+B, ticket browser-tab-full) — 활성 그룹에서 가장 최근에 본 URL 탭으로 간다. 없으면 빈 URL 탭 */
  function openBrowser(proxy: boolean): void {
    const g = activeGroup();
    const urls = g.tabs.filter((t) => t.kind === 'url').map((t) => t.id);
    const id = (g.mru ?? []).find((m) => urls.includes(m)) ?? urls.at(-1);
    if (id === undefined) return openUrl('', { proxy });
    activate(g, id);
    requestFocus();
  }

  /** URL 탭의 데몬 위치 접속 토글 (ticket remote-port-forward) — 값만 바꾼다. 포워드 열기·닫기는 UrlView 가 proxy 를 지켜보다 한다 */
  function setUrlTabProxy(tabId: string, on: boolean): void {
    const t = locate(tabId)?.tab;
    if (t?.kind === 'url') t.proxy = on;
  }

  /** 설정 탭 (ticket user-settings) — 창에 하나. 어느 그룹에 있든 그것을 활성화, 없으면 활성 그룹에 연다.
   *  page 를 주면 그 분류로 바꾼다 — 주지 않으면 있던 탭은 보던 분류 그대로, 새 탭은 첫 분류 */
  function openSettings(page?: SettingsPage): void {
    if (openElsewhere({ kind: 'settings', page })) return;
    const id = tabIdOf('settings', '');
    for (const g of editors.groups) {
      const t = g.tabs.find((t) => t.id === id);
      if (t?.kind !== 'settings') continue;
      if (page) t.page = page;
      return setActiveTab(g.id, id);
    }
    const group = openTarget();
    group.tabs.splice(openIndex(group), 0, { kind: 'settings', id, path: '', name: 'Settings', dirty: false, preview: false, page });
    activate(group, id);
    editors.activeGroupId = group.id;
    requestFocus();
  }

  /** 다운로드 기록 탭 (ticket cli-control-discussion) — 설정 탭과 같이 창에 하나. 다른 창으로 넘기지 않는다 — Download 목록은
   *  메인 창에만 있다 (ticket sub-window-sidebar-remove) */
  function openDownloads(): void {
    const id = tabIdOf('downloads', '');
    for (const g of editors.groups) {
      if (g.tabs.some((t) => t.id === id)) return setActiveTab(g.id, id);
    }
    const group = openTarget();
    group.tabs.splice(openIndex(group), 0, { kind: 'downloads', id, path: '', name: 'Downloads', dirty: false, preview: false });
    activate(group, id);
    editors.activeGroupId = group.id;
    requestFocus();
  }

  function openHex(path: string): void {
    const group = openTarget();
    const id = tabIdOf('hex', path);
    if (showInDeck(group, id, false)) return;
    if (!group.tabs.some((t) => t.id === id)) {
      group.tabs.splice(openIndex(group), 0, { kind: 'hex', id, path, name: tabNameOf('hex', path), dirty: false, preview: false });
    }
    activate(group, id);
    editors.activeGroupId = group.id;
  }

  /** 폴더 탭 열기 — 탐색기 폴더 드래그 드롭(중앙)·탭바 폴더 버튼(루트). 같은 폴더 탭이 그 그룹에
   *  있으면 활성화만. 나열은 FolderView 가 files.acquireDir 로 한다 (창 이동·복원·재열기 수렴) */
  function openFolderTab(path: string, opts: { groupId?: number; index?: number } = {}): void {
    if (opts.groupId === undefined && openElsewhere({ kind: 'folder', path })) return;
    const id = tabIdOf('folder', path);
    // 그룹 지정이 없으면(메뉴·타이틀바 클릭) 어느 그룹에든 이미 열린 같은 폴더 탭으로 포커스만 옮긴다
    const existing = opts.groupId === undefined ? editors.groups.find((g) => g.tabs.some((t) => t.id === id || (t.kind === 'deck' && t.cards.tabs.some((c) => c.id === id)))) : undefined;
    const group = existing ?? (opts.groupId !== undefined ? editors.groups.find((g) => g.id === opts.groupId) : undefined) ?? openTarget();
    if (showInDeck(group, id)) return;
    if (!group.tabs.some((t) => t.id === id)) {
      const tab: FolderTab = {
        kind: 'folder', id, path, name: tabNameOf('folder', path), dirty: false, preview: false,
        style: folderPrefs.style, history: [path], histIndex: 0, sort: { key: 'name', asc: true },
      };
      group.tabs.splice(Math.min(opts.index ?? openIndex(group), group.tabs.length), 0, tab);
    }
    activate(group, id);
    editors.activeGroupId = group.id;
    requestFocus();
  }

  /** 탐색기 경로로 새 card 를 만든다 — 넣지 않는다 (card 바에 놓기, ticket deck-card-drag-add — 넣기는 addCard). 파일은 openFile 과 같은
   *  종류 규칙(HTML 은 htmlOpen 이 preview 면 미리보기)과 dirty(살아 있는 버퍼), 폴더는 openFolderTab 과 같은 폴더 card */
  function pathCard(kind: 'file' | 'folder', path: string): Card {
    if (kind === 'folder') {
      return {
        kind: 'folder', id: tabIdOf('folder', path), path, name: tabNameOf('folder', path), dirty: false, preview: false,
        style: folderPrefs.style, history: [path], histIndex: 0, sort: { key: 'name', asc: true },
      };
    }
    const k = isHtml(path) && settings.htmlOpen === 'preview' ? 'preview' : 'file';
    const doc = editors.docs.get(path);
    return { kind: k, id: tabIdOf(k, path), path, name: tabNameOf(k, path), dirty: k === 'file' && doc !== undefined && doc.content !== doc.savedContent, preview: false };
  }

  /** 빈 새 그룹을 refGroupId 상하좌우에 만든다 — 가장자리 드롭(폴더·새 터미널)의 공통 몸체.
   *  호출측이 곧바로 탭을 넣는다 (넣지 못하면 빈 그룹이 남으므로 동기 열기 전용) */
  function addGroupBeside(refGroupId: number, side: SplitSide): number | null {
    const ref = editors.groups.find((g) => g.id === refGroupId);
    if (!ref) return null;
    const group: EditorGroup = { id: nextGroupId++, tabs: [], activeTabId: null };
    editors.groups.splice(editors.groups.indexOf(ref) + 1, 0, group);
    insertIntoLayout(refGroupId, group.id, side);
    return group.id;
  }

  /** 탐색기 폴더 드래그 드롭(가장자리) — refGroupId 상하좌우의 새 그룹에 폴더 탭을 연다 */
  function openFolderTabSplit(path: string, refGroupId: number, side: SplitSide): void {
    const groupId = addGroupBeside(refGroupId, side);
    if (groupId !== null) openFolderTab(path, { groupId });
  }

  /** 폴더 탭 안 이동 — 탭을 제자리에서 다른 폴더로 바꾼다 (id·path·name 동시 갱신, yazi 의 cd).
   *  그 그룹에 목적지 폴더 탭이 이미 있으면 이 탭을 접고 그쪽을 활성화한다 (id 는 그룹 안에서 유일) */
  function navigateFolderTab(groupId: number, tabId: string, path: string, opts: { via?: 'back' | 'forward' } = {}): void {
    // 덱 안의 폴더 card 도 같다 — 그 card 목록 안에서 id 가 유일하다
    const loc = locate(tabId, groupId);
    const tab = loc?.tab;
    if (!loc || !tab || tab.kind !== 'folder' || tab.path === path) return;
    const { group, holder, deck } = loc;
    const id = tabIdOf('folder', path);
    if (holder.tabs.some((t) => t.id === id)) {
      holder.tabs.splice(holder.tabs.indexOf(tab), 1);
      if (deck) {
        holder.activeTabId = id;
        refreshDeckTitle(deck);
        return;
      }
      forgetMru(group, tabId);
    } else {
      if (deck) {
        if (holder.activeTabId === tabId) holder.activeTabId = id;
      } else {
        renameMru(group, tabId, id);
      }
      tab.id = id;
      tab.path = path;
      tab.name = tabNameOf('folder', path);
      // 이력 — 뒤로/앞으로는 자리만 옮기고, 새 이동은 앞쪽 이력을 버리고 쌓는다 (브라우저 동일)
      if (opts.via === 'back') tab.histIndex = Math.max(0, tab.histIndex - 1);
      else if (opts.via === 'forward') tab.histIndex = Math.min(tab.history.length - 1, tab.histIndex + 1);
      else {
        tab.history.splice(tab.histIndex + 1, Infinity, path);
        tab.histIndex = tab.history.length - 1;
      }
      if (deck) {
        refreshDeckTitle(deck);
        return;
      }
    }
    activate(group, id);
  }

  /** 폴더 탭 보기 스타일 — 그 탭만 바꾸고, 새 탭의 기본값으로 기억한다 */
  function setFolderStyle(groupId: number, tabId: string, style: FolderStyle): void {
    const tab = locate(tabId, groupId)?.tab;
    if (!tab || tab.kind !== 'folder') return;
    tab.style = style;
    folderPrefs.style = style;
    saveFolderPrefs();
  }

  /** 폴더 탭 정렬 — 같은 열이면 방향 토글, 다른 열이면 오름차순으로 (Windows 탐색기 열 머리글 동일) */
  function setFolderSort(groupId: number, tabId: string, key: FolderSortKey): void {
    const tab = locate(tabId, groupId)?.tab;
    if (!tab || tab.kind !== 'folder') return;
    tab.sort = tab.sort.key === key ? { key, asc: !tab.sort.asc } : { key, asc: true };
  }

  /** hex 문서가 없으면 stat 으로 크기만 세운다 — 바이트는 loadHexChunk 가 보이는 범위만 읽는다 */
  async function ensureHex(path: string): Promise<void> {
    if (editors.hex.has(path)) return;
    try {
      const { size } = await trackLoad(tabIdOf('hex', path), backend.stat(path));
      if (!editors.hex.has(path)) editors.hex.set(path, { size, chunks: new Map() });
    } catch (e) {
      notify('error', `Unable to open '${baseName(path)}': ${errText(e)}`);
    }
  }

  /** 진행 중인 청크 요청 — 같은 청크를 스크롤마다 겹쳐 요청하지 않는다 */
  const hexPending = new Set<string>();

  /** hex 청크 로드 — 범위 읽기(offset, 와이어 v11). 캐시 상한을 넘으면 가장 오래된 청크부터 버린다.
   *  실패는 조용히 — 스크롤마다 나는 요청이라 토스트 폭주를 피한다 (다음 스크롤이 재시도) */
  async function loadHexChunk(path: string, idx: number): Promise<void> {
    const key = `${path}\0${idx}`;
    const doc = editors.hex.get(path);
    if (!doc || doc.chunks.has(idx) || hexPending.has(key)) return;
    hexPending.add(key);
    try {
      const r = await trackLoad(
        tabIdOf('hex', path),
        backend.readFile(path, { encoding: 'base64', offset: idx * HEX_CHUNK, maxBytes: HEX_CHUNK }),
      );
      // 왕복 중 외부 변경으로 문서가 갈렸으면(비워졌으면) 옛 바이트를 넣지 않는다
      if (editors.hex.get(path) !== doc || r.unopenable !== undefined) return;
      doc.chunks.set(idx, Uint8Array.from(atob(r.content), (c) => c.charCodeAt(0)));
      for (const k of doc.chunks.keys()) {
        if (doc.chunks.size <= HEX_CHUNK_CAP) break;
        if (k !== idx) doc.chunks.delete(k);
      }
    } catch {
      // ponytail: 실패는 다음 스크롤의 재요청에 맡긴다
    } finally {
      hexPending.delete(key);
    }
  }

  /** HTML 프리뷰 탭 열기 — 활성 그룹에 (닫은 탭 복원·창 간 이동의 재개방 경로). 이미 어느 그룹에든
   *  열려 있으면 그 탭을 활성화한다. 문서는 같은 path 의 doc 을 공유한다. 편집기에서의 전환은 toggleHtmlPreview.
   *  탭은 읽기 전에 뜬다 (openFile 과 같은 규칙 — 프리뷰는 문서가 올 때까지 빈 화면, 실패하면 탭을 걷는다) */
  async function openHtmlPreview(path: string): Promise<void> {
    const id = tabIdOf('preview', path);
    for (const g of editors.groups) {
      if (showInDeck(g, id, false)) return;
      if (g.tabs.some((t) => t.id === id)) {
        activate(g, id);
        editors.activeGroupId = g.id;
        return;
      }
    }
    const group = openTarget();
    group.tabs.splice(openIndex(group), 0, { kind: 'preview', id, path, name: tabNameOf('preview', path), dirty: false, preview: false });
    activate(group, id);
    editors.activeGroupId = group.id;
    if (editors.docs.has(path)) return;
    try {
      await trackLoad(id, ensureDoc(path));
    } catch (e) {
      notify('error', `Unable to open '${baseName(path)}': ${errText(e)}`);
      if (takeTab(group.id, id)) collapseIfEmpty(group.id);
    }
  }

  /** HTML·마크다운 편집기 ↔ 프리뷰 제자리 전환 (Ctrl+Shift+V) — 탭을 같은 자리에서 다른 종류로 바꾼다.
   *  문서는 공유되므로 dirty 버퍼가 유지되고, 편집기 상태에서 탐색기로 같은 파일을 열면 (설정이 preview 라도)
   *  그 편집기 탭이 활성화된다 (openFile 의 중복 열기 규칙). 바꿀 종류의 탭이 이 그룹에 이미 있으면 현재 탭을 접고 그쪽을 활성화 */
  function toggleHtmlPreview(groupId: number, tabId: string): void {
    // 덱 안의 card 도 그 자리(card 목록)에서 바꾼다
    const loc = locate(tabId, groupId);
    if (!loc) return;
    const { group, holder, deck } = loc;
    const idx = holder.tabs.indexOf(loc.tab);
    const cur = loc.tab;
    if (cur.kind !== 'file' && cur.kind !== 'preview') return;
    if (cur.kind === 'file' && !isHtml(cur.path) && !isMarkdown(cur.path)) return;
    const kind = cur.kind === 'file' ? 'preview' : 'file';
    const id = tabIdOf(kind, cur.path);
    const existing = holder.tabs.find((t) => t.id === id);
    if (existing) {
      holder.tabs.splice(idx, 1);
      if (deck) {
        holder.activeTabId = id;
        refreshDeckTitle(deck);
        return;
      }
      forgetMru(group, tabId);
      activate(group, id);
      return;
    }
    const doc = editors.docs.get(cur.path);
    const dirty = kind === 'file' && doc !== undefined && doc.content !== doc.savedContent;
    // 덱 몫·card 이름은 종류가 바뀌어도 그대로 따라간다
    const { label, deckName, unlinked, cardBar } = cur;
    const meta = { ...(label !== undefined ? { label } : {}), ...(deckName !== undefined ? { deckName } : {}), ...(unlinked ? { unlinked } : {}), ...(cardBar !== undefined ? { cardBar } : {}) };
    holder.tabs.splice(idx, 1, { kind, id, path: cur.path, name: tabNameOf(kind, cur.path), dirty, preview: false, ...meta });
    if (deck) {
      if (holder.activeTabId === tabId) holder.activeTabId = id;
      refreshDeckTitle(deck);
      return;
    }
    renameMru(group, tabId, id);
    if (group.activeTabId === tabId) activate(group, id);
  }

  /** 비교 탭 좌우 바꾸기 (VS Code Swap Left and Right Editor Side) — 두 개 선택으로 연 탭은 어느 쪽이 기준인지 애매해서 탭바·명령으로
   *  뒤집는다 (사용자 요청 2026-10-17). 제자리에서 against·path·id·라벨만 바꾼다 (문서·dirty 그대로). 뒤집은 탭이 같은 목록에 이미
   *  있으면 지금 탭을 접고 그쪽을 활성화 (toggleHtmlPreview 와 같은 규칙) */
  function swapCompare(groupId: number, tabId: string): void {
    const loc = locate(tabId, groupId);
    const tab = loc?.tab;
    if (!loc || tab?.kind !== 'diff' || tab.against === undefined) return;
    const { group, holder, deck } = loc;
    const left = tab.path;
    const right = tab.against;
    const id = compareTabId(left, right);
    if (holder.tabs.some((t) => t.id === id)) {
      holder.tabs.splice(holder.tabs.indexOf(tab), 1);
      if (deck) {
        holder.activeTabId = id;
        refreshDeckTitle(deck);
        return;
      }
      forgetMru(group, tabId);
      activate(group, id);
      return;
    }
    tab.against = left;
    tab.path = right;
    tab.id = id;
    tab.name = compareTabName(left, right);
    if (deck) {
      if (holder.activeTabId === tabId) holder.activeTabId = id;
      refreshDeckTitle(deck);
      return;
    }
    renameMru(group, tabId, id);
    if (group.activeTabId === tabId) activate(group, id);
  }

  function setActiveTab(groupId: number, tabId: string): void {
    const group = editors.groups.find((g) => g.id === groupId);
    if (!group) return;
    activate(group, tabId);
    editors.activeGroupId = groupId;
    requestFocus();
  }

  /** preview 탭 고정 — 탭 더블클릭 (VS Code 동일) */
  function pinTab(groupId: number, tabId: string): void {
    const tab = editors.groups.find((g) => g.id === groupId)?.tabs.find((t) => t.id === tabId);
    if (tab) tab.preview = false;
  }

  /** 새 그룹을 ref 그룹의 상하좌우에 배치 — 같은 방향 분기면 형제로 끼우고, 아니면 리프를 분기로 바꾼다 */
  function insertIntoLayout(refGroupId: number, newGroupId: number, side: SplitSide): void {
    const dir = side === 'left' || side === 'right' ? 'row' : 'column';
    const before = side === 'left' || side === 'up';
    const visit = (node: LayoutNode, parent: LayoutBranch | null): boolean => {
      if (node === refGroupId) {
        if (parent && parent.dir === dir) {
          const i = parent.children.indexOf(node);
          // 새 그룹은 ref 공간의 절반을 가져간다 (VS Code 동일)
          const sizes = parent.sizes ?? parent.children.map(() => 1);
          const half = sizes[i] / 2;
          sizes[i] = half;
          sizes.splice(before ? i : i + 1, 0, half);
          parent.children.splice(before ? i : i + 1, 0, newGroupId);
          parent.sizes = sizes;
        } else {
          const branch: LayoutNode = { dir, children: before ? [newGroupId, refGroupId] : [refGroupId, newGroupId] };
          if (parent) parent.children.splice(parent.children.indexOf(node), 1, branch);
          else editors.layout = branch;
        }
        return true;
      }
      return typeof node !== 'number' && node.children.some((c) => visit(c, node));
    };
    visit(editors.layout, null);
  }

  /** 그룹을 배치 트리에서 제거 — 자식이 하나 남은 분기는 그 자식으로 평탄화한다.
   *  제거된 몫은 남은 형제들에 비례 배분된다 (flex 재정규화) */
  function removeFromLayout(groupId: number): void {
    const walk = (node: LayoutNode): LayoutNode | null => {
      if (typeof node === 'number') return node === groupId ? null : node;
      const children: LayoutNode[] = [];
      const sizes: number[] = [];
      node.children.forEach((c, i) => {
        const kept = walk(c);
        if (kept !== null) {
          children.push(kept);
          sizes.push(node.sizes?.[i] ?? 1);
        }
      });
      if (children.length === 0) return null;
      if (children.length === 1) return children[0];
      return { dir: node.dir, children, sizes };
    };
    editors.layout = walk(editors.layout) ?? editors.groups[0]?.id ?? 0;
  }

  /** 탐색기 드래그 드롭 — 파일을 refGroupId 의 상하좌우(side) 새 그룹에 연다 */
  async function openFileSplit(path: string, refGroupId: number, side: SplitSide): Promise<void> {
    const groupId = addGroupBeside(refGroupId, side);
    if (groupId === null) return;
    // 읽기 실패 시 빈 그룹 잔재를 남기지 않는다 (잠금과 무관 — 사용자가 만든 빈 그룹이 아니다)
    if (!(await openFile(path, { groupId }))) {
      const group = editors.groups.find((g) => g.id === groupId);
      if (group) removeGroup(group);
    }
  }

  /** 그룹에서 탭을 떼어낸다 — 활성 탭이었으면 최근 본 탭(MRU 다음)으로 활성 이동. MRU 에 남은 탭이 없으면
   *  (옛 저장본) 이웃(같은 인덱스, 없으면 왼쪽) */
  function takeTab(groupId: number, tabId: string): Tab | null {
    const group = editors.groups.find((g) => g.id === groupId);
    return group ? takeFrom(group, tabId) : null;
  }

  /** 목록(그룹 또는 덱)에서 탭 하나를 뗀다 — 활성이었으면 이웃으로 */
  function takeFrom(holder: TabHolder, tabId: string): Tab | null {
    const idx = holder.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return null;
    const [tab] = holder.tabs.splice(idx, 1);
    const group = editors.groups.find((g) => g === holder);
    if (group) forgetMru(group, tabId);
    if (holder.activeTabId === tabId) {
      const recent = group?.mru?.find((id) => holder.tabs.some((t) => t.id === id));
      const next = recent ?? holder.tabs[Math.min(idx, holder.tabs.length - 1)]?.id ?? null;
      if (group) activate(group, next);
      else holder.activeTabId = next;
    }
    return tab;
  }

  // WHY: VS Code 는 마지막 탭이 빠진 분할 그룹을 자동으로 접는다. 그룹이 하나뿐이면 빈 상태로 남긴다.
  //      다른 그룹이 잠겨 있으면 접지 않는다 — 잠금은 "삭제로 인한 자동 병합 방지" 다 (editor-group-empty-lock)
  function collapseIfEmpty(groupId: number): void {
    const group = editors.groups.find((g) => g.id === groupId);
    if (!group || group.tabs.length !== 0) return;
    // 잠금은 탭이 있는 동안만 — 탭을 다 닫으면 접히든 남든 잠금은 사라진다 (사용자 결정 2026-09-08)
    delete group.locked;
    if (editors.groups.length <= 1) return;
    if (editors.groups.some((g) => g !== group && g.locked)) return;
    removeGroup(group);
  }

  /** 빈 그룹을 배치에서 걷어낸다 — 잠금과 무관 (collapseIfEmpty 의 몸체, 사용자의 직접 닫기도 여기로) */
  function removeGroup(group: EditorGroup): void {
    const gIdx = editors.groups.indexOf(group);
    editors.groups.splice(gIdx, 1);
    removeFromLayout(group.id);
    // 접힌 그룹의 이웃(왼쪽 우선)으로 포커스 이동 — 항상 마지막 그룹으로 가지 않는다
    if (editors.activeGroupId === group.id) {
      editors.activeGroupId = editors.groups[Math.max(0, gIdx - 1)].id;
    }
  }

  /** 빈 그룹 직접 닫기 (빈 탭바의 ×) — 잠금과 무관하게 걷어낸다. 탭이 있거나 하나뿐인 그룹은 no-op */
  function closeEmptyGroup(groupId: number): void {
    const group = editors.groups.find((g) => g.id === groupId);
    if (!group || group.tabs.length !== 0 || editors.groups.length <= 1) return;
    removeGroup(group);
  }

  /** 그룹 잠금 토글 (탭바 자물쇠·팔레트) — 빈 그룹은 잠글 수 없다 (잠금은 탭이 있는 동안만) */
  function toggleGroupLock(groupId: number): void {
    const group = editors.groups.find((g) => g.id === groupId);
    if (!group || group.tabs.length === 0) return;
    if (group.locked) delete group.locked;
    else group.locked = true;
  }

  /** 그룹 열기 우선순위 설정 (탭바 아이콘 순환·탭바 빈 영역 우클릭 메뉴) — undefined 가 보통 */
  function setGroupOpenPriority(groupId: number, priority: OpenPriority | undefined): void {
    const group = editors.groups.find((g) => g.id === groupId);
    if (!group) return;
    if (priority === undefined) delete group.openPriority;
    else group.openPriority = priority;
  }

  /** force: 확인 대화상자를 거치지 않는 닫기 — confirm 처리부·삭제(closePathTabs)가 쓴다 */
  function closeTab(groupId: number, tabId: string, force = false): void {
    const group = editors.groups.find((g) => g.id === groupId);
    if (group) closeIn(group, { groupId, tabId }, force);
  }

  /** 닫기 확인이 필요한 탭인가 — 같은 문서의 편집 표면(file·diff)이 다른 탭·카드로 남으면 버퍼는 계속 보이는 중이라
   *  확인 불요. preview·hex 탭은 savedContent·디스크만 그려 참조로 세지 않는다 (세면 미저장 버퍼가 보이지 않은 채
   *  살아남는다, review-front-model C2). 남는 편집 표면이 없으면 닫는 탭이 preview 여도 확인한다 — 버퍼가 닿을 곳이
   *  없어지는 것은 같다. 반환은 확인할 문서 path */
  function needsConfirm(target: Tab): string | null {
    if (target.kind === 'terminal' || target.kind === 'url') return null;
    // 커밋 diff 탭은 문서를 그리지 않는다 — 참조로 세지 않는다. 비교 탭은 양쪽 문서의 편집 표면이다
    const edits = (t: Tab, p: string) => (t.kind === 'file' || (t.kind === 'diff' && !t.commit)) && docPathsOf(t).includes(p);
    for (const p of docPathsOf(target)) {
      if (!isDirty(p)) continue;
      const editorRefs = holders().reduce((n, { holder }) => n + holder.tabs.filter((t) => edits(t, p)).length, 0);
      if (editorRefs === (edits(target, p) ? 1 : 0)) return p;
    }
    return null;
  }

  function isDirty(path: string): boolean {
    const doc = editors.docs.get(path);
    return doc !== undefined && doc.content !== doc.savedContent;
  }

  /** 탭·카드 닫기의 몸체 — holder 는 그룹 또는 탭의 카드 목록(loc.hostTabId). 카드가 있는 탭은 자신과 카드 중 확인이 필요한
   *  첫 것으로 확인을 띄우고, 확인 처리부가 다시 이 닫기를 부르면 다음으로 이어진다 (Save 뒤엔 깨끗하고 Don't Save 뒤엔
   *  버퍼가 없다). 탭을 닫으면 카드도 같이 닫힌다 (터미널 카드는 정리) */
  function closeIn(holder: TabHolder, loc: { groupId: number; tabId: string; hostTabId?: string }, force: boolean): void {
    if (!force) {
      const target = holder.tabs.find((t) => t.id === loc.tabId);
      if (!target) return;
      const path = [target, ...(target.kind === 'deck' ? target.cards.tabs : [])].map(needsConfirm).find((p) => p !== null) ?? null;
      if (path !== null) {
        void askClose({ ...loc }, path);
        return;
      }
    }
    const tab = takeFrom(holder, loc.tabId);
    if (!tab) return;
    for (const t of [tab, ...(tab.kind === 'deck' ? tab.cards.tabs : [])]) {
      if (t.kind === 'terminal') {
        // 복원 이력 없음 — 죽은 셸은 되살릴 수 없다. 훅이 PTY 를 정리한다 (removeAt 경유면 이미 없어 무해)
        terminalCloser?.(t.term);
      } else if (t === tab && loc.hostTabId === undefined && t.kind !== 'url' && t.kind !== 'settings' && t.kind !== 'downloads' && t.kind !== 'plugin' && t.kind !== 'deck') {
        // 카드는 이력에 없다 — 복원은 그룹의 탭으로만 (카드 없이 되살아난다). URL·설정 탭은 path 가 없어 이력 밖
        editors.recentlyClosed.push(t.kind === 'diff'
          ? { kind: t.kind, path: t.path, deleted: t.deleted, commit: t.commit, from: t.from, against: t.against }
          : { kind: t.kind, path: t.path });
        if (editors.recentlyClosed.length > RECENTLY_CLOSED_CAP) editors.recentlyClosed.shift();
      }
    }
    if (loc.hostTabId === undefined) collapseIfEmpty(loc.groupId);
  }

  /** 닫기 확인 뒤 같은 대상을 다시 닫는다 — force 없이: 카드가 있는 탭이면 다음 dirty 카드의 확인으로 이어지고, 낱개는
   *  방금 저장·폐기한 문서라 확인 없이 닫힌다 */
  function closeAgain(c: { groupId: number; tabId: string; hostTabId?: string }): void {
    if (c.hostTabId !== undefined) closeCard(c.groupId, c.hostTabId, c.tabId);
    else closeTab(c.groupId, c.tabId);
  }

  /** dirty 문서의 마지막 탭 닫기 확인 (VS Code Save / Don't Save / Cancel).
   *  Save 는 저장 성공 시에만 닫는다 (실패·충돌은 탭 유지, 충돌은 토스트가 이어받는다).
   *  Don't Save 는 버퍼·monaco 모델을 버려 다음 열기가 디스크를 읽게 한다. Cancel 은 탭·버퍼 유지.
   *  닫기는 force 없이 다시 부른다 — 카드가 있는 탭이면 다음 dirty 카드의 확인으로 이어지고, 낱개는 방금 저장·폐기한
   *  문서라 확인 없이 닫힌다 (ticket terminal-tab-panes) */
  async function askClose(loc: { groupId: number; tabId: string; hostTabId?: string }, path: string): Promise<void> {
    const choice = await confirm({
      message: `Do you want to save the changes you made to '${baseName(path)}'?`,
      detail: "Your changes will be lost if you don't save them.",
      confirmLabel: 'Save',
      secondaryLabel: "Don't Save",
    });
    if (choice === 'confirm') {
      if (await saveDoc(path)) closeAgain(loc);
    } else if (choice === 'secondary') {
      editors.docs.delete(path);
      editors.orphaned.delete(path);
      disposeModelsHook(path);
      closeAgain(loc);
    }
  }

  /** 마지막으로 닫은 탭 복원 (Ctrl+Shift+T) — 활성 그룹에 고정 탭으로 연다.
   *  열기 실패(삭제된 파일 등)는 openFile/openDiff 가 notify 한다 — 이력에서는 소모된다 */
  async function reopenClosedEditor(): Promise<void> {
    const entry = editors.recentlyClosed.pop();
    if (!entry) return;
    if (entry.kind === 'diff' && entry.against !== undefined) await openCompare(entry.against, entry.path);
    else if (entry.kind === 'diff') await openDiff(entry.path, { deleted: entry.deleted, commit: entry.commit, from: entry.from });
    else if (entry.kind === 'hex') openHex(entry.path);
    else if (entry.kind === 'preview') await openHtmlPreview(entry.path);
    else if (entry.kind === 'folder') openFolderTab(entry.path);
    else await openFile(entry.path);
  }

  /** 탭 드래그 드롭 — 다른 그룹의 index 위치로 이동(생략 시 끝), 같은 그룹이면 순서 변경.
   *  이동·재배열하면 preview 해제 (VS Code 동일) */
  function moveTabToGroup(fromGroupId: number, tabId: string, toGroupId: number, index?: number): void {
    const to = editors.groups.find((g) => g.id === toGroupId);
    if (!to) return;
    if (fromGroupId === toGroupId) {
      const from = to.tabs.findIndex((t) => t.id === tabId);
      if (from === -1) return;
      let insert = Math.min(index ?? to.tabs.length, to.tabs.length);
      const [tab] = to.tabs.splice(from, 1);
      // 자기 자신을 뺀 만큼 삽입 지점이 당겨진다
      if (from < insert) insert -= 1;
      tab.preview = false;
      to.tabs.splice(insert, 0, tab);
      activate(to, tab.id);
      editors.activeGroupId = toGroupId;
      return;
    }
    const tab = takeTab(fromGroupId, tabId);
    if (!tab) return;
    tab.preview = false;
    // 대상 그룹에 같은 탭이 이미 있으면 합류 — 원 그룹 것은 이미 뗐으니 활성화만 한다
    if (!to.tabs.some((t) => t.id === tab.id)) {
      to.tabs.splice(Math.min(index ?? to.tabs.length, to.tabs.length), 0, tab);
    }
    activate(to, tab.id);
    editors.activeGroupId = toGroupId;
    requestFocus();
    collapseIfEmpty(fromGroupId);
  }

  /** 탭 드래그 드롭 — refGroupId 의 상하좌우(side) 새 그룹으로 분리. 단일 탭 그룹의 자기 분리는
   *  [ (빈) | A ] — 원 그룹을 빈 채 남긴다 (빈 그룹을 만들려는 의도, editor-group-empty-lock) */
  function moveTabSplit(fromGroupId: number, tabId: string, refGroupId: number, side: SplitSide): void {
    const ref = editors.groups.find((g) => g.id === refGroupId);
    if (!ref) return;
    const selfSplit = fromGroupId === refGroupId && ref.tabs.length === 1;
    const tab = takeTab(fromGroupId, tabId);
    if (!tab) return;
    tab.preview = false;
    const group: EditorGroup = { id: nextGroupId++, tabs: [tab], activeTabId: tab.id, mru: [tab.id] };
    editors.groups.splice(editors.groups.indexOf(ref) + 1, 0, group);
    insertIntoLayout(refGroupId, group.id, side);
    editors.activeGroupId = group.id;
    requestFocus();
    if (!selfSplit) collapseIfEmpty(fromGroupId);
  }

  /** 활성 그룹 오른쪽에 빈 그룹을 만들고 포커스 (팔레트 View: Split Editor). 탭 복제가 아니다 —
   *  빈 그룹은 드롭·탐색기 열기의 대상이 된다 (editor-group-empty-lock, 2026-09-08) */
  function splitGroup(): void {
    const id = addGroupBeside(activeGroup().id, 'right');
    if (id !== null) editors.activeGroupId = id;
  }

  function updateContent(path: string, content: string): void {
    const doc = editors.docs.get(path);
    if (!doc) return;
    doc.content = content;
    // 덱 안의 card 도 — dirty 점은 card 바와 탭(덱의 card 중 하나라도)에 보인다
    for (const { holder } of holders()) {
      for (const t of holder.tabs) {
        // hex·preview 탭은 편집 표면이 아니다 — dirty 점을 받지 않는다. 비교 탭은 어느 쪽이든 미저장이면 dirty
        if (docPathsOf(t).includes(path) && (t.kind === 'file' || (t.kind === 'diff' && !t.commit))) {
          const dirty = docPathsOf(t).some(isDirty);
          t.dirty = dirty;
          if (dirty) t.preview = false;
        }
      }
    }
  }

  /** 문서의 줄 끝을 바꾼다 (statusbar 메뉴, ticket editor-eol-crlf) — 모델 편집이라 undo 되고, 저장해야 디스크에 쓰인다.
   *  같은 줄 끝을 골라도 버퍼를 모델 내용으로 맞춘다: 섞인 파일은 monaco 가 열 때 이미 통일했지만, 편집 전까지 버퍼는
   *  디스크 원문이라 저장할 것이 없다 */
  function changeEol(path: string, eol: Eol): void {
    const content = changeEolHook?.(editors, path, eol);
    if (content !== undefined) updateContent(path, content);
    // statusbar 클릭이 뺏어 간 포커스를 편집기로 — 바로 Ctrl+Z 로 되돌릴 수 있게 (VS Code 동일)
    requestFocus();
  }

  /** 들여쓰기 설정만 바꾼다 — 파일 내용은 그대로이고, 새로 넣는 들여쓰기와 탭 폭에 쓰인다 */
  function changeIndent(path: string, indent: Indent): void {
    changeIndentHook?.(editors, path, indent);
    requestFocus();
  }

  /** 외부 삭제 표시 토글 — watch 의 실존 재검증이 세우고, 재생성·저장 성공이 내린다 */
  function setOrphaned(path: string, on: boolean): void {
    if (on) editors.orphaned.add(path);
    else editors.orphaned.delete(path);
  }

  /**
   * rename 반영 — from(파일 또는 디렉토리) 아래의 열린 문서·탭 경로를 to 로 이관한다.
   * 내용·dirty·etag 유지 (rename 은 mtime·size 를 안 바꾸므로 etag 가 계속 유효하다).
   */
  /** 경로 키 상태 맵 전부 (문서 + 뷰어 상태) — rename 이관(remapPaths)·삭제 정리(closePathTabs)·
   *  창 이동 정리(takeTabForHandoff)가 같은 목록을 순회한다. 뷰 상태를 가진 뷰어가 늘면 여기에만
   *  추가한다. docs 는 restore 가 재할당하므로 매번 읽는다 */
  function pathMaps(): Map<string, unknown>[] {
    return [editors.docs, editors.imageView, editors.hex, editors.folderView, viewStates];
  }

  function remapPaths(from: string, to: string): void {
    const mapPath = (p: string) =>
      p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : null;
    for (const m of pathMaps()) {
      for (const [path, v] of [...m]) {
        const np = mapPath(path);
        if (np === null) continue;
        m.delete(path);
        m.set(np, v);
      }
    }
    disposeModelsHook(from);
    for (const { holder: g } of holders()) {
      for (const t of g.tabs) {
        if (t.kind === 'diff' && t.commit) continue; // 커밋 시점 경로 — 워킹트리 rename 을 따르지 않는다
        // 비교 탭은 어느 쪽이 옮겨져도 id·라벨을 다시 짓는다
        const na = t.kind === 'diff' && t.against !== undefined ? mapPath(t.against) : null;
        const mp = mapPath(t.path);
        if (mp === null && na === null) continue;
        const np = mp ?? t.path;
        const left = t.kind === 'diff' && t.against !== undefined ? na ?? t.against : null;
        const newId = left !== null ? compareTabId(left, np) : tabIdOf(t.kind, np);
        if (g.activeTabId === t.id) g.activeTabId = newId;
        const grp = editors.groups.find((x) => x === g);
        if (grp) renameMru(grp, t.id, newId); // 카드 목록에는 MRU 가 없다
        t.id = newId;
        t.path = np;
        if (t.kind === 'diff' && left !== null) {
          t.against = left;
          t.name = compareTabName(left, np);
        } else {
          t.name = t.kind === 'diff' ? `${baseName(np)} (${t.deleted ? 'Deleted' : 'Working Tree'})` : tabNameOf(t.kind, np);
        }
      }
    }
    refreshAllDeckTitles();
    if (editors.saveConflict !== null) {
      const np = mapPath(editors.saveConflict);
      if (np !== null) editors.saveConflict = np;
    }
    for (const p of [...editors.orphaned]) {
      const np = mapPath(p);
      if (np !== null) {
        editors.orphaned.delete(p);
        editors.orphaned.add(np);
      }
    }
  }

  /**
   * 앱 내 삭제 반영 — path(디렉토리면 하위 포함)의 탭을 모든 그룹에서 닫고 문서·모델을
   * 버린다. 외부 삭제(탭 유지, closeOnFileDelete=false)와 달리 앱 내 삭제는 닫는 것이
   * VS Code 동일 — dirty 경고는 삭제 confirm 이 겸한다.
   */
  function closePathTabs(path: string): void {
    const match = (p: string) => p === path || p.startsWith(`${path}/`);
    for (const { groupId, holder, hostTabId } of holders()) {
      for (const t of [...holder.tabs]) {
        // force — 삭제는 이미 confirm 을 거쳤다 (dirty 경고는 삭제 confirm 이 겸한다). 비교 탭은 어느 쪽이 지워져도 닫는다
        if (!docPathsOf(t).some(match)) continue;
        if (hostTabId !== undefined) closeCard(groupId, hostTabId, t.id, true);
        else closeTab(groupId, t.id, true);
      }
    }
    for (const m of pathMaps()) {
      for (const p of [...m.keys()]) if (match(p)) m.delete(p);
    }
    disposeModelsHook(path);
    if (editors.saveConflict !== null && match(editors.saveConflict)) editors.saveConflict = null;
    for (const p of [...editors.orphaned]) if (match(p)) editors.orphaned.delete(p);
  }

  /**
   * 외부(디스크) 변경 반영. 깨끗한 문서만 조용히 재로드한다 — dirty 는 안 건드리고
   * 충돌은 저장 시점 검사로 일원화한다 (VS Code 동일).
   */
  function reloadDocFromDisk(path: string, r: FileContent): void {
    // hex 바이트는 여기 r 로 못 만든다(텍스트/이미지 읽기) — 비워서 HexView 가 다시 읽게 한다
    editors.hex.delete(path);
    const doc = editors.docs.get(path);
    if (!doc || doc.content !== doc.savedContent) return;
    // 내용이 같아도(touch, 같은 내용 재저장) etag 는 갱신 — 다음 저장의 스퓨리어스 충돌 방지
    doc.etag = r.etag;
    // 외부 변경으로 열 수 없게(텍스트→이진·크기 초과) 되거나 반대로 돌아올 수 있다 —
    // 사유를 최신화하고, unopenable 쪽 내용은 '' 로 수렴시킨다 (안내 화면이 대신 뜬다)
    doc.unopenable = r.unopenable;
    // 이미지·PDF 문서 — content 는 '' 고정이라 base64 만 갱신하면 뷰어가 반응한다
    // (watch 가 이 경로를 encoding=base64 로 읽어 왔다는 전제. large 전이 시 비운다)
    if (readsBase64(path)) {
      doc.image = r.unopenable !== undefined ? undefined : r.content;
      return;
    }
    const content = r.unopenable !== undefined ? '' : r.content;
    if (doc.savedContent === content) return;
    doc.savedContent = content;
    applyExternalEditHook(path, content);
    // 모델 편집이 change 리스너로 이미 갱신했어도 무해(같은 값) — 모델이 없던 경우를 커버한다
    updateContent(path, content);
  }

  /** 미저장 문서 존재 여부 — 탭 닫힘(beforeunload) 안전망 판정용 */
  function hasDirtyDocs(): boolean {
    for (const doc of editors.docs.values()) {
      if (doc.content !== doc.savedContent) return true;
    }
    return false;
  }

  /** 문서 저장의 실체 — 활성 탭 저장(saveActive)과 닫기 확인 Save 가 공유한다.
   *  @returns 저장 완료 여부 — 실패·충돌·경합(rename)은 false */
  async function saveDoc(path: string): Promise<boolean> {
    const doc = editors.docs.get(path);
    if (!doc || doc.content === doc.savedContent) return true;
    // WHY: await 중 타이핑되면 doc.content 가 앞서간다 — 실제 쓴 내용만 saved 로 표시해야
    //      "저장됨으로 보이는 미저장 편집" 이 안 생긴다
    const content = doc.content;
    let r: WriteResult;
    try {
      r = await writeDoc(path, content, doc.etag);
    } catch (e) {
      notify('error', `Failed to save '${baseName(path)}': ${errText(e)}`);
      return false;
    }
    // WHY: 왕복 중 rename 되면(remapPaths 가 docs 키를 옮긴다) 이 결과는 옛 경로 것이다 —
    //      saved 로 표시하면 새 경로의 더티를 잃는다. 버리면 다음 저장이 새 경로로 다시 쓴다.
    if (editors.docs.get(path) !== doc) return false;
    if (r.conflict) {
      editors.saveConflict = path;
      return false;
    }
    doc.etag = r.etag;
    doc.savedContent = content;
    updateContent(path, doc.content);
    // orphan 저장 = 부활 (데몬 writeFile 은 대상 부재 시 그냥 쓴다) — 표시 즉시 해제
    editors.orphaned.delete(path);
    for (const fn of savedHooks) {
      try {
        fn(path);
      } catch (e) {
        console.warn(`저장 훅 실패: ${errText(e)}`);
      }
    }
    return true;
  }

  async function saveActive(): Promise<void> {
    // diff 탭의 modified 쪽 편집도 같은 문서이므로 kind 와 무관하게 저장한다. 덱이면 보이는 card.
    // 비교 탭은 커서가 있는 쪽 (VS Code 동일)
    const tab = activeLeaf();
    if (!tab) return;
    await saveDoc(tab.kind === 'diff' && tab.against !== undefined && editors.diffOriginalFocused ? tab.against : tab.path);
  }

  /** 충돌 토스트의 Overwrite — etag 없이 다시 써서 디스크를 내 버퍼로 덮는다 */
  async function overwriteConflict(): Promise<void> {
    const path = editors.saveConflict;
    const doc = path ? editors.docs.get(path) : null;
    if (!path || !doc) {
      editors.saveConflict = null;
      return;
    }
    const content = doc.content;
    try {
      const r = await writeDoc(path, content);
      if (r.etag === undefined) return; // etag 생략 시 conflict 는 안 온다 — 타입 좁히기용
      doc.etag = r.etag;
      doc.savedContent = content;
      // WHY: await 중 타이핑되면 doc.content 가 앞서 있다 — 스냅샷을 넘기면 버퍼가 되감긴다
      updateContent(path, doc.content);
      editors.saveConflict = null;
      editors.orphaned.delete(path);
    } catch (e) {
      // 충돌 토스트는 남겨 재시도할 수 있게 둔다
      notify('error', `Failed to save '${baseName(path)}': ${errText(e)}`);
    }
  }

  /** 충돌 토스트의 Revert — 버퍼를 버리고 디스크 내용으로 강제 재로드한다 (dirty 무관) */
  async function revertConflict(): Promise<void> {
    const path = editors.saveConflict;
    const doc = path ? editors.docs.get(path) : null;
    if (!path || !doc) {
      editors.saveConflict = null;
      return;
    }
    try {
      const r = await readDoc(path);
      if (r.unopenable !== undefined) {
        // 디스크가 이진·크기 초과로 바뀐 경우 — 텍스트로 되돌릴 내용이 없다.
        // 토스트는 남긴다 — Overwrite 로 내 버퍼를 살리는 길이 남는다
        notify('error', `Failed to revert '${baseName(path)}': file is binary or too large`);
        return;
      }
      const { content, etag } = r;
      doc.etag = etag;
      doc.savedContent = content;
      applyExternalEditHook(path, content);
      updateContent(path, content);
      editors.saveConflict = null;
      editors.orphaned.delete(path); // 읽혔다 = 디스크에 있다
    } catch (e) {
      // 충돌 토스트는 남긴다 — Overwrite 로 되살리는 길이 남는다
      notify('error', `Failed to revert '${baseName(path)}': ${errText(e)}`);
    }
  }

  /** 세션 통째 창 이동용 스냅샷 — JSON 왕복 가능한 평범한 객체만 (Map 은 엔트리로) */
  function snapshot(): EditorsSnapshot {
    return {
      groups: JSON.parse(JSON.stringify(editors.groups)) as EditorGroup[],
      layout: JSON.parse(JSON.stringify(editors.layout)) as LayoutNode,
      activeGroupId: editors.activeGroupId,
      nextGroupId,
      docs: [...editors.docs].map(([p, d]) => [p, { ...d }]),
    };
  }

  /** 스냅샷을 이 세션에 덮어쓴다 — 새 창의 빈 세션에 쓰는 것이 전제 (기존 탭은 버린다).
   *  monaco 모델은 doc 스냅샷에서 다시 만들어진다 (세션 전환과 같은 경로) */
  function restore(s: EditorsSnapshot): void {
    // 터미널 탭은 걷어낸다 — 인스턴스 id 가 창마다 달라 adoptTerminals 가 새 탭으로 다시 연다.
    // 그 때문에 비게 된 그룹만 접는다 — 원래 빈 그룹(사용자가 만든 것)은 배치의 일부라 남긴다
    const emptied: number[] = [];
    // 저장본에 남는 덱 id(터미널 없는 덱) 너머로 먼저 올린다 — 옛 탭을 덱으로 올리며 뽑는 id 가 뒤 그룹의 덱 id 와 겹치지 않게
    for (const g of s.groups) for (const t of g.tabs) if (t.kind === 'deck') nextDeckId = Math.max(nextDeckId, Number(t.id.slice('deck:'.length)) + 1 || nextDeckId);
    // .slview 덱의 card 는 싣고 온 것을 버린다 — model/slview 가 구성 파일에서 다시 세운다 (터미널은 새로 뜬다)
    for (const g of s.groups) for (const t of g.tabs) if (t.kind === 'deck' && t.slview !== undefined) t.cards = { tabs: [], activeTabId: null };
    for (const g of s.groups) {
      // 옛 저장본·옛 창의 "보통 탭 + 붙은 카드" (deck-unify-all-tabs 전) — 터미널 카드를 걷은 뒤 남은 카드가 있으면 덱 탭으로 올린다.
      // 터미널 카드는 host(옛 탭 id) 좌표로 돌아와 hostOf 의 card id 대조로 그 덱을 찾는다
      g.tabs = g.tabs.map((t) => {
        const n = legacyCards(t);
        if (n !== t) {
          if (g.activeTabId === t.id) g.activeTabId = n.id;
          g.mru = g.mru?.map((id) => (id === t.id ? n.id : id));
        }
        return n;
      });
      const n = g.tabs.length;
      // 덱 탭도 — 카드(터미널)가 다시 열며 덱을 새로 만든다. 터미널 카드가 하나도 없는 덱(플러그인 카드만, ticket plugin-views)은
      // 되돌릴 터미널이 없어 그대로 둔다 (id 가 새 덱과 겹치지 않게 nextDeckId 를 올린다)
      g.tabs = g.tabs.filter((t) => t.kind !== 'terminal' && !(t.kind === 'deck' && deckHasTerminal(t)));
      for (const t of g.tabs) if (t.kind === 'deck') nextDeckId = Math.max(nextDeckId, Number(t.id.slice('deck:'.length)) + 1 || nextDeckId);
      if (n > 0 && g.tabs.length === 0) emptied.push(g.id);
      if (g.activeTabId !== null && !g.tabs.some((t) => t.id === g.activeTabId)) g.activeTabId = g.tabs[0]?.id ?? null;
      // MRU 도 터미널·없는 id 를 걷어내고 활성 탭이 맨 앞이 되게 맞춘다 (옛 저장본은 mru 가 없다)
      g.mru = (g.mru ?? []).filter((id) => g.tabs.some((t) => t.id === id));
      activate(g, g.activeTabId);
    }
    editors.groups = s.groups;
    editors.layout = s.layout;
    editors.activeGroupId = s.activeGroupId;
    nextGroupId = Math.max(nextGroupId, s.nextGroupId);
    editors.docs = new Map(s.docs);
    editors.orphaned.clear();
    requestFocus();
    for (const id of emptied) collapseIfEmpty(id);
  }

  /** 옛 형식의 "카드가 붙은 보통 탭"(deck-unify-all-tabs 전 저장본·핸드오프)을 지금 모양으로 — 터미널 카드는 걷고(호출측이 host 좌표로
   *  되돌린다) 남은 카드가 있으면 탭 자신을 첫 card 로 한 multi 덱 탭. 덱 탭·카드 없는 탭은 그대로 */
  function legacyCards(t: Tab): Tab {
    const old = (t as { cards?: CardSet }).cards;
    if (t.kind === 'deck' || !old) return t;
    const rest = old.tabs.filter((c) => c.kind !== 'terminal');
    delete (t as { cards?: CardSet }).cards;
    if (rest.length === 0 || t.kind === 'settings' || t.kind === 'downloads') return t;
    const { deckName, unlinked, cardBar, ...card } = t;
    const active = old.activeTabId !== null && rest.some((c) => c.id === old.activeTabId) ? old.activeTabId : card.id;
    const deck: DeckTab = {
      kind: 'deck', id: `deck:${nextDeckId++}`, path: '', name: '', dirty: false, preview: false, deckName: deckName ?? null,
      cards: { tabs: [card as Card, ...rest], activeTabId: active }, multi: true, ...(cardBar !== undefined ? { cardBar } : {}),
    };
    refreshDeckTitle(deck);
    return deck;
  }

  /** 워크스페이스 상태 복원의 문서 채우기 (ticket workspace-state-restore) — restore 로 세운 껍데기 탭
   *  중 문서가 필요한 것(file·preview·삭제 아닌 diff)을 활성 탭부터 읽는다. 탭마다 loadingTabs 로 진행선을
   *  올리고, 읽기 실패(사라진 파일 등)한 탭은 걷어낸다. 반환은 걷어낸 탭 이름 — 호출측이 알림 한 줄로 합친다.
   *  hex·folder 탭은 뷰가 스스로 읽고, 이미 문서가 있는 경로는 건너뛴다 */
  async function hydrate(): Promise<string[]> {
    const order: { groupId: number; path: string }[] = [];
    const push = (groupId: number, t: Tab) => {
      if (t.kind !== 'file' && t.kind !== 'preview' && !(t.kind === 'diff' && !t.deleted && !t.commit)) return;
      // 비교 탭은 양쪽 문서를 읽는다 — 어느 쪽이든 읽기에 실패하면 탭을 걷는다
      for (const path of docPathsOf(t)) {
        if (editors.docs.has(path) || order.some((o) => o.path === path)) continue;
        order.push({ groupId, path });
      }
    };
    const act = activeGroup();
    for (const g of [act, ...editors.groups.filter((g) => g !== act)]) {
      const a = g.tabs.find((t) => t.id === g.activeTabId);
      const c = a?.kind === 'deck' ? a.cards.tabs.find((t) => t.id === a.cards.activeTabId) : undefined;
      if (c) push(g.id, c);
      else if (a) push(g.id, a);
    }
    for (const { groupId, holder } of holders()) for (const t of holder.tabs) push(groupId, t);
    const failed: string[] = [];
    // 순차 읽기 — 활성 탭이 먼저 채워지고, 원격에서 탭 수만큼 동시 요청을 쏟지 않는다
    for (const { path } of order) {
      const ids = holders().flatMap(({ holder }) => holder.tabs.filter((t) => docPathsOf(t).includes(path)).map((t) => t.id));
      for (const id of ids) editors.loadingTabs.add(id);
      try {
        await ensureDoc(path);
      } catch {
        failed.push(baseName(path));
        for (const { groupId, holder, hostTabId } of holders()) {
          for (const t of [...holder.tabs]) {
            if (docPathsOf(t).includes(path) && takeFrom(holder, t.id) && hostTabId === undefined) collapseIfEmpty(groupId);
          }
        }
        for (const g of editors.groups) for (const t of [...g.tabs]) if (t.kind === 'deck' && t.cards.tabs.length === 0 && t.slview === undefined) closeTab(g.id, t.id, true);
        refreshAllDeckTitles();
        viewStates.delete(path);
      } finally {
        for (const id of ids) editors.loadingTabs.delete(id);
      }
    }
    return failed;
  }

  /** 탭 하나를 다른 창으로 보내기 위해 뗀다 — 닫기 확인·최근 닫은 탭 이력을 거치지 않는다
   *  (닫는 게 아니라 옮기는 것). 같은 문서를 보는 마지막 탭이면 버퍼·monaco 모델도 여기서
   *  버린다 (다음 열기는 디스크에서). 빠진 그룹은 접는다 */
  function takeTabForHandoff(groupId: number, tabId: string): TabHandoff | null {
    const tab = takeTab(groupId, tabId);
    if (!tab) return null;
    // 마지막 참조였던 문서의 버퍼·뷰 상태·monaco 모델을 버린다 (다음 열기는 디스크에서) — 탭은 이미 뗐다
    const releaseDoc = (path: string) => {
      const refs = holders().reduce((n, { holder }) => n + holder.tabs.filter((t) => docPathsOf(t).includes(path)).length, 0);
      if (refs > 0) return;
      for (const m of pathMaps()) m.delete(path);
      editors.orphaned.delete(path);
      disposeModelsHook(path);
    };
    // 카드들의 문서를 함께 싣는다. 터미널 카드는 그대로 둔 채 넘긴다 — sessions 가 PTY 스냅샷으로 바꿔 싣는다
    const docs: [string, Doc][] = [];
    // 비교 탭(탭 자신이든 카드든)의 왼쪽 문서도 여기에 싣는다 — 탭 자신의 path 문서는 doc 으로 간다
    const carried = [
      ...(tab.kind === 'deck' ? tab.cards.tabs.filter((c) => c.kind !== 'terminal').flatMap(docPathsOf) : []),
      ...(tab.kind === 'diff' && tab.against !== undefined ? [tab.against] : []),
    ];
    for (const path of carried) {
      const d = editors.docs.get(path);
      if (d && !docs.some(([p]) => p === path)) docs.push([path, { ...d }]);
      releaseDoc(path);
    }
    const extra = docs.length ? { docs } : {};
    if (tab.kind === 'terminal' || tab.kind === 'deck' || tab.kind === 'url' || tab.kind === 'settings' || tab.kind === 'downloads' || tab.kind === 'plugin') {
      // 문서가 없다 — 탭만 뗀다. PTY 스냅샷·해제는 호출측(sessions)이 terminals 로 한다 (덱은 카드 스냅샷으로). URL 탭은 url 만 실린다
      collapseIfEmpty(groupId);
      return { tab, doc: null, ...extra };
    }
    const doc = editors.docs.get(tab.path);
    releaseDoc(tab.path);
    collapseIfEmpty(groupId);
    return { tab: { ...tab, preview: false }, doc: doc ? { ...doc } : null, ...extra };
  }

  /** 다른 창에서 넘어온 탭을 받는다 — 문서 버퍼가 없던(로드 전) 탭은 디스크에서 연다.
   *  이 세션이 같은 문서를 이미 열고 있으면 이쪽 버퍼를 유지한다 (같은 root 라 같은 파일 —
   *  두 버퍼 중 하나는 잃는데, 받는 쪽이 보고 있던 것을 지킨다). 같은 탭이 이미 있으면 활성화만 */
  function acceptTab(h: TabHandoff, groupId?: number, index?: number): void {
    if (h.tab.kind === 'terminal') return; // 터미널은 adoptTerminals 가 새 인스턴스로 다시 연다
    const group = (groupId !== undefined ? editors.groups.find((g) => g.id === groupId) : undefined) ?? activeGroup();
    // 카드 문서는 이쪽에 없는 것만 받는다 (있으면 이쪽 버퍼 유지). 카드 자체는 탭을 붙인 뒤 attachCards 로 — 터미널 카드는
    // 걷어내고 adoptTerminals 가 host 탭 id 로 되돌린다
    for (const [p, d] of h.docs ?? []) if (!editors.docs.has(p)) editors.docs.set(p, d);
    if (h.tab.kind === 'deck') {
      // 터미널 card 가 없는 덱 — 이 창의 id 로 다시 세운다 (터미널이 있는 덱은 호출측이 터미널 스냅샷으로 보낸다)
      const deck: DeckTab = { ...h.tab, id: `deck:${nextDeckId++}`, cards: { tabs: [], activeTabId: null } };
      group.tabs.splice(Math.min(index ?? openIndex(group), group.tabs.length), 0, deck);
      attachCards(deck.id, { ...h.tab.cards, tabs: h.tab.cards.tabs.filter((c) => c.kind !== 'terminal') }, group.id);
      if (deck.cards.tabs.length === 0) {
        closeTab(group.id, deck.id, true);
        return;
      }
      activate(group, deck.id);
      editors.activeGroupId = group.id;
      requestFocus();
      return;
    }
    const legacy = legacyCards(h.tab);
    if (legacy.kind === 'deck') return acceptTab({ ...h, tab: legacy }, groupId, index);
    if (legacy.kind === 'terminal') return;
    const src = legacy;
    if (src.kind === 'diff' && src.against !== undefined && !editors.docs.has(src.against)) {
      // 왼쪽 문서가 실려 오지 않았다 (핸드오프 전 로드 중이었다) — 처음부터 다시 연다
      void openCompare(src.against, src.path);
      return;
    }
    if (editors.docs.has(src.path) && h.doc && h.doc.content !== h.doc.savedContent) {
      // 넘어온 쪽이 미저장인데 이쪽 버퍼를 지킨다 — 조용히 버리지 않고 알린다
      notify('warning', `Unsaved changes of '${baseName(src.path)}' from the other window were discarded (already open here)`);
    }
    // hex·folder·url·settings 탭은 문서가 필요 없다 — 바이트·나열·페이지·폼은 받는 쪽 뷰가 다시 읽는다
    if (!editors.docs.has(src.path) && src.kind !== 'hex' && src.kind !== 'folder' && src.kind !== 'url' && src.kind !== 'settings' && src.kind !== 'downloads' && src.kind !== 'plugin') {
      if (!h.doc) {
        void (src.kind === 'diff' ? openDiff(src.path, { deleted: src.deleted, commit: src.commit, from: src.from })
          : src.kind === 'preview' ? openHtmlPreview(src.path)
            : openFile(src.path, { groupId: group.id }));
        return;
      }
      editors.docs.set(src.path, h.doc);
    }
    const doc = editors.docs.get(src.path);
    const editable = src.kind === 'file' || (src.kind === 'diff' && !src.commit);
    const tab: Tab = { ...src, dirty: editable && doc !== undefined && docPathsOf(src).some(isDirty), preview: false };
    if (!group.tabs.some((t) => t.id === tab.id)) {
      group.tabs.splice(Math.min(index ?? openIndex(group), group.tabs.length), 0, tab);
    }
    activate(group, tab.id);
    editors.activeGroupId = group.id;
    requestFocus();
  }

  return {
    editors, requestFocus, activeGroup, openTarget, activeTab, openFile, openFileAt, openDiff, openCompare, openHex, openUrl, navigateUrlTab, setUrlTabTitle, openBrowser, setUrlTabProxy, openSettings, openDownloads, ensureHex, loadHexChunk, openHtmlPreview, toggleHtmlPreview, swapCompare, setActiveTab, pinTab,
    openFolderTab, openFolderTabSplit, navigateFolderTab, addGroupBeside, setFolderStyle, setFolderSort,
    openFileSplit, closeTab,
    reopenClosedEditor, moveTabToGroup, moveTabSplit,
    splitGroup, closeEmptyGroup, toggleGroupLock, setGroupOpenPriority, updateContent, changeEol, setOrphaned, remapPaths, closePathTabs,
    reloadDocFromDisk, hasDirtyDocs, saveActive, overwriteConflict, revertConflict, changeIndent,
    snapshot, restore, hydrate, takeTabForHandoff, acceptTab,
    openTerminalTab, closeTerminalTabs, setTerminalCloser, renameTerminalTab, setDeckName, focusTerminalTab, setRemoteOpener, setOtherWindows, cardsHere, otherCards, showOther,
    addCard, attachCards, setActiveCard, moveCards, closeCard, swapCard, pathCard, activeLeaf, openCardInDeck, openLinked, insertTab, openDeckTab, hostOf, refreshDeckTitle, toggleCardBar,
    renameDeck, renameCard, applyDeckMeta, locate, openCardsDeck, onCardEvent, onDocSaved, ensureDoc,
  };
}

/** 분할 경계 드래그 — 경계(boundary) 앞뒤 자식의 비율만 재분배한다 (둘의 합 보존).
 *  startSizes 는 드래그 시작 스냅샷, deltaPx 는 시작점 기준 누적 (Sash 계약과 동일) */
export function resizeSplit(
  branch: LayoutBranch, boundary: number, startSizes: number[],
  deltaPx: number, totalPx: number, minPx: number,
): void {
  const a = boundary - 1;
  const b = boundary;
  const sum = startSizes.reduce((x, y) => x + y, 0);
  const frac = (deltaPx / totalPx) * sum;
  const minFrac = (minPx / totalPx) * sum;
  const pair = startSizes[a] + startSizes[b];
  const next = Math.min(pair - minFrac, Math.max(minFrac, startSizes[a] + frac));
  branch.sizes = startSizes.map((s, i) => (i === a ? next : i === b ? pair - next : s));
}

// ---- 활성 세션 전달 shim — UI·커맨드는 종전 이름 그대로 활성 세션에 작용한다

export const editors = viewOf(() => ctx().editors.editors);
export const activeGroup = (): EditorGroup => ctx().editors.activeGroup();
export const openTarget = (): EditorGroup => ctx().editors.openTarget();
export const activeTab = (): Tab | null => ctx().editors.activeTab();
export const openFile = (
  path: string, opts?: { preview?: boolean; groupId?: number; focus?: boolean; source?: boolean },
): Promise<boolean> => ctx().editors.openFile(path, opts);
export const openFileAt = (path: string, line: number): Promise<void> =>
  ctx().editors.openFileAt(path, line);
export const openDiff = (path: string, opts?: { deleted?: boolean }): Promise<void> =>
  ctx().editors.openDiff(path, opts);
export const openCompare = (left: string, right: string): Promise<void> => ctx().editors.openCompare(left, right);
export const openHex = (path: string): void => ctx().editors.openHex(path);
export const openUrl = (url?: string, opts?: { proxy?: boolean; app?: string }): void => ctx().editors.openUrl(url, opts);

// ---- URL 탭 로딩 진단 (ticket url-tab-slow-first-load, 임시) — 탭 열기→마운트→항해→프레임 load 의 경과와 같은 URL 의
//      fetch 왕복을 한 줄씩 남긴다 (프레임 밖 fetch 가 빠르면 프레임 생성 비용, 같이 느리면 네트워크·프록시 쪽).
//      팔레트 'Developer: Copy URL Tab Diagnostics' 가 클립보드로 복사한다. 원인이 확정되면 지운다
export const urlDiag: string[] = [];
const urlOpenedAt = new Map<string, number>();
export function markUrlTabOpen(tabId: string): void {
  urlOpenedAt.set(tabId, performance.now());
}
export function pushUrlDiag(tabId: string, line: string): void {
  const t0 = urlOpenedAt.get(tabId);
  const rel = t0 === undefined ? '?' : `+${Math.round(performance.now() - t0)}ms`;
  const s = `${new Date().toISOString().slice(11, 23)} ${tabId} ${rel} ${line}`;
  urlDiag.push(s);
  if (urlDiag.length > 100) urlDiag.shift();
  console.log('[url]', s);
}
export const openSettings = (page?: SettingsPage): void => ctx().editors.openSettings(page);
export const openDownloads = (): void => ctx().editors.openDownloads();
export const navigateUrlTab = (tabId: string, url: string): void => ctx().editors.navigateUrlTab(tabId, url);
export const setUrlTabProxy = (tabId: string, on: boolean): void => ctx().editors.setUrlTabProxy(tabId, on);
export const setUrlTabTitle = (tabId: string, title: string): void => ctx().editors.setUrlTabTitle(tabId, title);
export const openBrowser = (proxy: boolean): void => ctx().editors.openBrowser(proxy);
export const openFolderTab = (path: string, opts: { groupId?: number; index?: number } = {}): void => ctx().editors.openFolderTab(path, opts);
export const addGroupBeside = (refGroupId: number, side: SplitSide): number | null => ctx().editors.addGroupBeside(refGroupId, side);
export const openFolderTabSplit = (path: string, refGroupId: number, side: SplitSide): void =>
  ctx().editors.openFolderTabSplit(path, refGroupId, side);
export const navigateFolderTab = (groupId: number, tabId: string, path: string, opts: { via?: 'back' | 'forward' } = {}): void =>
  ctx().editors.navigateFolderTab(groupId, tabId, path, opts);
export const setFolderStyle = (groupId: number, tabId: string, style: FolderStyle): void =>
  ctx().editors.setFolderStyle(groupId, tabId, style);
export const setFolderSort = (groupId: number, tabId: string, key: FolderSortKey): void =>
  ctx().editors.setFolderSort(groupId, tabId, key);
export const ensureHex = (path: string): Promise<void> => ctx().editors.ensureHex(path);
export const loadHexChunk = (path: string, idx: number): Promise<void> => ctx().editors.loadHexChunk(path, idx);
export const toggleHtmlPreview = (groupId: number, tabId: string): void => ctx().editors.toggleHtmlPreview(groupId, tabId);
export const swapCompare = (groupId: number, tabId: string): void => ctx().editors.swapCompare(groupId, tabId);
export const setActiveTab = (groupId: number, tabId: string): void =>
  ctx().editors.setActiveTab(groupId, tabId);
export const pinTab = (groupId: number, tabId: string): void => ctx().editors.pinTab(groupId, tabId);
export const openFileSplit = (path: string, refGroupId: number, side: SplitSide): Promise<void> =>
  ctx().editors.openFileSplit(path, refGroupId, side);
export const closeTab = (groupId: number, tabId: string, force = false): void =>
  ctx().editors.closeTab(groupId, tabId, force);
export const reopenClosedEditor = (): Promise<void> => ctx().editors.reopenClosedEditor();
export const moveTabToGroup = (fromGroupId: number, tabId: string, toGroupId: number, index?: number): void =>
  ctx().editors.moveTabToGroup(fromGroupId, tabId, toGroupId, index);
export const moveTabSplit = (fromGroupId: number, tabId: string, refGroupId: number, side: SplitSide): void =>
  ctx().editors.moveTabSplit(fromGroupId, tabId, refGroupId, side);
export const splitGroup = (): void => ctx().editors.splitGroup();
// 카드 (ticket terminal-tab-panes) — 팔레트·CardList 용
export const addCard = (hostTabId: string, card: Card, opts?: { groupId?: number; index?: number }): boolean =>
  ctx().editors.addCard(hostTabId, card, opts);
export const attachCards = (hostTabId: string, cards: CardSet, groupId?: number): boolean => ctx().editors.attachCards(hostTabId, cards, groupId);
export const openCardInDeck = (card: Card, deck?: string): void => ctx().editors.openCardInDeck(card, deck);
export const insertTab = (tab: Tab): void => ctx().editors.insertTab(tab);
export const setActiveCard = (groupId: number, hostTabId: string, cardId: string | null): void =>
  ctx().editors.setActiveCard(groupId, hostTabId, cardId);
export const moveCards = (
  groupId: number, hostTabId: string, cardIds: string[], target: { id: string; after: boolean } | null,
  to?: { groupId: number; hostTabId: string } | { groupId: number; index: number },
): void =>
  ctx().editors.moveCards(groupId, hostTabId, cardIds, target, to);
export const closeCard = (groupId: number, hostTabId: string, cardId: string, force = false): void =>
  ctx().editors.closeCard(groupId, hostTabId, cardId, force);
export const activeLeaf = (): Tab | null => ctx().editors.activeLeaf();
export const toggleCardBar = (groupId: number, tabId: string): void => ctx().editors.toggleCardBar(groupId, tabId);
export const closeEmptyGroup = (groupId: number): void => ctx().editors.closeEmptyGroup(groupId);
export const toggleGroupLock = (groupId: number): void => ctx().editors.toggleGroupLock(groupId);
export const setGroupOpenPriority = (groupId: number, priority: OpenPriority | undefined): void => ctx().editors.setGroupOpenPriority(groupId, priority);
export const updateContent = (path: string, content: string): void =>
  ctx().editors.updateContent(path, content);
export const changeEol = (path: string, eol: Eol): void => ctx().editors.changeEol(path, eol);
export const setOrphaned = (path: string, on: boolean): void => ctx().editors.setOrphaned(path, on);
export const remapPaths = (from: string, to: string): void => ctx().editors.remapPaths(from, to);
export const closePathTabs = (path: string): void => ctx().editors.closePathTabs(path);
export const reloadDocFromDisk = (path: string, r: FileContent): void =>
  ctx().editors.reloadDocFromDisk(path, r);
export const hasDirtyDocs = (): boolean => ctx().editors.hasDirtyDocs();
export const saveActive = (): Promise<void> => ctx().editors.saveActive();
export const overwriteConflict = (): Promise<void> => ctx().editors.overwriteConflict();
export const revertConflict = (): Promise<void> => ctx().editors.revertConflict();
export const changeIndent = (path: string, indent: Indent): void => ctx().editors.changeIndent(path, indent);
