// 사용자 사이 쪽지 규칙 (순수 함수, message.rules.spec.ts). 저장·권한 확인은 message.service.ts.

/** 쪽지 한 개 최대 글자 수 (코드포인트) */
export const MESSAGE_MAX = 2000;
/** 신고 메모 최대 글자 수 */
export const REPORT_MEMO_MAX = 500;
/**
 * 보내기 횟수 제한. 1분에 20개, 하루에 500개.
 * [왜 따로 두나]  전역 요청 제한(분당 120)은 사람이 여러 화면을 쓰는 속도에 맞춘 값이라, 한 사람에게 쪽지를 쏟아붓는
 *   스팸을 막기엔 넉넉하다. 쪽지 행을 세서 정하므로 서버가 여러 대여도 같은 기준이다
 */
export const SEND_LIMIT_PER_MINUTE = 20;
export const SEND_LIMIT_PER_DAY = 500;

/** 두 사람의 묶음 키: 작은 id가 a. 같은 두 사람은 묶음이 하나뿐이게 (direct_threads 고유 키) */
export function pairOf(x: bigint, y: bigint): { userAId: bigint; userBId: bigint } {
  return x < y ? { userAId: x, userBId: y } : { userAId: y, userBId: x };
}

/** 보내기 전 본문 정리: 앞뒤 공백을 자르고, 비었거나 너무 길면 이유를 돌려준다 */
export function cleanBody(raw: unknown): { body: string } | { error: string } {
  if (typeof raw !== 'string') return { error: '쪽지 내용을 적어 주세요.' };
  const body = raw.replace(/\r\n/g, '\n').trim();
  if (!body) return { error: '쪽지 내용을 적어 주세요.' };
  if ([...body].length > MESSAGE_MAX)
    return { error: `쪽지는 ${MESSAGE_MAX.toLocaleString('ko-KR')}자까지 보낼 수 있어요.` };
  return { body };
}

/** 보내기 횟수 제한을 넘었는지 (최근 1분·하루 동안 보낸 수) */
export function overSendLimit(lastMinute: number, lastDay: number): string | null {
  if (lastMinute >= SEND_LIMIT_PER_MINUTE)
    return '쪽지를 너무 빨리 보내고 있어요. 잠시 뒤에 다시 보내 주세요.';
  if (lastDay >= SEND_LIMIT_PER_DAY)
    return '오늘 보낼 수 있는 쪽지를 다 보냈어요. 내일 다시 보내 주세요.';
  return null;
}

/** 알림·목록에 보일 앞부분 (줄바꿈은 공백으로, 80자) */
export function previewOf(body: string, max = 80): string {
  const one = body.replace(/\s+/g, ' ').trim();
  const chars = [...one];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : one;
}

/** 쪽지 요청(같이 일하지 않는 사람이 UID로 먼저 보낸 묶음)에서 받는 사람이 수락하기 전에 보낸 사람이 보낼 수 있는 쪽지 수 */
export const REQUEST_SEND_MAX = 1;

/** 내 입장에서 묶음의 요청 상태: null = 보통, 'incoming' = 내가 받은 요청, 'outgoing' = 내가 보낸 요청 */
export function requestStateOf(
  me: bigint,
  t: { requestTo: bigint | null },
): 'incoming' | 'outgoing' | null {
  if (t.requestTo === null) return null;
  return t.requestTo === me ? 'incoming' : 'outgoing';
}

/**
 * 쪽지 묶음 목록의 다음 페이지 표 (GET /me/messages/threads?cursor=). '<마지막 쪽지 시각 ms>_<묶음 public id>'.
 * [왜 시각을 같이 싣나]  정렬은 last_at 내림차순 + id. 묶음 id만 실으면 그 묶음에 새 쪽지가 오는 순간 위치가 맨 위로 옮겨
 *   다음 페이지가 엉뚱한 곳부터 시작한다. 받은 시점의 시각을 실어 두면 그 사이 순서가 바뀌어도 '이 자리 뒤'가 그대로다
 *   (last_at은 DATETIME(3)이라 ms로 정확히 되돌아온다)
 */
export const threadCursor = (lastAt: Date, publicId: string) => `${lastAt.getTime()}_${publicId}`;

/** 표를 읽는다. 모양이 틀리면 null (서비스가 400으로 거절) */
export function parseThreadCursor(raw: string): { at: Date; publicId: string } | null {
  const m = /^(\d{1,15})_([0-9A-Za-z]{26})$/.exec(raw);
  return m ? { at: new Date(Number(m[1])), publicId: m[2] } : null;
}
