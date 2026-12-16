// 여러 화면이 같이 기다리는 GET 하나의 취소 규칙 (O7, sharedRequest.test.ts). 쓰는 곳은 core/api.ts get.
//
// [왜 참조 수인가]  같은 주소 GET은 한 요청을 같이 쓴다(api.ts inflight). 한 화면이 떠났다고 그 요청을 끊으면
//   아직 기다리는 다른 화면까지 실패한다. 그래서 기다림만 화면마다 따로 끊고, 실제 요청(fetch)은
//   signal을 준 기다리는 쪽이 "모두" 떠났을 때만 끊는다. signal 없이 기다리는 쪽이 하나라도 있으면 끝까지 받는다.
// [바꾸는 요청은 끊지 않는다]  저장·삭제 요청을 끊어도 서버에서 되돌려지지 않는다(이미 반영됐을 수 있다). 그래서 이 규칙은 GET에만 쓴다.
// [오류 구분]  떠난 쪽은 AbortError(또는 signal.reason)를 받는다. 부른 쪽은 이것을 '연결 실패'로 보이지 않고 무시한다
// pick = 이 기다리는 쪽이 받을 모양 (api.ts의 복사본). join을 부르는 그 순간 p.then에 걸어, 기다리는 쪽 사이 then 순서가 부른 순서 그대로다
export type Shared<T> = { p: Promise<T>; join: (signal?: AbortSignal, pick?: (v: T) => T) => Promise<T>; readonly aborted: boolean };

const abortError = (s: AbortSignal): unknown => s.reason ?? new DOMException('요청을 그만뒀어요.', 'AbortError');

export function shared<T>(start: (signal: AbortSignal) => Promise<T>): Shared<T> {
  const ctrl = new AbortController();
  let live = 0; // 아직 기다리는 쪽 수
  let done = false;
  const p = start(ctrl.signal);
  p.then(
    () => (done = true),
    () => (done = true),
  );
  return {
    p,
    get aborted() {
      return ctrl.signal.aborted;
    },
    join(signal, pick) {
      if (signal?.aborted) return Promise.reject(abortError(signal));
      live++;
      const mine = pick ? p.then(pick) : p;
      if (!signal) return mine; // 떠날 수단이 없는 쪽: 끝까지 기다린다 (live를 내리지 않아 요청도 끊기지 않는다)
      return new Promise<T>((resolve, reject) => {
        const leave = () => {
          live--;
          reject(abortError(signal));
          if (live === 0 && !done) ctrl.abort();
        };
        signal.addEventListener('abort', leave, { once: true });
        mine.then(
          (v) => (signal.removeEventListener('abort', leave), resolve(v)),
          (e: unknown) => (signal.removeEventListener('abort', leave), reject(e)),
        );
      });
    },
  };
}
