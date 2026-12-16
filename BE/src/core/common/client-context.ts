// 이 요청을 보낸 브라우저 탭의 id (X-Client-Id). 실시간 'activity' 신호에 실어 보내, 보낸 탭만 그 신호를 건너뛰게 한다 (R3).
//
// [왜 AsyncLocalStorage인가]
//   신호는 activity-log.service.ts record → (커밋 뒤) fanout → notification.service.ts onActivity에서 만들어진다.
//   기록을 남기는 곳이 수십 곳이라 곳마다 req를 넘기게 바꾸면 하나라도 빠뜨린 곳만 조용히 틀린다.
//   커밋 뒤 할 일(afterCommitAwait)도 요청과 같은 비동기 흐름에서 돌아 이 저장소를 그대로 본다.
//   요청 밖(주기 점검 ActivityFanoutSweeper 등)에서 나눈 신호에는 clientId가 없다 → 모든 탭이 다시 읽는다 (안전한 쪽).
// [왜 사람 id만으로는 안 되나]
//   같은 사람이 탭 두 개를 열어 두면 한 탭의 저장을 다른 탭도 봐야 한다. 사람 id로 버리면 다른 탭이 낡는다.
// [믿어도 되나]  권한과 무관한 표시용 값이다. 남의 id를 흉내 내도 상대 탭이 신호 하나를 건너뛸 뿐이라
//   (어차피 신호를 보내는 건 그 사람 자신의 변경) 글자 모양·길이만 검사해 로그·신호에 이상한 값이 실리지 않게 한다.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

const store = new AsyncLocalStorage<{ clientId: string | null }>();
const CLIENT_ID = /^[A-Za-z0-9-]{8,64}$/;

/** 지금 요청의 탭 id (없거나 요청 밖이면 null) */
export const currentClientId = (): string | null => store.getStore()?.clientId ?? null;

/** 머리말 값을 검사해 쓸 수 있는 탭 id로 (순수 함수, client-context.spec.ts) */
export function parseClientId(raw: unknown): string | null {
  return typeof raw === 'string' && CLIENT_ID.test(raw) ? raw : null;
}

/**
 * 요청마다 탭 id 저장소를 연다 (app.setup.ts). 본문 파서 "뒤"에 둔다:
 * 본문을 읽는 스트림 콜백은 소켓의 비동기 맥락에서 돌아, 앞에서 연 저장소가 끊길 수 있다
 */
export function clientContextMiddleware(req: Request, _res: Response, next: NextFunction): void {
  store.run({ clientId: parseClientId(req.headers['x-client-id']) }, next);
}
