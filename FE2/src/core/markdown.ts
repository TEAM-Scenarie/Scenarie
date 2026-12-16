// 공지 본문용 마크다운 (사이트 공지, core/NoticeContent.tsx). 순수 함수라 markdown.test.ts로 확인한다.
//
// [왜 직접 만드나?]  마크다운 라이브러리는 HTML 문자열을 만들고, 그걸 화면에 넣으려면 dangerouslySetInnerHTML + 따로 정제(sanitize)가
//   필요하다. 여기서는 HTML을 만들지 않고 '블록·글자 조각' 트리만 만든다 → React가 글자로 그리므로 <script>·<img onerror> 같은 것은
//   그냥 글자로 보인다. 남는 위험은 주소뿐이라
//     - 링크: safeHref로 https·사이트 안 경로만 (javascript:·data:·http: 등은 링크 없이 글자로)
//     - 그림: 관리자가 공지 화면에서 올린 그림(image:<id>)만. 바깥 그림 주소는 CSP(img-src 'self')에 막히고 추적 픽셀이 될 수 있어 글자로 남긴다
//
// [지원하는 것]  .md 파일을 그대로 붙여 넣어도 보이게 흔히 쓰는 GitHub 마크다운 대부분
//   # ~ #### 제목(5·6단계는 4단계로) · 문단 · 문단 안 줄바꿈(그대로 줄을 바꾼다) · **굵게**/__굵게__ · *기울임*/_기울임_ · ~~취소선~~
//   `코드` · ```언어 코드 블록``` · > 인용 · - / * / + 목록, 1. 번호 목록(들여 쓰면 안쪽 목록) · - [ ] / - [x] 할 일(읽기만)
//   --- 가로줄 · | 표 | (두 번째 줄 :--- :---: ---: 으로 정렬) · [글자](주소) · <https://…>·https://… 바로 링크
//   ![설명](image:그림id) 그림 · \* 처럼 \ 뒤 기호는 글자 그대로
// [안 되는 것]  HTML 태그(글자로 보임), 각주, 참조식 링크([글자][1]), 수식

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'b' | 'i' | 's'; c: Inline[] }
  | { t: 'code'; v: string }
  | { t: 'a'; href: string; c: Inline[] }
  | { t: 'img'; id: string; alt: string };

export type Align = 'left' | 'center' | 'right' | null;
export type ListItem = { task: boolean | null; c: Block[] };
export type Block =
  | { t: 'h'; level: 1 | 2 | 3 | 4; c: Inline[] }
  | { t: 'p'; lines: Inline[][] }
  | { t: 'ul' | 'ol'; start: number; items: ListItem[] }
  | { t: 'code'; lang: string; v: string }
  | { t: 'quote'; c: Block[] }
  | { t: 'hr' }
  | { t: 'table'; align: Align[]; head: Inline[][]; rows: Inline[][][] };

/** 링크로 열어도 되는 주소만 (BE site-notice.rules.ts isSafeUrl과 같은 규칙). 아니면 null */
export function safeHref(url: string): string | null {
  const u = url.trim();
  // 따옴표·꺾쇠가 든 주소는 받지 않는다: React가 속성을 이스케이프하긴 하지만, 그런 주소가 정상일 일이 없다
  if (!u || /[\s"'<>`]/.test(u)) return null;
  if (u.startsWith('/')) return u.startsWith('//') || u.startsWith('/\\') ? null : u;
  try {
    const p = new URL(u);
    return p.protocol === 'https:' && !p.username && !p.password ? p.href : null;
  } catch {
    return null;
  }
}

// 공지 그림 참조: image:<올린 그림 id 26자>. BE site-notice.rules.ts bodyImageIds와 같은 모양
const IMAGE_REF = /^image:([0-9A-Z]{26})$/;
const IMAGE_REF_ALL = /!\[[^\]\n]*\]\(image:([0-9A-Z]{26})\)/g;
/** 본문이 참조하는 그림 id들 (저장할 때 이 공지에 묶는다) */
export const bodyImageIds = (src: string): string[] => [...src.matchAll(IMAGE_REF_ALL)].map((m) => m[1]);

/** 한 줄 안의 꾸밈. 짝이 안 맞는 기호는 그대로 글자로 둔다 */
export function inline(src: string): Inline[] {
  const out: Inline[] = [];
  let text = '';
  const flush = () => {
    if (text) out.push({ t: 'text', v: text });
    text = '';
  };
  const push = (n: Inline, len: number) => {
    flush();
    out.push(n);
    i += len;
  };
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    // \* 처럼 \ 뒤 기호는 꾸밈이 아니라 글자
    const esc = /^\\([!-/:-@[-`{-~])/.exec(rest);
    if (esc) {
      text += esc[1];
      i += 2;
      continue;
    }
    // `코드`: 안은 꾸밈 없이 글자 그대로 (``…`` 처럼 여러 개로 감싸면 안에 ` 를 쓸 수 있다)
    const code = /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/.exec(rest);
    if (code) {
      push({ t: 'code', v: code[2].trim() || code[2] }, code[0].length);
      continue;
    }
    // ![설명](image:id): 올린 그림만. 다른 주소면 설명만 글자로
    const img = /^!\[([^\]\n]*)\]\(([^)\s]+)\)/.exec(rest);
    if (img) {
      const ref = IMAGE_REF.exec(img[2]);
      push(ref ? { t: 'img', id: ref[1], alt: img[1] } : { t: 'text', v: img[1] }, img[0].length);
      continue;
    }
    // [글자](주소) 또는 [글자](주소 "제목"): 주소가 안전하지 않으면 링크 없이 글자만 남긴다. 글자 안 [ ] 겹침은 링크로 보지 않는다
    const link = /^\[([^[\]\n]+)\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)/.exec(rest);
    if (link) {
      const href = safeHref(link[2]);
      push(href ? { t: 'a', href, c: inline(link[1]) } : { t: 'text', v: link[1] }, link[0].length);
      continue;
    }
    // <https://…> 바로 링크
    const auto = /^<(https:\/\/[^\s<>]+)>/.exec(rest);
    if (auto) {
      const href = safeHref(auto[1]);
      push(href ? { t: 'a', href, c: [{ t: 'text', v: auto[1] }] } : { t: 'text', v: auto[0] }, auto[0].length);
      continue;
    }
    // 문장 속 https://… (끝의 . , ) 같은 문장 부호는 주소에서 뺀다). 단어 중간(xhttps://)은 링크로 보지 않는다
    if (!/[A-Za-z0-9]$/.test(text)) {
      const bare = /^https:\/\/[^\s<>()[\]]+/.exec(rest);
      if (bare) {
        const url = bare[0].replace(/[.,;:!?'"]+$/, '');
        const href = safeHref(url);
        if (href) {
          push({ t: 'a', href, c: [{ t: 'text', v: url }] }, url.length);
          continue;
        }
      }
    }
    const bold = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1/.exec(rest);
    if (bold) {
      push({ t: 'b', c: inline(bold[2]) }, bold[0].length);
      continue;
    }
    const strike = /^~~(?=\S)([\s\S]*?\S)~~/.exec(rest);
    if (strike) {
      push({ t: 's', c: inline(strike[1]) }, strike[0].length);
      continue;
    }
    // 기울임. _는 단어 중간(snake_case)이면 꾸밈이 아니다
    const em = /^([*_])(?=[^\s*_])([^*_\n]*?[^\s*_])\1(?![A-Za-z0-9])/.exec(rest);
    if (em && !(em[1] === '_' && /[A-Za-z0-9]$/.test(text))) {
      push({ t: 'i', c: inline(em[2]) }, em[0].length);
      continue;
    }
    text += src[i];
    i += 1;
  }
  flush();
  return out;
}

// ---------- 블록 ----------

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const ITEM = /^( *)([-*+]|(\d{1,9})[.)])(?:[ \t]+(.*))?$/;
const TABLE_SEP = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;

const cells = (line: string): string[] => {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  // \| 는 칸 나눔이 아니라 글자 |
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
};

/** 다른 블록이 시작되는 줄인지 (문단은 여기서 끊긴다) */
const startsBlock = (line: string, next: string | undefined) =>
  FENCE.test(line) || HR.test(line) || HEADING.test(line) || QUOTE.test(line) || ITEM.test(line) || (line.includes('|') && next !== undefined && TABLE_SEP.test(next) && next.includes('-'));

/** 본문 전체 → 블록 트리. 탭은 4칸으로 본다 */
export function parseMarkdown(src: string): Block[] {
  return blocks(src.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'));
}

function blocks(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    // ```언어 … ``` (닫는 줄이 없으면 끝까지)
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i].trim().startsWith(fence[1][0].repeat(fence[1].length)) && lines[i].trim().replace(/[`~]/g, '') === '')) body.push(lines[i++]);
      i += 1;
      out.push({ t: 'code', lang: fence[2], v: body.join('\n') });
      continue;
    }
    if (HR.test(line)) {
      out.push({ t: 'hr' });
      i += 1;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push({ t: 'h', level: Math.min(h[1].length, 4) as 1 | 2 | 3 | 4, c: inline(h[2] ?? '') });
      i += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && lines[i].trim() && QUOTE.test(lines[i])) inner.push(QUOTE.exec(lines[i++])![1]);
      out.push({ t: 'quote', c: blocks(inner) });
      continue;
    }
    if (line.includes('|') && lines[i + 1] !== undefined && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = cells(line);
      const align: Align[] = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null));
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const r = cells(lines[i++]);
        // 칸 수는 머리 줄에 맞춘다 (모자라면 빈 칸, 넘치면 버림)
        rows.push(head.map((_, k) => inline(r[k] ?? '')));
      }
      out.push({ t: 'table', align: head.map((_, k) => align[k] ?? null), head: head.map(inline), rows });
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      i = list(lines, i, out);
      continue;
    }
    // 문단: 빈 줄이나 다른 블록 시작 전까지. 줄바꿈은 그대로 줄바꿈으로 보인다 (공지는 짧은 글이 많아 그쪽이 쓰기 편하다)
    const para: Inline[][] = [];
    while (i < lines.length && lines[i].trim() && (para.length === 0 || !startsBlock(lines[i], lines[i + 1]))) para.push(inline(lines[i++].trim()));
    out.push({ t: 'p', lines: para });
  }
  return out;
}

/** 목록 하나를 읽어 out에 넣고 다음 줄 번호를 돌려준다. 항목보다 더 들여 쓴 줄은 그 항목 안(안쪽 목록·이어지는 글)이다 */
function list(lines: string[], start: number, out: Block[]): number {
  const first = ITEM.exec(lines[start])!;
  const indent = first[1].length;
  const ordered = first[3] !== undefined;
  const items: ListItem[] = [];
  let i = start;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]);
    if (!m || m[1].length !== indent || (m[3] !== undefined) !== ordered) break;
    const body = [m[4] ?? ''];
    const inner = indent + m[2].length + 1;
    i += 1;
    // 이어지는 줄: 항목 글자보다 더 들여 썼거나(안쪽), 빈 줄 다음에 들여 쓴 줄이 오는 경우
    while (i < lines.length) {
      const l = lines[i];
      const lead = l.length - l.trimStart().length;
      if (!l.trim()) {
        const next = lines[i + 1];
        if (next !== undefined && next.trim() && next.length - next.trimStart().length > indent) {
          body.push('');
          i += 1;
          continue;
        }
        break;
      }
      if (lead <= indent) break;
      body.push(l.slice(Math.min(lead, inner)));
      i += 1;
    }
    const task = /^\[([ xX])\][ \t]+/.exec(body[0]);
    if (task) body[0] = body[0].slice(task[0].length);
    items.push({ task: task ? task[1] !== ' ' : null, c: blocks(body) });
    // 항목 사이 빈 줄 하나는 같은 목록으로 본다
    if (i < lines.length && !lines[i].trim()) {
      const n = ITEM.exec(lines[i + 1] ?? '');
      if (n && n[1].length === indent && (n[3] !== undefined) === ordered) i += 1;
    }
  }
  out.push({ t: ordered ? 'ol' : 'ul', start: ordered ? Number(first[3]) : 1, items });
  return i;
}

/** 꾸밈을 뺀 글자만 (홈 띠처럼 두 줄만 보이는 곳). 그림은 설명, 표는 칸을 · 로 잇는다 */
export function plainText(src: string): string {
  const fromInline = (list: Inline[]): string =>
    list.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : n.t === 'img' ? n.alt : fromInline(n.c))).join('');
  const fromBlocks = (list: Block[]): string[] =>
    list.flatMap((b): string[] => {
      switch (b.t) {
        case 'h':
          return [fromInline(b.c)];
        case 'p':
          return [b.lines.map(fromInline).join(' ')];
        case 'ul':
        case 'ol':
          return b.items.flatMap((it) => fromBlocks(it.c));
        case 'code':
          return [b.v];
        case 'quote':
          return fromBlocks(b.c);
        case 'table':
          return [b.head, ...b.rows].map((r) => r.map(fromInline).join(' · '));
        default:
          return [];
      }
    });
  return fromBlocks(parseMarkdown(src)).filter(Boolean).join(' ');
}
