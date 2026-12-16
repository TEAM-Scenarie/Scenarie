// 보안 알림 메일의 제목·본문을 만드는 순수 함수. (보내는 일은 auth.service.ts의 deliverAccountMail)
//
// [알림을 보내는 경우] core/infra/queue/queues.ts의 SecurityNoticeKind
//   비밀번호 변경·재설정·설정, 구글 계정 연결·해제, 새 기기 로그인, 이메일 주소 변경
//   계정의 로그인 수단이나 소유가 바뀌는 일이 계정 주인 모르게 일어났다면 빨리 알아챌 수 있게 하려는 것이다.
//
// [본문에 넣지 않는 것]
//   링크·토큰은 넣지 않는다. 알림 메일은 "확인용"이고, 무언가를 하라고 링크를 누르게 하지 않는다.
//   (이 메일을 흉내 낸 가짜 메일과 구분하기 쉽도록, 서비스에 직접 들어가서 조치하라고 안내한다)
//   이메일 변경 알림의 새 주소는 일부를 가린다. 이전 주소가 이제 다른 사람의 것일 수도 있기 때문이다.
import { maskEmail } from '../../core/common/utils/mask-email';
import type { SecurityNoticeKind } from '../../core/infra/queue/queues';

export interface SecurityNoticeContext {
  occurredAt: Date;
  device?: string; // "Chrome · Windows"
  ip?: string;
  newEmail?: string; // EMAIL_CHANGED: 바뀐 주소 (본문에는 가려서 넣는다)
}

const SUBJECTS: Record<SecurityNoticeKind, string> = {
  PASSWORD_CHANGED: '비밀번호가 변경됐어요',
  PASSWORD_RESET: '비밀번호가 재설정됐어요',
  PASSWORD_SET: '비밀번호가 설정됐어요',
  PROVIDER_LINKED: '구글 계정이 연결됐어요',
  PROVIDER_UNLINKED: '구글 계정 연결이 해제됐어요',
  NEW_DEVICE_LOGIN: '새 기기에서 로그인했어요',
  EMAIL_CHANGED: '로그인 이메일 주소가 변경됐어요',
};

/** 한국 시간으로 "2026-10-30 21:15" (서버 시간대와 관계없이) */
function formatKst(date: Date): string {
  const kst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return `${kst.toISOString().slice(0, 16).replace('T', ' ')} (한국 시간)`;
}

export function buildSecurityNotice(
  kind: SecurityNoticeKind,
  ctx: SecurityNoticeContext,
): { subject: string; text: string } {
  const lines = [`${SUBJECTS[kind]}.`, '', `- 시각: ${formatKst(ctx.occurredAt)}`];
  if (ctx.device) lines.push(`- 기기: ${ctx.device}`);
  if (ctx.ip) lines.push(`- IP: ${ctx.ip}`);
  if (kind === 'EMAIL_CHANGED' && ctx.newEmail) {
    lines.push(`- 새 이메일: ${maskEmail(ctx.newEmail)}`);
    lines.push('', '이 주소로는 더 이상 로그인하거나 비밀번호를 재설정할 수 없어요.');
  }
  lines.push(
    '',
    '본인이 한 일이라면 이 메일은 무시해도 돼요.',
    '본인이 하지 않았다면 Scenarié에 직접 접속해 비밀번호를 바꾸고, [내 정보 > 로그인된 기기]에서 모르는 기기를 로그아웃해 주세요.',
  );
  if (kind === 'EMAIL_CHANGED') {
    lines.push('로그인할 수 없다면 고객센터로 문의해 주세요.');
  }
  return { subject: `[Scenarié] ${SUBJECTS[kind]}`, text: lines.join('\n') };
}
