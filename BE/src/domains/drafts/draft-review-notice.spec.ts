// 시안 검토 요청 알림(draft-review.service.ts deliverNotice) 단위 테스트.
// DB·메일은 가짜로 두고, "워커가 보내기 직전에 무엇을 다시 확인하고 어떤 값으로 문구를 만드는지"만 본다.
// 실제 DB·Redis로 이어지는 흐름(메일 서버 오류 뒤 다시 시도)은 test/drafts.e2e-spec.ts.
import { ConfigService } from '@nestjs/config';
import { Mail } from '../../core/infra/mail/mail.service';
import { DraftReviewNoticeJobData } from '../../core/infra/queue/queues';
import { DraftReviewService } from './draft-review.service';

const job: DraftReviewNoticeJobData = { kind: 'REVIEW_REQUESTED', versionId: 'V1', userId: 'C1' };

function setup(version: Record<string, unknown> | null = {}, draft: Record<string, unknown> = {}) {
  const row =
    version === null
      ? null
      : {
          id: 5n,
          publicId: 'V1',
          version: 2,
          reviewStatus: 'IN_REVIEW',
          ...version,
          draft: {
            publicId: 'D1',
            title: '자연광 v2',
            status: 'OPEN',
            projectId: 3n,
            project: { publicId: 'P1', title: '캔들 촬영' },
            ...draft,
          },
        };
  const prisma = {
    draftVersion: { findFirst: jest.fn().mockResolvedValue(row) },
    projectMember: {
      findFirst: jest.fn().mockResolvedValue({ user: { email: 'c1@example.com' } }),
    },
  };
  const mail = { send: jest.fn<Promise<void>, [Mail]>().mockResolvedValue(undefined) };
  const config = new ConfigService({ APP_WEB_URL: 'http://localhost:5173' });
  const service = new DraftReviewService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    mail as never,
    config as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, prisma, mail };
}

describe('DraftReviewService 검토 요청 알림 (deliverNotice)', () => {
  it('보낼 때의 제목으로 문구를 만들고, 받는 사람은 검토 요청 때와 같은 기준(광고주·이메일 인증·탈퇴 안 함)으로 다시 확인한다', async () => {
    const { service, prisma, mail } = setup();
    await service.deliverNotice(job);
    expect(mail.send).toHaveBeenCalledTimes(1);
    const sent = mail.send.mock.calls[0][0];
    expect(sent.to).toBe('c1@example.com');
    expect(sent.subject).toBe('[Scenarié] "캔들 촬영" 새 시안 검토 요청');
    expect(sent.text).toContain('자연광 v2 2번째 시안이 올라왔어요');
    expect(sent.text).toContain('http://localhost:5173/projects/P1?draft=D1&version=V1');
    expect(prisma.projectMember.findFirst).toHaveBeenCalledWith({
      where: {
        projectId: 3n,
        role: 'CLIENT',
        user: { emailVerifiedAt: { not: null }, deletedAt: null, publicId: 'C1' },
      },
      include: { user: true },
    });
    // 삭제된 프로젝트·워크스페이스의 버전은 고르지 않는다
    expect(prisma.draftVersion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          publicId: 'V1',
          draft: { project: { deletedAt: null, workspace: { deletedAt: null } } },
        },
      }),
    );
  });

  it('승인 취소 알림은 승인이 취소됐다는 문구로 같은 링크를 보낸다', async () => {
    const { service, mail } = setup();
    await service.deliverNotice({ ...job, kind: 'APPROVAL_REVOKED' });
    expect(mail.send).toHaveBeenCalledTimes(1);
    const sent = mail.send.mock.calls[0][0];
    expect(sent.subject).toBe('[Scenarié] "캔들 촬영" 시안 승인이 취소됐어요');
    expect(sent.text).toContain('자연광 v2 2번째 시안의 승인을 취소했어요');
    expect(sent.text).toContain('http://localhost:5173/projects/P1?draft=D1&version=V1');
  });

  it('승인 취소 알림도 보내기 전에 다시 승인됐거나 검토가 끝났으면 보내지 않는다', async () => {
    for (const reviewStatus of ['APPROVED', 'SUPERSEDED'] as const) {
      const { service, mail } = setup({ reviewStatus });
      await service.deliverNotice({ ...job, kind: 'APPROVAL_REVOKED' });
      expect(mail.send).not.toHaveBeenCalled();
    }
  });

  it('그 사이 검토가 끝났거나(승인·수정 요청) 묶음이 승인·보관됐으면 보내지 않는다', async () => {
    for (const [version, draft] of [
      [{ reviewStatus: 'APPROVED' }, {}],
      [{ reviewStatus: 'CHANGES_REQUESTED' }, {}],
      [{}, { status: 'APPROVED' }],
      [{}, { status: 'ARCHIVED' }],
    ] as const) {
      const { service, mail } = setup(version, draft);
      await service.deliverNotice(job);
      expect(mail.send).not.toHaveBeenCalled();
    }
  });

  it('버전을 찾을 수 없거나(프로젝트 삭제 등) 받는 사람이 더 이상 광고주가 아니면 보내지 않는다', async () => {
    const a = setup(null);
    await a.service.deliverNotice(job);
    expect(a.mail.send).not.toHaveBeenCalled();

    const b = setup();
    b.prisma.projectMember.findFirst.mockResolvedValueOnce(null);
    await b.service.deliverNotice(job);
    expect(b.mail.send).not.toHaveBeenCalled();
  });

  it('메일 발송이 실패하면 예외를 던져 워커가 다시 시도하게 한다', async () => {
    const { service, mail } = setup();
    mail.send.mockRejectedValueOnce(new Error('smtp unavailable'));
    await expect(service.deliverNotice(job)).rejects.toThrow('smtp unavailable');
  });
});
