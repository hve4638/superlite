import { computed, type ComputedRef } from 'vue';

/** 목록을 처음 본 순서대로 돌려준다 — 이미 있던 항목은 자리를 지키고 새 항목은 끝에 붙는다 (ticket card-move-iframe-reload).
 *  WHY: v-show 로 하나만 보이는 목록은 DOM 순서가 화면에 의미가 없는데, v-for 를 모델 순서로 돌리면 순서를 바꿀 때 Vue 가 DOM 을 옮겨
 *       그 안의 iframe 이 처음부터 다시 로드된다 (끈 것이 아니라 옆 항목이 옮겨지기도 한다). 화면에 보이는 순서는 탭 바·card 바가 모델에서 그린다 */
export function stableOrder<T>(items: () => readonly T[], keyOf: (item: T) => PropertyKey): ComputedRef<T[]> {
  let order: PropertyKey[] = [];
  return computed(() => {
    const byKey = new Map(items().map((t) => [keyOf(t), t]));
    order = order.filter((k) => byKey.has(k));
    const known = new Set(order);
    for (const k of byKey.keys()) if (!known.has(k)) order.push(k);
    return order.map((k) => byKey.get(k)!);
  });
}
