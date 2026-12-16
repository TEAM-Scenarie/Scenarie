// 납품 리마인더·자동 확정 날짜 계산과 문구 (delivery-reminder.ts) 단위 테스트
import {
  autoAcceptAtFor,
  buildAutoAcceptedMail,
  buildDecisionMail,
  buildReminderMail,
  buildSentMail,
  DAY_MS,
  formatKstDateTime,
  reachedReminderStage,
} from './delivery-reminder';

const sentAt = new Date('2026-10-30T06:00:00Z'); // 한국 시간 15:00
const after = (days: number) => new Date(sentAt.getTime() + days * DAY_MS);

describe('reachedReminderStage', () => {
  it('지난 단계 수를 센다 (경계 시각 포함)', () => {
    expect(reachedReminderStage(sentAt, after(1), [3, 7])).toBe(0);
    expect(reachedReminderStage(sentAt, after(3), [3, 7])).toBe(1);
    expect(reachedReminderStage(sentAt, after(6.9), [3, 7])).toBe(1);
    expect(reachedReminderStage(sentAt, after(30), [3, 7])).toBe(2); // 늦게 점검해도 마지막 단계 하나
    expect(reachedReminderStage(sentAt, after(30), [])).toBe(0); // 리마인더 끔
  });
});

describe('autoAcceptAtFor', () => {
  it('정책 일수만큼 뒤, 0이면 null', () => {
    expect(autoAcceptAtFor(sentAt, 14)).toEqual(after(14));
    expect(autoAcceptAtFor(sentAt, 0)).toBeNull();
  });
});

describe('메일 문구', () => {
  const ctx = {
    projectTitle: '향수 촬영',
    deliveryTitle: '최종본',
    round: 2,
    sentAt,
    autoAcceptAt: after(14),
    link: 'http://localhost:5173/projects/P?delivery=D',
  };

  it('한국 시간으로 날짜를 적는다', () => {
    expect(formatKstDateTime(sentAt)).toBe('2026년 10월 30일 15:00');
  });

  it('리마인더에 자동 확정 기한을 알리고, 기한이 없으면 그 문장을 넣지 않는다', () => {
    const mail = buildReminderMail(ctx);
    expect(mail.subject).toContain('2회차 납품 확인');
    expect(mail.text).toContain('2026년 11월 13일 15:00(한국 시간)까지');
    expect(mail.text).toContain(ctx.link);
    expect(buildReminderMail({ ...ctx, autoAcceptAt: null }).text).not.toContain('자동으로');
  });

  it('납품 알림은 회차 제목과 자동 확정 기한을 알리고, 기한이 없으면 그 문장을 넣지 않는다', () => {
    const mail = buildSentMail(ctx);
    expect(mail.subject).toBe('[Scenarié] "향수 촬영" 2회차 납품');
    expect(mail.text).toContain('결과물 「최종본」이 도착했어요');
    expect(mail.text).toContain('2026년 11월 13일 15:00(한국 시간)까지');
    expect(mail.text.endsWith(`\n${ctx.link}`)).toBe(true);
    expect(buildSentMail({ ...ctx, autoAcceptAt: null }).text).not.toContain('자동으로');
  });

  it('광고주의 결정 알림은 결정에 따라 문구가 다르고, 광고주가 쓴 내용을 그대로 붙인다', () => {
    const revision = buildDecisionMail(ctx, 'REVISION_REQUESTED', '색감을 따뜻하게');
    expect(revision.subject).toContain('광고주가 수정을 요청했어요');
    expect(revision.text).toContain(
      '2회차 결과물 「최종본」에 대해 광고주가 수정을 요청했어요.\n\n색감을 따뜻하게',
    );
    const accepted = buildDecisionMail(ctx, 'ACCEPTED', null);
    expect(accepted.subject).toContain('광고주가 수령을 확인했어요');
    expect(accepted.text).toBe(
      `2회차 결과물 「최종본」에 대해 광고주가 수령을 확인했어요.\n${ctx.link}`,
    );
  });

  it('자동 확정 안내는 받는 사람에 따라 문구가 다르다', () => {
    expect(buildAutoAcceptedMail(ctx, 'CLIENT').text).toContain('결과물에 기한까지');
    expect(buildAutoAcceptedMail(ctx, 'TEAM').text).toContain('다음 회차를 만들 수 있어요');
  });
});
