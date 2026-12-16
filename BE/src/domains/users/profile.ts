// 프로필에 보이는 이름과 연락처 규칙. (users.nickname·title·bio·contacts, workspace_members.nickname)
//
// [보이는 이름]
//   name = 이름(가입할 때 적은 실명). 주문·사용량 기록처럼 사람을 정확히 가려야 하는 곳은 이것을 쓴다.
//   nickname = 계정 별명. 있으면 시안·납품·기록 등 사람 이름이 보이는 곳에 이름 대신 보인다 (displayName).
//   작업실 별명(workspace_members.nickname)은 그 작업실의 팀원 목록·기록에서 계정 별명보다 먼저 보인다 (디스코드의 서버 별명).
//   팀원 목록은 별명과 함께 이름도 보여 주어 누가 누구인지 알 수 있게 한다.
//
// [연락처 더 두기]
//   로그인 이메일과 전화번호 말고, 업무용 이메일·사무실 전화처럼 연락처를 더 적어 둔다. 확인 메일을 보내지 않으므로
//   로그인·비밀번호 찾기·알림 메일에는 쓰지 않는다. 같은 작업실 팀원 목록에만 보인다 (광고주에게는 보이지 않는다).
import { isEmail } from 'class-validator';
import { canonicalPhone } from './phone';
import { singleLineTextProblem } from '../../core/common/utils/text-rules';

// interface가 아니라 type: Prisma JSON 열에 그대로 넣을 수 있다 (interface는 JSON 값 타입의 색인 서명에 맞지 않는다)
export type Contact = {
  kind: 'email' | 'phone';
  /** 이름표 (예: 업무용, 사무실). 없으면 빈 문자열 */
  label: string;
  value: string;
};

export const MAX_CONTACTS_PER_KIND = 5;
const LABEL_MAX = 20;
// 받는 목록 자체의 길이 상한. 아래 중복 확인이 항목마다 앞 목록을 다시 훑어(항목 수의 제곱) 아주 긴 배열 하나로 CPU를 오래 잡을 수 있어서,
// 훑기 전에 자른다. 중복을 지우기 전 개수라 저장 한도(종류별 5개 × 2종)보다 넉넉히 둔다 (같은 값을 여러 번 보내도 지금처럼 하나로 합쳐진다)
const MAX_CONTACTS_INPUT = 50;

/** 보이는 이름: 작업실 별명 → 계정 별명 → 이름 */
export const displayName = (
  u: { name: string; nickname: string | null },
  workspaceNickname?: string | null,
): string => workspaceNickname ?? u.nickname ?? u.name;

/**
 * 받은 연락처 목록을 저장할 모양으로. 맞지 않으면 문장(오류 이유), 맞으면 정리된 목록.
 * 이메일은 앞뒤 공백을 지우고 소문자로, 전화는 저장 모양(phone.ts canonicalPhone)으로 맞춘다. 같은 값이 두 번이면 하나만 남긴다
 */
export function parseContacts(input: unknown): Contact[] | string {
  if (!Array.isArray(input)) return 'contacts는 배열이어야 해요.';
  if (input.length > MAX_CONTACTS_INPUT)
    return `contacts는 ${MAX_CONTACTS_INPUT}개까지 보낼 수 있어요.`;
  const out: Contact[] = [];
  for (const [i, raw] of input.entries()) {
    const at = `contacts[${i}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
      return `${at}는 { kind, label, value } 모양이어야 해요.`;
    const { kind, label = '', value, ...rest } = raw as Record<string, unknown>;
    if (Object.keys(rest).length)
      return `${at}에 모르는 필드가 있어요: ${Object.keys(rest).join(', ')}`;
    if (kind !== 'email' && kind !== 'phone') return `${at}.kind는 email 또는 phone이어야 해요.`;
    if (typeof label !== 'string') return `${at}.label은 문자열이어야 해요.`;
    const tag = label.trim();
    if ([...tag].length > LABEL_MAX) return `${at}.label은 ${LABEL_MAX}자 이하여야 해요.`;
    if (tag && singleLineTextProblem(tag)) return `${at}.label에 쓸 수 없는 글자가 있어요.`;
    if (typeof value !== 'string') return `${at}.value는 문자열이어야 해요.`;
    let v: string;
    if (kind === 'email') {
      v = value.trim().toLowerCase();
      if (v.length > 255 || !isEmail(v)) return `${at}.value는 올바른 이메일 주소여야 해요.`;
    } else {
      const p = canonicalPhone(value);
      if (!p) return `${at}.value는 올바른 전화번호여야 해요 (예: 010-1234-5678).`;
      v = p;
    }
    if (!out.some((c) => c.kind === kind && c.value === v))
      out.push({ kind, label: tag, value: v });
  }
  for (const kind of ['email', 'phone'] as const) {
    if (out.filter((c) => c.kind === kind).length > MAX_CONTACTS_PER_KIND)
      return `${kind === 'email' ? '이메일' : '전화번호'}은 ${MAX_CONTACTS_PER_KIND}개까지 둘 수 있어요.`;
  }
  return out;
}

/** 저장된 값(JSON 열)을 읽는다. 모양이 깨졌으면 빈 목록 (저장할 때 이미 parseContacts를 거쳤다) */
export function readContacts(stored: unknown): Contact[] {
  const parsed = stored === null || stored === undefined ? [] : parseContacts(stored);
  return typeof parsed === 'string' ? [] : parsed;
}
