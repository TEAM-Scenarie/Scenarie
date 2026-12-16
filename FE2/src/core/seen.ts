// 탭 옆 빨간 점(새 공지·새 소식)을 위한 '본 것' 기록. 이 브라우저에만 남긴다 (기기마다 따로, 서버 저장 없음).
// 탭에 든 항목 id 중 아직 본 적 없는 것이 하나라도 있으면 점을 띄우고, 그 탭을 열면 지금 목록을 모두 본 것으로 적는다.
// 저장소가 막힌 브라우저(사생활 보호 창 등)에서는 기록을 못 남겨 늘 '새것'으로 보일 수 있지만 화면은 깨지지 않는다.
import { useEffect } from 'react';

const MAX = 300; // 키마다 기억하는 id 수: 오래된 것부터 버려 저장소가 끝없이 커지지 않게

function read(key: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(`seen:${key}`) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function write(key: string, ids: string[]) {
  try {
    localStorage.setItem(`seen:${key}`, JSON.stringify(ids.slice(-MAX)));
  } catch {
    /* 저장소를 쓸 수 없으면 점이 남을 뿐 */
  }
}

/** ids 중 아직 안 본 것이 있으면 true (목록을 아직 못 받았으면 false) */
export function hasUnseen(seen: string[], ids: string[] | undefined): boolean {
  if (!ids) return false;
  const s = new Set(seen);
  return ids.some((id) => !s.has(id));
}

export function useNewDot(key: string, ids: string[] | undefined, active: boolean): boolean {
  const sig = ids?.join(',');
  // 보고 있는 탭이면 지금 목록을 본 것으로 적는다. 상태로 들고 있지 않고 그릴 때마다 저장소를 다시 읽는다:
  // 탭을 떠나는 순간의 렌더에서 방금 적은 기록이 그대로 읽혀 점이 다시 켜지지 않는다 (localStorage 읽기는 가볍다)
  useEffect(() => {
    if (!active || !ids) return;
    const seen = read(key);
    if (!hasUnseen(seen, ids)) return;
    write(key, [...seen.filter((id) => !ids.includes(id)), ...ids]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ids는 sig(내용)로 본다: 매 렌더 새 배열이라 그대로 두면 계속 돈다
  }, [key, sig, active]);
  return !active && hasUnseen(read(key), ids);
}
