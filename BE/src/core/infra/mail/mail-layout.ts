// 메일 HTML 틀. 각 도메인이 만든 일반 텍스트 본문(Mail.text)을 그대로 받아 같은 모양의 HTML로 감싼다 (순수 함수, mail-layout.spec.ts).
//
// [왜 텍스트에서 만드나?]
//   메일을 만드는 곳이 여러 도메인(가입·초대·납품·결제 안내 …)에 흩어져 있다. 곳곳에 HTML을 따로 쓰면 모양이 제각각이 되고
//   텍스트 본문과 내용이 어긋난다. 그래서 본문은 지금처럼 텍스트로 쓰고, 여기서 한 가지 규칙으로 HTML을 입힌다:
//     - 빈 줄로 나뉜 덩어리 = 문단, 문단 안 줄바꿈 = <br>
//     - 한 줄 전체가 우리 사이트 주소면 단추로 만든다. 단추 글자는 주소 모양(경로)으로 고른다 (linkLabel)
//     - 문장 안의 우리 사이트 주소는 그냥 링크
//     - 다른 사이트 주소는 단추·링크로 만들지 않고 글자 그대로 둔다: 본문에는 광고주 메모·댓글처럼 사용자가 쓴 글이 섞여,
//       남의 주소가 우리 메일의 공식 단추("프로젝트 열기")로 보이면 피싱에 쓰인다. 우리 주소인지는 origin(trustedOrigin)으로 본다
//   텍스트 본문은 그대로 함께 보낸다 (HTML을 못 여는 메일 앱·스팸 점수).
//
// [메일 HTML의 제약]
//   메일 앱은 <style>·바깥 CSS·flex를 잘 모른다 → 표(table) 배치 + 요소마다 style 속성. 로고는 첨부 이미지(cid:logo)
const ESC: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

const URL_LINE = /^https?:\/\/\S+$/;
const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/g;

// 랜딩(FE2 landing.css)과 같은 색: 흰 바탕 · 검정 알약 단추 · 브랜드 금색은 카드 위 가는 띠에만
const C = {
  page: '#f5f4f1',
  card: '#ffffff',
  ink: '#111111',
  muted: '#6b6b6b',
  rule: '#e8e6e1',
  accent: '#8a6a14',
  button: '#111111',
  buttonInk: '#ffffff',
};
const MONO = "ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace";
const FONT =
  "-apple-system, BlinkMacSystemFont, 'Pretendard', 'Apple SD Gothic Neo', 'Malgun Gothic', '맑은 고딕', sans-serif";

/** 단추 글자: 주소의 경로·쿼리로 어떤 화면인지 고른다. 모르는 주소는 '열어 보기' */
export function linkLabel(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return '열어 보기';
  }
  const p = u.pathname;
  const q = u.searchParams;
  if (p.startsWith('/verify-email')) return '이메일 인증하기';
  if (p.startsWith('/reset-password')) return '비밀번호 새로 정하기';
  if (p.startsWith('/confirm-email') || p.includes('email-change')) return '새 이메일 확인하기';
  if (p.startsWith('/invitations')) return '초대 확인하기';
  if (q.has('delivery')) return '납품 확인하기';
  if (q.has('draft') || q.has('version')) return '시안 보기';
  if (p.includes('/billing')) return '결제 정보 보기';
  if (q.get('tab') === 'quote') return '견적서 보기';
  if (p.includes('/usage')) return '사용량 보기';
  if (p.startsWith('/projects/')) return '프로젝트 열기';
  if (p.startsWith('/workspaces/')) return '작업실 열기';
  return 'Scenarié 열기';
}

const button = (url: string) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 4px">` +
  `<tr><td style="border-radius:999px;background:${C.button}">` +
  `<a href="${esc(url)}" target="_blank" style="display:inline-block;padding:15px 30px;font:700 15px/1 ${FONT};color:${C.buttonInk};text-decoration:none;border-radius:999px">${esc(linkLabel(url))} &rarr;</a>` +
  `</td></tr></table>` +
  // 단추가 안 눌리는 메일 앱을 위해 주소도 작게 보인다
  `<p style="margin:14px 0 6px;font:13px/1.5 ${FONT};color:${C.muted}">단추가 안 눌리면 아래 주소를 브라우저에 붙여 넣어 주세요.</p>` +
  `<div style="padding:12px 14px;background:${C.page};border-radius:8px;font:12px/1.6 ${MONO};word-break:break-all"><a href="${esc(url)}" style="color:${C.ink};text-decoration:none">${esc(url)}</a></div>`;

/** 우리 사이트(APP_WEB_URL) 주소인지. 이 주소만 단추·링크로 만든다 (파일 상단) */
const trusted = (url: string, origin: string) => {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
};

const linkify = (line: string, origin: string) => {
  let out = '';
  let last = 0;
  for (const m of line.matchAll(URL_IN_TEXT)) {
    if (!trusted(m[0], origin)) continue; // 남의 주소는 아래에서 글자 그대로 (escape만)
    out +=
      esc(line.slice(last, m.index)) +
      `<a href="${esc(m[0])}" style="color:${C.ink}">${esc(m[0])}</a>`;
    last = m.index + m[0].length;
  }
  return out + esc(line.slice(last));
};

/** 텍스트 본문 → 메일 HTML (로고 머리 + 흰 카드 + 바닥글) */
export function renderMailHtml(subject: string, text: string, trustedOrigin: string): string {
  const origin = new URL(trustedOrigin).origin;
  const title = subject.replace(/^\[Scenarié\]\s*/, '');
  const blocks = text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.split('\n').filter((l) => l.trim() !== ''))
    .filter((b) => b.length > 0);
  const body = blocks
    .map((lines) => {
      // 문단 안에서도 주소만 있는 줄은 단추로 떼어 낸다 (본문 끝 줄에 주소를 붙인 메일이 많다)
      const html: string[] = [];
      let para: string[] = [];
      const flush = () => {
        if (para.length)
          html.push(
            `<p style="margin:0 0 16px;font:16px/1.7 ${FONT};color:#333333;word-break:keep-all">${para.map((l) => linkify(l, origin)).join('<br>')}</p>`,
          );
        para = [];
      };
      for (const l of lines) {
        if (URL_LINE.test(l.trim()) && trusted(l.trim(), origin)) {
          flush();
          html.push(`<div style="margin:0 0 20px">${button(l.trim())}</div>`);
        } else para.push(l);
      }
      flush();
      return html.join('');
    })
    .join('');

  // 바닥 링크도 우리 사이트(이 메일을 보낸 서버의 웹 주소)로만
  const foot = (path: string, label: string) =>
    `<a href="${esc(origin + path)}" style="color:${C.muted};text-decoration:underline">${label}</a>`;
  // 실서비스 메일(Linear·Vercel·Stripe·Notion·Slack)의 흔한 짜임을 섞었다:
  //   회색 바탕 위 흰 카드(왼쪽 정렬) · 카드 밖 위 로고·아래 바닥글 · 큰 제목 · 검정 알약 단추 · 회색 상자의 주소 · 바닥에 도움말/알림 설정/처리방침
  return (
    `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${esc(title)}</title></head>` +
    `<body style="margin:0;padding:0;background:${C.page}">` +
    // 받은편지함 목록에 보이는 미리 보기 글 (본문 첫 문장). 뒤에 공백을 채워 본문 다른 글이 딸려 보이지 않게
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(text.split('\n')[0].slice(0, 120))}${'&#8199;&#65279;&#847;'.repeat(30)}</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.page}"><tr><td align="center" style="padding:40px 16px">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">` +
    `<tr><td style="padding:0 4px 20px"><img src="cid:logo" width="120" height="23" alt="Scenarié" style="display:block;border:0"></td></tr>` +
    `<tr><td style="background:${C.card};border:1px solid ${C.rule};border-radius:16px;padding:40px 36px 24px">` +
    `<h1 style="margin:0 0 24px;font:700 28px/1.25 ${FONT};letter-spacing:-0.8px;color:${C.ink};word-break:keep-all">${esc(title)}</h1>` +
    body +
    `</td></tr>` +
    `<tr><td style="padding:24px 4px 0;font:12px/1.8 ${FONT};color:${C.muted}">` +
    `${foot('/help', '도움말')} &nbsp;·&nbsp; ${foot('/?settings=notifications', '알림 설정')} &nbsp;·&nbsp; ${foot('/privacy', '<b>개인정보 처리방침</b>')}<br>` +
    `이 메일은 Scenarié에서 자동으로 보냈어요. 답장해도 받지 못해요.<br>` +
    `<span style="color:${C.ink};font-weight:700">Scenarié</span> &nbsp;시안부터 납품까지, 광고 제작을 한곳에서` +
    `</td></tr></table></td></tr></table></body></html>`
  );
}
