/** 로드가 끝난 머신의 main 을 데몬이 다시 띄워야 하는가 (plugin.noteMains). prev 는 이 창이 앞서 본 그 머신 main 레코드의 서명,
 *  sig 는 지금 서명, replaced 는 이번 로드가 동봉판으로 설치본을 덮었는지 (refreshBundled).
 *  다시 로드면 서명이 바뀌었을 때만. 첫 로드는 데몬이 기동 때 스스로 훑었으므로 부르지 않는다 (창을 열 때마다 main 을 다시 띄우면
 *  다른 PC 의 main 도 끊긴다). 다만 첫 로드가 설치본을 덮었으면 데몬이 돌리는 것은 옛 판이라 다시 띄운다 (main 레코드가 있을 때) */
export function mainsReloadNeeded(prev: string | undefined, sig: string, replaced: boolean): boolean {
  return prev === undefined ? replaced && sig !== '' : prev !== sig;
}
