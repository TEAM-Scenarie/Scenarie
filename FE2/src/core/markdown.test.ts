// 공지 마크다운 확인: node --test src/core/markdown.test.ts  (FE2에는 테스트 도구가 없어 Node 내장 test로 돈다, Node 22.6+ 타입 지우기)
// 핵심은 XSS: HTML·스크립트 주소·바깥 그림이 링크·태그·그림이 되지 않고 글자로만 남는지. 그다음 .md 파일 문법이 제 모양으로 읽히는지
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bodyImageIds, inline, parseMarkdown, plainText, safeHref } from './markdown.ts';

const T = (v: string) => ({ t: 'text', v });
const ID = '01JABCDEFGHJKMNPQRSTVWXYZ0';

test('safeHref: https와 사이트 안 경로만', () => {
  assert.equal(safeHref('https://scenarie.xyz/help'), 'https://scenarie.xyz/help');
  assert.equal(safeHref('/projects?tab=quote'), '/projects?tab=quote');
  for (const bad of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'data:text/html,x', 'http://a.com', '//evil.com', '/\\evil.com', 'https://u:p@a.com', 'vbscript:x'])
    assert.equal(safeHref(bad), null, bad);
});

test('위험한 링크는 글자만 남는다', () => {
  assert.deepEqual(inline('[누르기](javascript:alert(1))'), [T('누르기'), T(')')]);
  assert.deepEqual(inline('[도움말](/help)'), [{ t: 'a', href: '/help', c: [T('도움말')] }]);
  assert.deepEqual(inline('<javascript:alert(1)>'), [T('<javascript:alert(1)>')]);
});

test('겹친 대괄호·속성 끼워 넣기는 링크가 되지 않는다', () => {
  for (const s of ['[a [b]](javascript:x)', '[x](https://a.com"onmouseover="alert(1))', '[x](https://a.com" onclick="y")'])
    assert.ok(!JSON.stringify(inline(s)).includes('"t":"a","href":"javascript'), s);
  // 주소에 따옴표가 붙어도 URL 인코딩되어 속성을 깨지 못한다
  const a = inline('[x](https://a.com"x)')[0] as { t: string; href?: string };
  assert.ok(a.t !== 'a' || !a.href!.includes('"'));
});

test('HTML은 태그가 아니라 글자', () => {
  const html = '<img src=x onerror=alert(1)><script>alert(1)</script>';
  assert.deepEqual(parseMarkdown(html), [{ t: 'p', lines: [[T(html)]] }]);
});

test('그림은 올린 공지 그림(image:id)만, 바깥 주소는 설명 글자', () => {
  assert.deepEqual(inline(`![지도](image:${ID})`), [{ t: 'img', id: ID, alt: '지도' }]);
  assert.deepEqual(inline('![추적](https://evil.com/p.gif)'), [T('추적')]);
  assert.deepEqual(bodyImageIds(`a ![x](image:${ID}) b ![y](https://e.com/a.png)`), [ID]);
});

test('제목·문단·꾸밈', () => {
  assert.deepEqual(parseMarkdown('# 새 소식\n#### 작은\n###### 더 작은\n**굵게** _기울임_ ~~취소~~ `코드`'), [
    { t: 'h', level: 1, c: [T('새 소식')] },
    { t: 'h', level: 4, c: [T('작은')] },
    { t: 'h', level: 4, c: [T('더 작은')] },
    { t: 'p', lines: [[{ t: 'b', c: [T('굵게')] }, T(' '), { t: 'i', c: [T('기울임')] }, T(' '), { t: 's', c: [T('취소')] }, T(' '), { t: 'code', v: '코드' }]] },
  ]);
  assert.deepEqual(inline('snake_case_name 과 \\*별\\*'), [T('snake_case_name 과 *별*')]);
  assert.deepEqual(inline('`<b>x</b>`'), [{ t: 'code', v: '<b>x</b>' }]);
});

test('바로 링크', () => {
  assert.deepEqual(inline('보기 https://scenarie.xyz/help.'), [T('보기 '), { t: 'a', href: 'https://scenarie.xyz/help', c: [T('https://scenarie.xyz/help')] }, T('.')]);
  assert.deepEqual(inline('<https://a.com/x>'), [{ t: 'a', href: 'https://a.com/x', c: [T('https://a.com/x')] }]);
  assert.deepEqual(inline('http://a.com'), [T('http://a.com')]);
});

test('코드 블록·인용·가로줄', () => {
  assert.deepEqual(parseMarkdown('```ts\nconst a = "<b>";\n```\n> 인용\n> 둘째\n\n---'), [
    { t: 'code', lang: 'ts', v: 'const a = "<b>";' },
    { t: 'quote', c: [{ t: 'p', lines: [[T('인용')], [T('둘째')]] }] },
    { t: 'hr' },
  ]);
});

test('목록: 번호·안쪽 목록·할 일', () => {
  assert.deepEqual(parseMarkdown('3. 셋\n4. 넷\n   - 안쪽\n- [x] 끝남\n- [ ] 남음'), [
    {
      t: 'ol',
      start: 3,
      items: [
        { task: null, c: [{ t: 'p', lines: [[T('셋')]] }] },
        { task: null, c: [{ t: 'p', lines: [[T('넷')]] }, { t: 'ul', start: 1, items: [{ task: null, c: [{ t: 'p', lines: [[T('안쪽')]] }] }] }] },
      ],
    },
    {
      t: 'ul',
      start: 1,
      items: [
        { task: true, c: [{ t: 'p', lines: [[T('끝남')]] }] },
        { task: false, c: [{ t: 'p', lines: [[T('남음')]] }] },
      ],
    },
  ]);
});

test('표: 정렬·칸 수 맞추기·\\|', () => {
  assert.deepEqual(parseMarkdown('| 판 | 가격 | 메모 |\n|:--|--:|:-:|\n| PRO | 5만 원 | a\\|b |\n| MAX |'), [
    {
      t: 'table',
      align: ['left', 'right', 'center'],
      head: [[T('판')], [T('가격')], [T('메모')]],
      rows: [
        [[T('PRO')], [T('5만 원')], [T('a|b')]],
        [[T('MAX')], [], []],
      ],
    },
  ]);
});

test('plainText: 꾸밈 없이 글자만 (홈 띠)', () => {
  assert.equal(plainText('# 점검 안내\n**오늘** 밤 [자세히](/help)\n\n- 하나'), '점검 안내 오늘 밤 자세히 하나');
});
