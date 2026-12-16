import { linkLabel, renderMailHtml } from './mail-layout';

describe('renderMailHtml: 텍스트 본문 → 메일 HTML', () => {
  const link = 'https://scenarie.xyz/projects/01ABC?delivery=01DEF';
  const html = renderMailHtml(
    '[Scenarié] "봄 캠페인" 1회차 납품',
    `결과물 「<b>최종</b>」이 도착했어요.\n확인해 주세요.\n${link}\n\n문의: https://scenarie.xyz/help 참고`,
    'https://scenarie.xyz',
  );

  it('제목(앞의 [Scenarié]는 뺀다)·로고 첨부(cid)·바닥글을 넣는다', () => {
    expect(html).toContain('<h1');
    expect(html).toContain('"봄 캠페인" 1회차 납품'.replace(/"/g, '&quot;'));
    expect(html).not.toContain('[Scenarié]');
    expect(html).toContain('src="cid:logo"');
    expect(html).toContain('답장해도 받지 못해요');
  });

  it('본문 글자는 이스케이프하고, 주소만 있는 줄은 단추로, 문장 안 주소는 링크로', () => {
    expect(html).toContain('&lt;b&gt;최종&lt;/b&gt;');
    expect(html).not.toContain('<b>최종</b>');
    expect(html).toContain('확인해 주세요.'); // 단추 앞 문장은 문단으로 남는다
    expect(html).toContain(`>납품 확인하기 &rarr;</a>`);
    expect(html).toContain(`<a href="https://scenarie.xyz/help"`);
  });

  it('linkLabel: 주소 모양으로 단추 글자를 고르고, 모르는 주소·깨진 주소는 기본 글자', () => {
    expect(linkLabel('https://x/verify-email?token=1')).toBe('이메일 인증하기');
    expect(linkLabel('https://x/reset-password?token=1')).toBe('비밀번호 새로 정하기');
    expect(linkLabel('https://x/invitations/abc')).toBe('초대 확인하기');
    expect(linkLabel('https://x/projects/1?draft=2')).toBe('시안 보기');
    expect(linkLabel('https://x/workspaces/1/billing')).toBe('결제 정보 보기');
    expect(linkLabel('https://x/workspaces/1/usage')).toBe('사용량 보기');
    expect(linkLabel('https://x/somewhere')).toBe('Scenarié 열기');
    expect(linkLabel('not a url')).toBe('열어 보기');
  });

  it('다른 사이트 주소(사용자가 쓴 메모 등)는 단추·링크로 만들지 않고 글자로만 둔다', () => {
    const evil = 'https://evil.example/projects/x/login';
    const h = renderMailHtml(
      '메모',
      `자세한 내용은 아래
${evil}
문장 속 ${evil} 도`,
      'https://scenarie.xyz/',
    );
    expect(h).not.toContain(`href="${evil}"`);
    expect(h).not.toContain('프로젝트 열기');
    expect(h).toContain(evil); // 글자로는 남는다 (escape)
  });
});
