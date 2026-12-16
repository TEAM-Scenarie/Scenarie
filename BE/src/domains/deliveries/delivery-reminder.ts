// 납품 수령 확인 리마인더·자동 수령 확정의 날짜 계산과 납품 알림 메일 문구. (DB를 쓰지 않는 순수 함수, delivery-reminder.spec.ts)
// 실제 점검·발송은 delivery-reminder.service.ts. (납품 알림·광고주 결정 알림도 같은 큐 워커가 이 문구로 보낸다)

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 납품 시각부터 지금까지 지난 리마인더 단계 수. 예: days [3, 7], 납품 후 5일 → 1, 8일 → 2, 1일 → 0
 * 점검이 늦게 돌아 여러 단계가 한꺼번에 지났으면 가장 늦은 단계만 보낸다(같은 내용을 연달아 보내지 않게).
 */
export function reachedReminderStage(sentAt: Date, now: Date, days: readonly number[]): number {
  const elapsed = now.getTime() - sentAt.getTime();
  return days.filter((d) => elapsed >= d * DAY_MS).length;
}

/** 납품할 때 정하는 자동 수령 확정 시각. 정책이 꺼져 있으면(0일) null */
export function autoAcceptAtFor(sentAt: Date, autoAcceptDays: number): Date | null {
  return autoAcceptDays > 0 ? new Date(sentAt.getTime() + autoAcceptDays * DAY_MS) : null;
}

/** 한국 시간 "2026년 11월 13일 15:04" (서버 시간대와 관계없이) */
export function formatKstDateTime(d: Date): string {
  const k = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  return (
    `${k.getUTCFullYear()}년 ${k.getUTCMonth() + 1}월 ${k.getUTCDate()}일 ` +
    `${two(k.getUTCHours())}:${two(k.getUTCMinutes())}`
  );
}

export interface DeliveryMailContext {
  projectTitle: string;
  deliveryTitle: string;
  round: number;
  sentAt: Date;
  autoAcceptAt: Date | null; // 자동 확정이 꺼져 있으면 null
  link: string; // 프론트의 그 회차 화면
}

interface Mail {
  subject: string;
  text: string;
}

/** 자동 확정 기한 안내 한 줄 (납품 알림·리마인더에 붙인다). 기한이 없으면 빈 문자열 */
export function autoAcceptNotice(autoAcceptAt: Date | null): string {
  return autoAcceptAt
    ? `\n${formatKstDateTime(autoAcceptAt)}(한국 시간)까지 수령 확인이나 수정 요청이 없으면 자동으로 수령 확인돼요.`
    : '';
}

/** 광고주에게 보내는 납품 알림 (납품 직후). 자동 수령 확정 기한이 있으면 함께 알린다 */
export function buildSentMail(ctx: DeliveryMailContext): Mail {
  return {
    subject: `[Scenarié] "${ctx.projectTitle}" ${ctx.round}회차 납품`,
    text:
      `"${ctx.projectTitle}" ${ctx.round}회차 결과물 「${ctx.deliveryTitle}」이 도착했어요.\n확인하고 수령 확인이나 수정 요청을 해 주세요.` +
      autoAcceptNotice(ctx.autoAcceptAt) +
      `\n${ctx.link}`,
  };
}

/** 광고주의 수령 확인·수정 요청을 제작자 팀(회차를 만든 사람·납품한 사람·담당자)에게 알린다. note는 광고주가 쓴 내용 (없으면 null) */
export function buildDecisionMail(
  ctx: DeliveryMailContext,
  decision: 'ACCEPTED' | 'REVISION_REQUESTED',
  note: string | null,
): Mail {
  const what = decision === 'ACCEPTED' ? '수령을 확인했어요' : '수정을 요청했어요';
  return {
    subject: `[Scenarié] "${ctx.projectTitle}" ${ctx.round}회차 납품 — 광고주가 ${what}`,
    text:
      `${ctx.round}회차 결과물 「${ctx.deliveryTitle}」에 대해 광고주가 ${what}.` +
      (note ? `\n\n${note}` : '') +
      `\n${ctx.link}`,
  };
}

/** 광고주에게 보내는 수령 확인 리마인더 */
export function buildReminderMail(ctx: DeliveryMailContext): Mail {
  return {
    subject: `[Scenarié] "${ctx.projectTitle}" ${ctx.round}회차 납품 확인을 기다리고 있어요`,
    text:
      `${formatKstDateTime(ctx.sentAt)}에 도착한 ${ctx.round}회차 결과물 「${ctx.deliveryTitle}」을 아직 확인하지 않으셨어요.\n` +
      `확인하고 수령 확인이나 수정 요청을 해 주세요.` +
      autoAcceptNotice(ctx.autoAcceptAt) +
      `\n${ctx.link}`,
  };
}

/** 자동 수령 확정 안내. 광고주(CLIENT)와 제작자 팀(TEAM)에게 문구를 달리한다 */
export function buildAutoAcceptedMail(ctx: DeliveryMailContext, audience: 'CLIENT' | 'TEAM'): Mail {
  const what = `${ctx.round}회차 「${ctx.deliveryTitle}」`;
  return {
    subject: `[Scenarié] "${ctx.projectTitle}" ${ctx.round}회차 납품이 자동으로 수령 확인됐어요`,
    text:
      (audience === 'CLIENT'
        ? `${what} 결과물에 기한까지 수령 확인이나 수정 요청이 없어 자동으로 수령 확인됐어요.`
        : `${what}에 기한까지 광고주 응답이 없어 자동으로 수령 확인됐어요. 다음 회차를 만들 수 있어요.`) +
      `\n${ctx.link}`,
  };
}
