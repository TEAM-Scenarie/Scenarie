// 초대(팀원·광고주)에서 같이 쓰는 조각. 작업실 팀원 설정, 프로젝트 사람 탭, 홈·날개의 '초대하기' 칸이 쓴다
import { ApiError } from './api';

/** UID로 찾은 사람 (GET /users/by-uid/:uid, InvitationView.invitee). 이메일·실명은 오지 않는다 */
export type UidPerson = { userId: string; uid: string; displayName: string; avatar: string | null };
/** UID 형식 (BE users/uid.ts와 같은 규칙): 0으로 시작하지 않는 9자리 숫자 */
export const UID_RE = /^[1-9][0-9]{8}$/;
/** 화면에 보이는 UID: 3자리씩 띄워 읽기 쉽게 (프로필·팀원·초대 목록이 같은 모양이 되게 한 곳에 둔다). 복사 값은 붙인 숫자 그대로 */
export const showUid = (u: string) => u.replace(/(\d{3})(?=\d)/g, '$1 ');

export const waitFor = (s: number) => (s < 60 ? `${s}초` : s < 3600 ? `${Math.ceil(s / 60)}분` : `${Math.ceil(s / 3600)}시간`);

/**
 * 초대 429(재발송 간격·하루 발송 상한)에 남은 시간을 붙여 다시 던진다.
 * 왜: BE는 남은 초를 details[0].retryAfterSeconds(숫자)로 주는데 공용 errorText는 문자열 details만 보여 줘서 "언제 되는지"가 빠진다.
 *   문자열 details로 바꿔 던지면 useAction이 그 문장을 그대로 보여 준다
 */
export const withWait = (e: unknown): never => {
  const s = e instanceof ApiError && e.status === 429 ? (e.details[0] as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds : undefined;
  if (e instanceof ApiError && typeof s === 'number') throw new ApiError(e.status, e.code, e.message, [`${waitFor(s)} 뒤에 다시 보낼 수 있어요.`]);
  throw e;
};
