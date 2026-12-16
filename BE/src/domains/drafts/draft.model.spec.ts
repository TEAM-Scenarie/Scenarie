// 버전 상세 응답 변환(toVersionDetail)의 공개 범위.
import { ReviewStatus } from '../../generated/prisma/client';
import { toVersionDetail, VersionForDetail } from './draft.model';

const user = { publicId: '01USER', name: '김담당' } as unknown as VersionForDetail['requestedBy'];

/** 원본 버전(sourceVersion)만 바꿔 가며 쓰는 최소한의 버전 상세 행 */
const versionWithSource = (reviewStatus: ReviewStatus | null): VersionForDetail =>
  ({
    publicId: '01V3',
    version: 3,
    status: 'READY',
    reviewStatus: 'IN_REVIEW',
    imageCount: 1,
    requestedBy: user,
    reviewRequestedAt: null,
    createdAt: new Date(0),
    draft: {
      publicId: '01D',
      title: '묶음',
      status: 'OPEN',
      project: { publicId: '01P', title: 'p' },
    },
    instructions: '더 밝게',
    prompt: 'prompt',
    briefVersion: 1,
    sourceVersion: reviewStatus === null ? null : { publicId: '01V2', reviewStatus },
    images: [],
    jobs: [],
    approval: null,
    _count: { comments: 0 },
  }) as unknown as VersionForDetail;

describe('toVersionDetail sourceVersionId', () => {
  it('광고주에게는 원본이 내부(INTERNAL) 버전이면 null이다 (그 버전은 광고주에게 404)', () => {
    expect(toVersionDetail(versionWithSource('INTERNAL'), false).sourceVersionId).toBeNull();
  });

  it('광고주에게도 원본이 공개된 버전이면 그 ID를 준다', () => {
    for (const status of ['IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED'] as const) {
      expect(toVersionDetail(versionWithSource(status), false).sourceVersionId).toBe('01V2');
    }
  });

  it('팀에게는 원본의 공개 범위와 관계없이 ID를 준다, 원본이 없으면 null', () => {
    expect(toVersionDetail(versionWithSource('INTERNAL'), true).sourceVersionId).toBe('01V2');
    expect(toVersionDetail(versionWithSource(null), true).sourceVersionId).toBeNull();
    expect(toVersionDetail(versionWithSource(null), false).sourceVersionId).toBeNull();
  });
});
