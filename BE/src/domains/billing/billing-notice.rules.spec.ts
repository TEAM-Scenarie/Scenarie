import { DAY_MS } from './billing.rules';
import {
  buildNoticeMail,
  licenseNotice,
  LicenseNow,
  NOTICE_KINDS,
  OPTIONAL_EMAIL_KINDS,
  renewalNotice,
} from './billing-notice.rules';

const now = new Date('2026-11-20T03:00:00.000Z');
const after = (days: number) => new Date(now.getTime() + days * DAY_MS);
const lic = (p: Partial<LicenseNow>): LicenseNow => ({
  edition: 'PRO',
  source: 'KEY',
  endsAt: after(10),
  active: true,
  revoked: false,
  ...p,
});

describe('licenseNotice (날짜 창)', () => {
  it('키·운영자 라이선스: 7일 전·1일 전', () => {
    const pro = { edition: 'PRO', source: 'KEY' as const };
    expect(licenseNotice(lic({ ...pro, endsAt: after(8) }), now)).toBeNull();
    expect(licenseNotice(lic({ ...pro, endsAt: after(7) }), now)?.kind).toBe('license_ending_7');
    expect(licenseNotice(lic({ ...pro, source: 'ADMIN', endsAt: after(0.5) }), now)?.kind).toBe(
      'license_ending_1',
    );
  });
  it('ref = 끝나는 시각: 연장해 끝이 바뀌면 다른 안내', () => {
    const a = licenseNotice(lic({ endsAt: after(2) }), now);
    const b = licenseNotice(lic({ endsAt: after(2.5) }), now);
    expect(a?.ref).toBe(after(2).toISOString());
    expect(a?.ref).not.toBe(b?.ref);
  });
  it('끝남: 끝난 뒤 3일 안에만, 운영자가 끝낸 것은 없음', () => {
    const ended = { active: false, endsAt: after(-1) };
    expect(licenseNotice(lic(ended), now)).toEqual({
      kind: 'license_ended',
      ref: after(-1).toISOString(),
    });
    expect(licenseNotice(lic({ ...ended, endsAt: after(-3.1) }), now)).toBeNull();
    expect(licenseNotice(lic({ ...ended, revoked: true }), now)).toBeNull();
  });
  it('구독으로 생긴 라이선스는 라이선스 안내를 보내지 않는다 (구독 안내가 대신)', () => {
    expect(
      licenseNotice(lic({ edition: 'PRO', source: 'SUBSCRIPTION', endsAt: after(1) }), now),
    ).toBeNull();
    expect(
      licenseNotice(
        lic({ edition: 'PRO', source: 'SUBSCRIPTION', active: false, endsAt: after(-1) }),
        now,
      ),
    ).toBeNull();
  });
});

describe('renewalNotice (정기결제 사전 고지)', () => {
  const sub = {
    publicId: '01SUB',
    status: 'ACTIVE',
    cancelAtPeriodEnd: false,
    currentPeriodEnd: after(7),
  };
  it('기간 끝 7일 안이면 한 번 (ref = 구독 + 기간 끝)', () => {
    expect(renewalNotice(sub, now)).toEqual({
      kind: 'renewal_upcoming',
      ref: `01SUB:${after(7).toISOString()}`,
    });
    expect(renewalNotice({ ...sub, currentPeriodEnd: after(7.01) }, now)).toBeNull();
  });
  it('해지 예약·결제 밀림·지난 기간이면 없음', () => {
    expect(renewalNotice({ ...sub, cancelAtPeriodEnd: true }, now)).toBeNull();
    expect(renewalNotice({ ...sub, status: 'PAST_DUE' }, now)).toBeNull();
    expect(renewalNotice({ ...sub, currentPeriodEnd: after(-0.01) }, now)).toBeNull();
  });
});

describe('buildNoticeMail', () => {
  const base = { link: 'https://scenarie.xyz/?settings=billing' };
  it('모든 종류에 제목·본문이 있고 [Scenarié]로 시작한다. 모르는 종류는 null', () => {
    for (const kind of NOTICE_KINDS) {
      const m = buildNoticeMail(
        { ...base, kind, endsAt: after(3).toISOString(), amountKrw: 19_000 },
        now,
      );
      expect(m?.subject.startsWith('[Scenarié] ')).toBe(true); // 계정 단위라 작업실 이름이 없다
      expect(m?.text).toContain(base.link);
    }
    expect(buildNoticeMail({ ...base, kind: 'unknown' }, now)).toBeNull();
  });
  it('정기결제 사전 고지: 금액·결제 시각(한국 시간)·카드', () => {
    const m = buildNoticeMail(
      {
        ...base,
        kind: 'renewal_upcoming',
        amountKrw: 19_000,
        chargeAt: '2026-11-27T02:00:00.000Z',
        endsAt: '2026-11-27T03:00:00.000Z',
        card: '신한 ····1234',
      },
      now,
    )!;
    expect(m.subject).toContain('19,000원');
    expect(m.text).toContain('2026년 11월 27일 11:00(한국 시간)에 자동으로 결제돼요');
    expect(m.text).toContain('신한 ····1234');
  });
  it('결제 실패: 다음 다시 시도와 카드 바꾸기 링크, 결제됨: 영수증 주소', () => {
    const f = buildNoticeMail(
      {
        ...base,
        kind: 'payment_failed',
        amountKrw: 19_000,
        nextRetryAt: after(1).toISOString(),
        reason: '한도 초과',
      },
      now,
    )!;
    expect(f.text).toContain('다시 결제해요');
    expect(f.text).toContain(`카드 바꾸기: ${base.link}`);
    const ok = buildNoticeMail(
      { ...base, kind: 'payment_succeeded', amountKrw: 19_000, receiptUrl: 'https://receipt/1' },
      now,
    )!;
    expect(ok.text).toContain('영수증: https://receipt/1');
  });
  it('남은 날은 올림 (23시간 남은 1일 전 안내가 0일로 읽히지 않게)', () => {
    const m = buildNoticeMail(
      { ...base, kind: 'license_ending_1', endsAt: after(23 / 24).toISOString() },
      now,
    )!;
    expect(m.subject).toContain('1일 뒤');
  });
  it('끌 수 있는 메일은 라이선스 날짜 안내뿐 (결제·구독은 끌 수 없다)', () => {
    expect(OPTIONAL_EMAIL_KINDS.every((k) => /^license_/.test(k))).toBe(true);
    expect(OPTIONAL_EMAIL_KINDS).not.toContain('renewal_upcoming');
    expect(OPTIONAL_EMAIL_KINDS).not.toContain('payment_failed');
  });
});
