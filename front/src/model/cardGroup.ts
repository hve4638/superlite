// card 그룹 경로와 묶음 (ticket card-group-anonymous-nested, 사용자 결정 2026-11-30, 와이어 v62) — import 없는 순수 모듈 (Node 테스트가 바로 읽는다).
//
// 그룹은 card 의 속성인 경로다: 이름 단계를 `/` 로 이은 문자열 (`BACKEND`, `BACKEND/REVIEW`). 저장값은 늘 덱 맨 위에서부터의 경로이고,
// 그룹을 적는 자리(sl group·sl card new --group·views.open group)는 요청한 card 기준의 상대 표기(`.` `..` `./X` `../X`)도 받는다.
// 묶음은 그룹이 아니다: card 의 owner(주인 card)로 정해지는 위아래 관계 — 아래 card 가 없으면 아무것도 아니고, 있으면 주인을 맨 위로 한
// 묶음으로 그린다. 아래 card 는 늘 주인과 같은 그룹이다 (보관소가 지킨다).

/** 그룹 경로의 단계들 — 그룹 없음(null)은 빈 배열 */
export function groupSegs(group: string | null): string[] {
  return group === null || group === '' ? [] : group.split('/');
}

/** 한 단계 위 그룹 — 맨 위 단계의 위는 그룹 없음 */
export function parentGroup(group: string | null): string | null {
  const segs = groupSegs(group);
  return segs.length <= 1 ? null : segs.slice(0, -1).join('/');
}

/** group 이 path 그룹이거나 그 안쪽 그룹인가 */
export function inGroup(group: string | null, path: string): boolean {
  return group !== null && (group === path || group.startsWith(`${path}/`));
}

/** 그룹 이름 한 단계의 규칙 — 어기면 사유, 맞으면 null. `/` 는 단계 구분이고 `.` `..` 은 상대 표기라 이름이 될 수 없다 */
export function groupNameError(name: string): string | null {
  if (name.trim() === '') return 'A group name must be provided.';
  if (name !== name.trim()) return 'A group name cannot start or end with a space.';
  if (name.includes('/')) return 'A group name cannot contain "/".';
  if (name === '.' || name === '..') return 'A group name cannot be "." or "..".';
  return null;
}

/** 적힌 그룹 표기를 저장할 경로로 — `.`·`..` 로 시작하면 base(요청한 card 의 그룹) 기준, 아니면 덱 맨 위 기준. 맨 위를 넘는 `..` 과
 *  남는 단계가 없는 결과는 그룹 없음(null). 이름 규칙을 어긴 단계는 throw */
export function resolveGroup(spec: string, base: string | null): string | null {
  const parts = spec.split('/');
  const relative = parts[0] === '.' || parts[0] === '..';
  const out = relative ? groupSegs(base) : [];
  for (const [i, p] of parts.entries()) {
    if (relative && p === '.') continue;
    if (relative && p === '..') {
      out.pop();
      continue;
    }
    // 끝의 `/` 하나는 봐준다 (`BACKEND/`)
    if (p === '' && i === parts.length - 1 && i > 0) continue;
    const bad = groupNameError(p);
    if (bad !== null) throw new Error(`"${spec}": ${bad}`);
    out.push(p);
  }
  return out.length === 0 ? null : out.join('/');
}

/** 묶음 하나 — card 와 그 아래 card 들 (다시 묶음). size 는 자신을 포함한 card 수 */
export interface Bundle<T> {
  card: T;
  kids: Bundle<T>[];
  size: number;
}
/** 이름 있는 그룹 하나 — 바로 든 묶음들과 안쪽 그룹들. size 는 안쪽까지의 card 수 */
export interface GroupNode<T> {
  path: string;
  name: string;
  items: Bundle<T>[];
  groups: GroupNode<T>[];
  size: number;
}
export interface CardTree<T> {
  items: Bundle<T>[];
  groups: GroupNode<T>[];
}

/** 덱의 card 들(덱 순서)을 그릴 나무로 — 구역(그룹 하나·그룹 밖)마다 바로 든 card 가 앞(고정된 것 먼저), 그 뒤 안쪽 그룹들(첫 구성원이
 *  나온 순서). 주인이 있는 card 는 주인의 묶음 안에 서고(그룹도 주인을 따른다), 묶음 안에서도 고정된 것이 먼저다. ownerOf 는 같은 목록
 *  안의 주인만 돌려준다 (다른 덱의 주인은 없는 것으로) */
export function cardTree<T>(cards: T[], groupOf: (c: T) => string | null, ownerOf: (c: T) => T | undefined, pinned: (c: T) => boolean): CardTree<T> {
  const inList = new Set(cards);
  const owner = new Map<T, T>();
  for (const c of cards) {
    const o = ownerOf(c);
    if (o === undefined || o === c || !inList.has(o)) continue;
    // 순환은 보관소가 막지만 그리는 쪽이 멈추면 안 된다 — 위로 올라가다 자신을 만나면 주인 없는 것으로
    let up: T | undefined = o;
    const seen = new Set<T>([c]);
    while (up !== undefined && !seen.has(up)) {
      seen.add(up);
      up = owner.get(up);
    }
    if (up === undefined) owner.set(c, o);
  }
  const kidsOf = new Map<T, T[]>();
  for (const c of cards) {
    const o = owner.get(c);
    if (o !== undefined) kidsOf.set(o, [...(kidsOf.get(o) ?? []), c]);
  }
  const pinFirst = (xs: T[]): T[] => [...xs.filter(pinned), ...xs.filter((x) => !pinned(x))];
  const bundle = (c: T): Bundle<T> => {
    const kids = pinFirst(kidsOf.get(c) ?? []).map(bundle);
    return { card: c, kids, size: 1 + kids.reduce((n, k) => n + k.size, 0) };
  };
  const root: GroupNode<T> = { path: '', name: '', items: [], groups: [], size: 0 };
  const tops = new Map<GroupNode<T>, T[]>([[root, []]]);
  for (const c of cards) {
    if (owner.has(c)) continue;
    let node = root;
    let path = '';
    for (const seg of groupSegs(groupOf(c))) {
      path = path === '' ? seg : `${path}/${seg}`;
      let next = node.groups.find((g) => g.name === seg);
      if (next === undefined) {
        next = { path, name: seg, items: [], groups: [], size: 0 };
        node.groups.push(next);
        tops.set(next, []);
      }
      node = next;
    }
    tops.get(node)!.push(c);
  }
  const fill = (node: GroupNode<T>): number => {
    node.items = pinFirst(tops.get(node)!).map(bundle);
    node.size = node.items.reduce((n, b) => n + b.size, 0) + node.groups.reduce((n, g) => n + fill(g), 0);
    return node.size;
  };
  fill(root);
  return { items: root.items, groups: root.groups };
}
