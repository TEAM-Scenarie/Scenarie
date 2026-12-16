import { BriefContent, diffBriefContent } from './brief-diff';

const base: BriefContent = {
  productName: '핸드메이드 캔들',
  productFeatures: '소이왁스',
  purpose: '상세페이지',
  mood: ['따뜻한', '미니멀'],
  color: ['베이지'],
  lighting: [],
  composition: ['탑뷰'],
  deliverables: [{ type: 'PHOTO', count: 10 }],
  memo: null,
};

describe('diffBriefContent', () => {
  it('내용이 같으면 바뀐 필드가 없다', () => {
    expect(diffBriefContent(base, { ...base })).toEqual([]);
  });

  it('글자 필드는 before/after만 담는다', () => {
    expect(diffBriefContent(base, { ...base, productName: '향초', purpose: '' })).toEqual([
      { field: 'productName', before: '핸드메이드 캔들', after: '향초' },
      { field: 'purpose', before: '상세페이지', after: '' },
    ]);
  });

  it('memo의 null과 빈 글자는 같은 값으로 본다', () => {
    expect(diffBriefContent(base, { ...base, memo: '' })).toEqual([]);
    expect(diffBriefContent(base, { ...base, memo: '로고 강조' })).toEqual([
      { field: 'memo', before: null, after: '로고 강조' },
    ]);
  });

  it('키워드 배열은 추가·삭제된 항목을 알려 준다', () => {
    const [change] = diffBriefContent(base, { ...base, mood: ['미니멀', '고급스러운'] });
    expect(change).toEqual({
      field: 'mood',
      before: ['따뜻한', '미니멀'],
      after: ['미니멀', '고급스러운'],
      added: ['고급스러운'],
      removed: ['따뜻한'],
    });
  });

  it('순서만 바뀌면 변경으로 보되 추가·삭제 항목은 없다', () => {
    expect(diffBriefContent(base, { ...base, mood: ['미니멀', '따뜻한'] })).toEqual([
      {
        field: 'mood',
        before: ['따뜻한', '미니멀'],
        after: ['미니멀', '따뜻한'],
        added: [],
        removed: [],
      },
    ]);
  });

  it('납품 형식은 네 값이 모두 같아야 같은 항목이다 (키 순서·생략 값 차이는 무시)', () => {
    // 키 순서가 다르고 seconds를 undefined로 둔 같은 항목 → 변경 없음
    expect(
      diffBriefContent(base, {
        ...base,
        deliverables: [{ count: 10, type: 'PHOTO', seconds: undefined }],
      }),
    ).toEqual([]);

    const changes = diffBriefContent(base, {
      ...base,
      deliverables: [
        { type: 'PHOTO', count: 12 },
        { type: 'VIDEO', count: 1, seconds: 15 },
      ],
    });
    expect(changes).toEqual([
      {
        field: 'deliverables',
        before: [{ type: 'PHOTO', count: 10 }],
        after: [
          { type: 'PHOTO', count: 12 },
          { type: 'VIDEO', count: 1, seconds: 15 },
        ],
        added: [
          { type: 'PHOTO', count: 12 },
          { type: 'VIDEO', count: 1, seconds: 15 },
        ],
        removed: [{ type: 'PHOTO', count: 10 }],
      },
    ]);
  });

  it('같은 항목이 여러 번 있으면 개수 차이만큼만 추가·삭제로 본다', () => {
    const photo = { type: 'PHOTO' as const, count: 1 };
    const [change] = diffBriefContent(
      { ...base, deliverables: [photo, photo] },
      { ...base, deliverables: [photo] },
    );
    expect(change).toMatchObject({ field: 'deliverables', added: [], removed: [photo] });
  });

  it('바뀐 필드는 작성 폼 순서로 나온다', () => {
    const fields = diffBriefContent(base, {
      ...base,
      memo: 'm',
      color: [],
      productName: 'p',
    }).map((c) => c.field);
    expect(fields).toEqual(['productName', 'color', 'memo']);
  });
});
