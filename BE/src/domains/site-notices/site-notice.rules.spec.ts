import {
  audienceIncludes,
  bodyImageIds,
  isSafeUrl,
  normalizeAudience,
  normalizeEmbeds,
} from './site-notice.rules';

describe('site-notice.rules', () => {
  it('isSafeUrl: https와 사이트 안 경로만', () => {
    expect(isSafeUrl('https://scenarie.xyz/help')).toBe(true);
    expect(isSafeUrl('/projects?tab=quote')).toBe(true);
    for (const bad of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://example.com',
      '//evil.com/x',
      '/\\evil.com',
      'https://user:pw@evil.com',
      'https://a.com/ x',
      'vbscript:x',
    ])
      expect(isSafeUrl(bad)).toBe(false);
  });

  it('normalizeEmbeds: 모양을 정하고 틀리면 오류', () => {
    const ok = normalizeEmbeds([
      { kind: 'link', title: '소개 영상', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
      { kind: 'link', title: '도움말', url: '/help' },
      { kind: 'image', image: '01JABCDEFGHJKMNPQRSTVWXYZ0', alt: '새 기능' },
    ]);
    expect(ok).toEqual({
      embeds: [
        { kind: 'link', title: '소개 영상', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
        { kind: 'link', title: '도움말', url: '/help' },
        { kind: 'image', image: '01JABCDEFGHJKMNPQRSTVWXYZ0', alt: '새 기능' },
      ],
    });
    expect(
      normalizeEmbeds([{ kind: 'link', title: 'x', url: 'javascript:alert(1)' }]),
    ).toHaveProperty('error');
    expect(normalizeEmbeds([{ kind: 'iframe', url: 'https://evil.com' }])).toHaveProperty('error');
    // 영상 칸은 없어졌다: 예전 모양(video·youtube·vimeo)은 받지 않는다 (영상은 링크로)
    for (const kind of ['video', 'youtube', 'vimeo'])
      expect(
        normalizeEmbeds([{ kind, url: 'https://youtu.be/dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ' }]),
      ).toHaveProperty('error');
    expect(normalizeEmbeds([{ kind: 'image', image: '../../etc' }])).toHaveProperty('error');
    expect(normalizeEmbeds(Array(7).fill({ kind: 'link', title: 'a', url: '/a' }))).toHaveProperty(
      'error',
    );
    expect(normalizeEmbeds(undefined)).toEqual({ embeds: [] });
  });

  it('normalizeAudience·audienceIncludes', () => {
    expect(normalizeAudience(['PRO', 'FREE', 'PRO'])).toEqual(['FREE', 'PRO']);
    expect(normalizeAudience(['FREE', 'PRO', 'MAX', 'ENTERPRISE'])).toEqual([]);
    expect(normalizeAudience(['TRIAL'])).toBeNull();
    expect(audienceIncludes([], 'MAX')).toBe(true);
    expect(audienceIncludes(['FREE'], 'PRO')).toBe(false);
    expect(audienceIncludes(['FREE'], 'FREE')).toBe(true);
  });

  it('bodyImageIds: 본문 ![설명](image:id)만, 바깥 그림 주소는 아님', () => {
    const id = '01JABCDEFGHJKMNPQRSTVWXYZ0';
    expect(bodyImageIds(`a ![지도](image:${id}) b ![x](https://e.com/p.png)`)).toEqual([id]);
    expect(isSafeUrl('https://a.com"onmouseover="x')).toBe(false);
  });
});
