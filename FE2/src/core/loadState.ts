// useLoad(core/ui.tsx)의 상태 바꾸기만 따로 뺀 순수 함수 (loadState.test.ts가 node --test로 확인한다)

export type LoadState<T> = {
  data?: T;
  error?: string;
  loading: boolean;
  /** 이 값을 받을 때의 대상(deps 값). 대상이 바뀌면 예전 대상의 data를 내보내지 않는다 */
  owner?: string;
};

/**
 * 요청을 시작할 때.
 * - 같은 대상의 값이 이미 있으면 그대로 둔다: 뒤에서 조용히 다시 읽는다 (loading으로 바꾸면 렌더가 한 번 더·깜빡임)
 * - 대상이 바뀌었으면 예전 data를 버린다 (R1 — A 작업실 값을 든 채 B를 읽다 실패하면 A 값이 B 화면에 남았다)
 */
export function startLoad<T>(s: LoadState<T>, key: string): LoadState<T> {
  if (s.owner === key && s.data !== undefined && !s.error) return s;
  return s.owner === key ? { ...s, loading: true, error: undefined } : { loading: true, owner: key };
}

/** 받았을 때. 내용이 같으면 예전 객체를 그대로 둔다 → React가 렌더를 건너뛴다 */
export function doneLoad<T>(s: LoadState<T>, key: string, data: T, same: (a: T, b: T) => boolean): LoadState<T> {
  return s.owner === key && s.data !== undefined && !s.loading && same(s.data, data) ? s : { data, loading: false, owner: key };
}

/**
 * 실패했을 때. 마지막 data를 남기는 것은 같은 대상 다시 읽기(폴링·탭 복귀)뿐이다:
 * 429·잠깐의 끊김 한 번에 화면 전체가 오류 칸이 되지 않게. 다른 대상이면 data 없이 오류만 둔다
 */
export function failLoad<T>(s: LoadState<T>, key: string, error: string): LoadState<T> {
  return s.owner === key ? { ...s, error, loading: false } : { error, loading: false, owner: key };
}

/**
 * 같은 응답인지 (useLoad가 새 응답마다 부른다). 예전에는 두 값을 통째로 JSON.stringify해 비교했는데, 팀원·친구 목록처럼
 * 사진(data URL, 장당 수십 KB)이 든 응답은 폴링·실시간 신호마다 큰 임시 문자열 두 개를 만들어 GC와 메인 스레드를 잡아먹었다(감사 O3).
 * 서버 JSON(원시값·배열·평범한 객체)만 오므로 구조를 따라 내려가며 비교한다: 문자열은 ===로 바로 견주어 새 문자열을 만들지 않고,
 * 처음 다른 곳에서 바로 멈춘다. 키 순서가 다르면 다르다고 본다(서버가 같은 순서로 보내므로 충분하다. 틀려도 한 번 더 그릴 뿐이다)
 */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => sameData(v, bb[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k, i) => k === kb[i] && sameData((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
