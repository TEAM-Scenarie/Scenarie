// 사이트 공지 내용 그리기: 본문(마크다운, core/markdown.ts) + 붙임(그림·링크) + 단추. 사용자 홈(SiteNotices.tsx)과
// 관리자 화면 미리 보기(admin/pages/Notices.tsx)가 같은 컴포넌트를 써서 관리자가 본 모습 그대로 사용자에게 보인다.
//
// [안전]  본문은 HTML을 만들지 않고 글자 조각으로 그린다 (core/markdown.ts).
// [영상]  화면 안에 플레이어(iframe)를 넣지 않는다. 영상은 유튜브·비메오 주소 링크 카드로 걸고 누르면 바깥에서 연다:
//   남의 사이트를 CSP에 열어 둘 필요가 없고, 데스크톱 앱(Electron)에서도 그대로 동작한다. 영상 주소면 링크 앞에 재생 아이콘만 바꿔 단다
// [링크]  사이트 안 경로는 앱 안에서 옮기고(go), 바깥 주소는 platform.openExternal로 연다 (데스크톱 앱에서는 기본 브라우저)
import { Fragment, type MouseEvent, type ReactNode } from 'react';
import { parseMarkdown, plainText, safeHref, type Block, type Inline } from './markdown';
import { openExternal, reportPlatformError } from './platform';
import { go } from './router';
import { I, Icon } from './ui';

export type NoticeEmbed =
  | { kind: 'image'; image: string; alt: string }
  | { kind: 'link'; title: string; url: string };

/** 그림 id → 가로·세로 (BE가 올릴 때 기록). 없으면(모르는 그림) 크기 없이 그린다 — 임의 비율로 그림을 찌그러뜨리지 않는다 */
export type NoticeImageSizes = Record<string, { width: number; height: number }>;

export type NoticeBody = {
  body: string;
  embeds: NoticeEmbed[];
  imageSizes?: NoticeImageSizes;
  cta: { label: string; url: string } | null;
};

/** 링크 누르기: 사이트 안 경로는 앱 안 이동, 바깥은 새 창(데스크톱 앱은 기본 브라우저). 관리자 미리 보기는 openLink로 바꿔 끼운다 */
export function openNoticeLink(url: string) {
  if (url.startsWith('/')) go(url);
  else void openExternal(url).catch(reportPlatformError);
}

type Props = {
  notice: NoticeBody;
  /** 그림 id → 주소 (사용자 API와 관리자 API의 경로가 다르다) */
  imageUrl: (id: string) => string;
  openLink?: (url: string) => void;
  /** 그림·링크를 보일지 (홈 띠는 본문만 짧게) */
  compact?: boolean;
};

export function NoticeContent({ notice, imageUrl, openLink = openNoticeLink, compact = false }: Props) {
  const click = (url: string) => (e: MouseEvent) => {
    e.preventDefault();
    openLink(url);
  };
  // 홈 띠: 꾸밈을 뺀 글자만 두 줄 (표·코드 블록이 좁은 띠에서 깨지지 않게). 전체는 '자세히' 창에서 본다
  if (compact) return <p className="notice-content notice-content--plain">{plainText(notice.body)}</p>;

  // 글자 조각 → React 요소. 링크는 safeHref를 거친 주소만, 그림은 올린 공지 그림 id만 온다 (markdown.ts)
  const spans = (list: Inline[]): ReactNode[] =>
    list.map((n, i) => {
      switch (n.t) {
        case 'text':
          return n.v;
        case 'b':
          return <strong key={i}>{spans(n.c)}</strong>;
        case 'i':
          return <em key={i}>{spans(n.c)}</em>;
        case 's':
          return <s key={i}>{spans(n.c)}</s>;
        case 'code':
          return <code key={i}>{n.v}</code>;
        case 'img':
          return <NoticeImg key={i} id={n.id} alt={n.alt} imageUrl={imageUrl} sizes={notice.imageSizes} />;
        default:
          return (
            <a key={i} href={n.href} onClick={click(n.href)}>
              {spans(n.c)}
            </a>
          );
      }
    });
  const lines = (ls: Inline[][]) =>
    ls.map((line, j) => (
      <span key={j}>
        {j > 0 && <br />}
        {spans(line)}
      </span>
    ));
  // 목록 항목이 글 한 문단뿐이면 <p> 없이 바로 (항목 사이가 벌어지지 않게)
  const item = (c: Block[]) => (c.length && c[0].t === 'p' ? [<Fragment key="p">{lines(c[0].lines)}</Fragment>, ...render(c.slice(1))] : render(c));
  // 공지 제목이 창 머리(h2)에 있으므로 본문 # 은 h3부터 (화면 읽기 프로그램의 제목 순서가 맞게)
  const H = ['h3', 'h4', 'h5', 'h6'] as const;
  function render(list: Block[]): ReactNode[] {
    return list.map((b, i) => {
      switch (b.t) {
        case 'h': {
          const Tag = H[b.level - 1];
          return <Tag key={i}>{spans(b.c)}</Tag>;
        }
        case 'p':
          return <p key={i}>{lines(b.lines)}</p>;
        case 'code':
          return (
            <pre key={i} className="notice-content__code" data-lang={b.lang || undefined}>
              <code>{b.v}</code>
            </pre>
          );
        case 'quote':
          return <blockquote key={i}>{render(b.c)}</blockquote>;
        case 'hr':
          return <hr key={i} />;
        case 'table':
          return (
            // 넓은 표는 칸 안에서 가로로 밀어 본다 (창 밖으로 넘치지 않게)
            <div key={i} className="notice-content__table" role="region" aria-label="표" tabIndex={0}>
              <table>
                <thead>
                  <tr>
                    {b.head.map((c, k) => (
                      <th key={k} scope="col" style={{ textAlign: b.align[k] ?? undefined }}>
                        {spans(c)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((r, j) => (
                    <tr key={j}>
                      {r.map((c, k) => (
                        <td key={k} style={{ textAlign: b.align[k] ?? undefined }}>
                          {spans(c)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        default: {
          const items = b.items.map((it, j) => (
            <li key={j} className={it.task === null ? undefined : 'notice-content__task'}>
              {/* 할 일 표시는 읽기만: 사용자가 눌러 바꿀 수 있는 것처럼 보이지 않게 체크 그림으로 */}
              {it.task !== null && (
                <>
                  <Icon d={it.task ? I.check : BOX} className="notice-content__check" />
                  <span className="visually-hidden">{it.task ? '끝남: ' : '남음: '}</span>
                </>
              )}
              {item(it.c)}
            </li>
          ));
          return b.t === 'ul' ? (
            <ul key={i}>{items}</ul>
          ) : (
            <ol key={i} start={b.start === 1 ? undefined : b.start}>
              {items}
            </ol>
          );
        }
      }
    });
  }

  return (
    <div className="notice-content">
      {render(parseMarkdown(notice.body))}

      {notice.embeds.map((e, i) => (
        <Embed key={i} embed={e} imageUrl={imageUrl} sizes={notice.imageSizes} onLink={click} />
      ))}

      {notice.cta && safeHref(notice.cta.url) && (
        <div className="actions actions--start">
          <a className="btn btn--small" href={notice.cta.url} onClick={click(notice.cta.url)}>
            {notice.cta.label}
            <Icon d={notice.cta.url.startsWith('/') ? I.chevronRight : I.external} />
          </a>
        </div>
      )}
    </div>
  );
}

// 빈 네모 (할 일 '남음')
const BOX = 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z';

function Embed({
  embed: e,
  imageUrl,
  sizes,
  onLink,
}: {
  embed: NoticeEmbed;
  imageUrl: (id: string) => string;
  sizes?: NoticeImageSizes;
  onLink: (url: string) => (ev: MouseEvent) => void;
}) {
  if (e.kind === 'image') return <NoticeImg id={e.image} alt={e.alt} imageUrl={imageUrl} sizes={sizes} />;
  const href = safeHref(e.url);
  if (!href) return null;
  return (
    <a className="notice-content__link" href={href} onClick={onLink(href)}>
      <Icon d={isVideoUrl(href) ? PLAY : I.link} />
      <span>{e.title}</span>
      <Icon d={href.startsWith('/') ? I.chevronRight : I.external} />
    </a>
  );
}

/**
 * 공지 그림. 크기를 알면 width·height를 붙인다: CSS(width:100%; height:auto)와 함께 브라우저가 받기 전에 같은 비율로
 * 자리를 잡아 아래 글·단추가 밀려 내려가지 않는다(CLS). 실제 비율이라 그림이 찌그러지지 않는다
 */
function NoticeImg({ id, alt, imageUrl, sizes }: { id: string; alt: string; imageUrl: (id: string) => string; sizes?: NoticeImageSizes }) {
  const size = sizes?.[id];
  return <img className="notice-content__img" src={imageUrl(id)} alt={alt} width={size?.width} height={size?.height} loading="lazy" decoding="async" />;
}

// 재생 세모 (영상 링크 표시용 아이콘). 썸네일 그림을 받지 않는다: 바깥 서버에 요청이 가지 않게
const PLAY = 'M8 5v14l11-7z';
/** 유튜브·비메오 주소인지 (아이콘만 바꾼다. 여는 방법은 다른 링크와 같다) */
function isVideoUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^(www\.|m\.)/, '');
    return ['youtube.com', 'youtu.be', 'vimeo.com'].includes(host);
  } catch {
    return false;
  }
}
