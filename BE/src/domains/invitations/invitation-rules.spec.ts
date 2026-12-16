import {
  dailyLimitWaitSeconds,
  demotedToMemberScope,
  INVITATION_DAILY_WINDOW_MS,
  invitationGoneMessage,
  invitationGoneReason,
  invitationStatusWhere,
  isInvitationRecipient,
  normalizeBulkEmails,
  resendWaitSeconds,
} from './invitation-rules';

describe('invitation-rules', () => {
  const now = new Date('2026-10-30T00:00:00.000Z');

  describe('invitationStatusWhere', () => {
    it('PENDING은 DB PENDING이면서 만료 전인 초대만 고른다', () => {
      expect(invitationStatusWhere('PENDING', now)).toEqual({
        status: 'PENDING',
        expiresAt: { gt: now },
      });
    });

    it('EXPIRED는 만료 시각이 지난 PENDING과 저장된 EXPIRED를 함께 고른다', () => {
      expect(invitationStatusWhere('EXPIRED', now)).toEqual({
        OR: [{ status: 'PENDING', expiresAt: { lte: now } }, { status: 'EXPIRED' }],
      });
    });

    it('처리된 상태는 저장된 값 그대로 고른다', () => {
      expect(invitationStatusWhere('ACCEPTED', now)).toEqual({ status: 'ACCEPTED' });
      expect(invitationStatusWhere('DECLINED', now)).toEqual({ status: 'DECLINED' });
      expect(invitationStatusWhere('REVOKED', now)).toEqual({ status: 'REVOKED' });
    });
  });

  describe('normalizeBulkEmails', () => {
    it('공백을 지우고 소문자로 바꾸며, 형식 오류와 요청 안 중복을 표시한다', () => {
      expect(
        normalizeBulkEmails([' A@Example.com ', 'not-an-email', 'a@example.com', 'b@example.com']),
      ).toEqual([
        { input: ' A@Example.com ', email: 'a@example.com' },
        { input: 'not-an-email', email: 'not-an-email', problem: 'INVALID_EMAIL' },
        { input: 'a@example.com', email: 'a@example.com', problem: 'DUPLICATE' },
        { input: 'b@example.com', email: 'b@example.com' },
      ]);
    });

    it('컬럼 길이(255자)를 넘는 이메일은 형식 오류로 본다', () => {
      const long = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.com`;
      expect(long.length).toBeGreaterThan(255);
      expect(normalizeBulkEmails([long])[0].problem).toBe('INVALID_EMAIL');
    });

    it('빈 칸(빈 문자열·공백·탭·줄바꿈·전각 공백·BOM만 있는 문자열)은 형식 오류가 아니라 EMPTY다', () => {
      const blanks = ['', '  ', '\r', '\r\n', '\t', '\u3000', '\ufeff', ' '.repeat(400)];
      expect(normalizeBulkEmails(blanks)).toEqual(
        blanks.map((input) => ({ input, email: null, problem: 'EMPTY' })),
      );
    });

    it('폭 없는 공백(U+200B)만 있는 칸은 빈 칸이 아니라 형식 오류다 (보이지 않는 글자는 붙여 넣기 실수일 수 있어서)', () => {
      expect(normalizeBulkEmails(['\u200b'])[0].problem).toBe('INVALID_EMAIL');
    });

    it('예약된 .invalid 도메인은 가입과 같이 형식 오류로 본다 (대소문자 무시, 하위 도메인 포함)', () => {
      expect(
        normalizeBulkEmails(['x@deleted.invalid', 'y@INVALID', 'z@invalid.example.com']).map(
          (e) => e.problem,
        ),
      ).toEqual(['INVALID_EMAIL', 'INVALID_EMAIL', undefined]);
    });

    it('문자열이 아닌 항목은 input·email 없이, 320자를 넘는 문자열은 정규화 없이 그 항목만 형식 오류다', () => {
      const long = `${'A'.repeat(321)}@example.com`;
      expect(
        normalizeBulkEmails([null, 42, { email: 'a@example.com' }, long, 'a@example.com']),
      ).toEqual([
        { input: null, email: null, problem: 'INVALID_EMAIL' },
        { input: null, email: null, problem: 'INVALID_EMAIL' },
        { input: null, email: null, problem: 'INVALID_EMAIL' },
        { input: long, email: null, problem: 'INVALID_EMAIL' },
        { input: 'a@example.com', email: 'a@example.com' },
      ]);
    });

    it('가입과 같은 규칙: 전각 표기는 기본 글자로 맞추고, @ 앞 비ASCII·보이지 않는 글자 주소는 형식 오류다', () => {
      expect(
        normalizeBulkEmails([
          'ｈong@example.com',
          'hong@example.com',
          'josé@example.com',
          'ho\u200Bng@example.com',
        ]),
      ).toEqual([
        { input: 'ｈong@example.com', email: 'hong@example.com' },
        { input: 'hong@example.com', email: 'hong@example.com', problem: 'DUPLICATE' },
        { input: 'josé@example.com', email: 'josé@example.com', problem: 'INVALID_EMAIL' },
        {
          input: 'ho\u200Bng@example.com',
          email: 'ho\u200Bng@example.com',
          problem: 'INVALID_EMAIL',
        },
      ]);
    });
  });

  describe('resendWaitSeconds', () => {
    it('최근 초대가 없거나 간격이 0이면 바로 보낼 수 있다', () => {
      expect(resendWaitSeconds(null, 60, now)).toBe(0);
      expect(resendWaitSeconds(now, 0, now)).toBe(0);
    });

    it('간격 안이면 남은 초를 올림해서 돌려준다', () => {
      const sent = new Date(now.getTime() - 59_800); // 59.8초 전
      expect(resendWaitSeconds(sent, 60, now)).toBe(1);
      expect(resendWaitSeconds(now, 60, now)).toBe(60);
    });

    it('간격이 지나면 0이다', () => {
      expect(resendWaitSeconds(new Date(now.getTime() - 60_000), 60, now)).toBe(0);
      expect(resendWaitSeconds(new Date(now.getTime() - 61_000), 60, now)).toBe(0);
    });
  });

  describe('demotedToMemberScope', () => {
    it('담당 프로젝트가 없으면 워크스페이스 초대와 모든 광고주 초대를 고른다', () => {
      expect(demotedToMemberScope(7n, [])).toEqual({
        workspaceId: 7n,
        OR: [{ type: 'WORKSPACE' }, { type: 'PROJECT_CLIENT' }],
      });
    });

    it('지금도 담당자인 프로젝트의 광고주 초대는 남긴다', () => {
      expect(demotedToMemberScope(7n, [1n, 2n])).toEqual({
        workspaceId: 7n,
        OR: [{ type: 'WORKSPACE' }, { type: 'PROJECT_CLIENT', projectId: { notIn: [1n, 2n] } }],
      });
    });
  });

  describe('dailyLimitWaitSeconds', () => {
    const day = INVITATION_DAILY_WINDOW_MS;

    it('기간 안에 상한만큼 보낸 적이 없으면(limit번째 초대 없음) 바로 보낼 수 있다', () => {
      expect(dailyLimitWaitSeconds(null, day, now)).toBe(0);
    });

    it('limit번째 초대가 기간 밖으로 나가는 시각까지 기다린다 (초 단위 올림)', () => {
      const sentAt = new Date(now.getTime() - day + 90_500); // 90.5초 뒤에 기간 밖으로 나감
      expect(dailyLimitWaitSeconds(sentAt, day, now)).toBe(91);
    });

    it('limit번째 초대가 이미 기간 밖이면 기다리지 않는다', () => {
      const sentAt = new Date(now.getTime() - day - 1);
      expect(dailyLimitWaitSeconds(sentAt, day, now)).toBe(0);
    });
  });

  describe('invitationGoneReason', () => {
    const hour = 60 * 60 * 1000;
    const created = new Date(now.getTime() - 2 * hour);
    const later = new Date(now.getTime() + 6 * 24 * hour); // 아직 만료 전
    const past = new Date(now.getTime() - hour); // 만료됨
    const inv = (over: Partial<Parameters<typeof invitationGoneReason>[0]> = {}) => ({
      id: 10n,
      status: 'REVOKED' as const,
      expiresAt: later,
      createdAt: created,
      targetDeleted: false,
      ...over,
    });

    it('대상(워크스페이스·프로젝트)이 삭제됐으면 상태와 관계없이 revoked', () => {
      expect(invitationGoneReason(inv({ status: 'ACCEPTED', targetDeleted: true }), [], now)).toBe(
        'revoked',
      );
    });

    it('이 초대의 수락·거절은 그대로 이유가 된다', () => {
      expect(invitationGoneReason(inv({ status: 'ACCEPTED' }), [], now)).toBe('accepted');
      expect(invitationGoneReason(inv({ status: 'DECLINED' }), [], now)).toBe('declined');
    });

    it('이 초대를 만든 뒤 같은 곳의 다른 초대가 수락됐으면 accepted (수락이 이 초대를 정리한 경우)', () => {
      const sibling = {
        id: 11n,
        status: 'ACCEPTED' as const,
        expiresAt: later,
        acceptedAt: new Date(created.getTime() + 1000),
      };
      expect(invitationGoneReason(inv(), [sibling], now)).toBe('accepted');
      // 이 초대보다 먼저 끝난 수락(예전에 수락하고 나간 뒤 다시 초대받음)은 관계없다
      const before = { ...sibling, id: 5n, acceptedAt: new Date(created.getTime() - 1000) };
      expect(invitationGoneReason(inv(), [before], now)).toBe('revoked');
    });

    it('더 나중에 만든 대기 중 초대가 있으면 replaced, 그 초대도 끝났으면 이 초대의 상태로 판단한다', () => {
      const newer = { id: 11n, status: 'PENDING' as const, expiresAt: later, acceptedAt: null };
      expect(invitationGoneReason(inv(), [newer], now)).toBe('replaced');
      // 만료된 초대도 새 초대가 와 있으면 새 링크를 안내한다
      expect(invitationGoneReason(inv({ status: 'PENDING', expiresAt: past }), [newer], now)).toBe(
        'replaced',
      );
      // 먼저 만든 대기 초대는 "새 초대"가 아니다
      expect(invitationGoneReason(inv(), [{ ...newer, id: 9n }], now)).toBe('revoked');
      // 새 초대도 만료·거절됐으면 안내할 새 링크가 없다
      expect(invitationGoneReason(inv(), [{ ...newer, expiresAt: past }], now)).toBe('revoked');
      expect(invitationGoneReason(inv(), [{ ...newer, status: 'DECLINED' }], now)).toBe('revoked');
    });

    it('나머지: 취소는 revoked, 대기 중이었는데 기간이 지났거나 저장된 EXPIRED면 expired', () => {
      expect(invitationGoneReason(inv(), [], now)).toBe('revoked');
      expect(invitationGoneReason(inv({ status: 'PENDING', expiresAt: past }), [], now)).toBe(
        'expired',
      );
      expect(invitationGoneReason(inv({ status: 'EXPIRED' }), [], now)).toBe('expired');
    });

    it('문구는 이유마다 다르고, 목록 경로는 replaced·not_found 안내가 메일 링크 경로와 다르다', () => {
      const reasons = [
        'not_found',
        'expired',
        'accepted',
        'declined',
        'revoked',
        'replaced',
      ] as const;
      const link = reasons.map((r) => invitationGoneMessage(r, 'link'));
      expect(new Set(link).size).toBe(reasons.length);
      expect(invitationGoneMessage('replaced', 'link')).toContain(
        '새 초대 메일의 링크를 사용해 주세요',
      );
      expect(invitationGoneMessage('replaced', 'list')).not.toBe(
        invitationGoneMessage('replaced', 'link'),
      );
      expect(invitationGoneMessage('expired', 'list')).toBe(
        invitationGoneMessage('expired', 'link'),
      );
    });
  });

  describe('isInvitationRecipient', () => {
    const inv = { email: 'a@b.kr', inviteeUserId: null };
    it('인증된 계정이고 이메일이 정확히 같을 때만 받는 사람이다', () => {
      expect(isInvitationRecipient({ id: 1n, email: 'a@b.kr', emailVerified: true }, inv)).toBe(
        true,
      );
      expect(isInvitationRecipient({ id: 1n, email: 'c@b.kr', emailVerified: true }, inv)).toBe(
        false,
      );
    });
    it('이메일이 같아도 미인증 계정은 받는 사람이 아니다 (목록·ID 찾기 모두 404)', () => {
      expect(isInvitationRecipient({ id: 1n, email: 'a@b.kr', emailVerified: false }, inv)).toBe(
        false,
      );
    });
    it('UID 초대는 이메일이 같아도 그 계정이 아니면 받는 사람이 아니다 (옛 주소로 새로 가입한 사람)', () => {
      const uidInv = { email: 'a@b.kr', inviteeUserId: 7n };
      expect(isInvitationRecipient({ id: 7n, email: 'a@b.kr', emailVerified: true }, uidInv)).toBe(
        true,
      );
      expect(isInvitationRecipient({ id: 8n, email: 'a@b.kr', emailVerified: true }, uidInv)).toBe(
        false,
      );
    });
  });
});
