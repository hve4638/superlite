// glob 대응 (ticket plugin-views) — 플러그인 뷰의 files 와 매니페스트 activate `file:<glob>`, event-bus 의 events.on 필터가 같이 쓴다.
// 의존이 없는 작은 모듈 — pluginViews 는 plugin.ts 와 순환이라 여기서 뺐다
/** glob → 정규식. 별 두 개 + 슬래시는 0개 이상의 폴더, 별 두 개는 전부, 별 하나는 한 세그먼트 안, ? 는 한 글자. 경로 전체에 대응 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
