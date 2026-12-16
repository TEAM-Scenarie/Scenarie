// 사이트 공지 규칙 (순수 함수, site-notice.rules.spec.ts).
//
// [왜 서버에서 주소를 다시 확인하나?]
//   공지는 모든 사용자의 홈에 뜬다. 관리자 화면에서 고른 값이라도 서버가 믿고 그대로 내보내면,
//   javascript: 링크가 모든 사용자 화면에 박힐 수 있다. 그래서 저장할 때 모양을 한 번 더 정한다:
//     - 링크·단추 주소: https:// 이거나 우리 사이트 안 경로('/'로 시작, '//'는 아님)만
//     - 영상: 따로 넣지 않고 링크로 건다 (유튜브 주소 링크 카드). 공지 화면에 외부 플레이어(iframe)를 넣지 않아 CSP에 남의 사이트를 열 필요가 없다
//     - 그림: 우리가 받아 줄여 둔 그림(site_notice_images)의 id만
import type { PlanEdition } from '../plans/plan.rules';

export const NOTICE_EDITIONS: readonly PlanEdition[] = ['FREE', 'PRO', 'MAX', 'ENTERPRISE'];
/** 공지 하나에 붙일 수 있는 것 수. 홈 화면이 길어지지 않게 */
export const MAX_EMBEDS = 6;

/** 저장하는 붙임 모양 (site_notices.embeds의 한 칸) */
export type NoticeEmbed =
  { kind: 'image'; image: string; alt: string } | { kind: 'link'; title: string; url: string };

/** 링크로 열어도 되는 주소인지: https 또는 우리 사이트 안 경로 */
export function isSafeUrl(url: string): boolean {
  // 따옴표·꺾쇠가 든 주소는 정상일 일이 없다 (화면 FE2 core/markdown.ts safeHref와 같은 규칙)
  if (url.length > 500 || /[\s"'<>`]/.test(url)) return false;
  if (url.startsWith('/')) return !url.startsWith('//') && !url.startsWith('/\\');
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password;
  } catch {
    return false;
  }
}

const str = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim().length <= max ? v.trim() : null;

/**
 * 관리자 화면이 보낸 붙임 목록 → 저장할 모양. 틀린 칸이 있으면 { error } (첫 번째 문제만).
 *   받는 모양: { kind:'image', image, alt? } · { kind:'link', title, url } (영상은 유튜브 주소 링크로)
 */
export function normalizeEmbeds(input: unknown): { embeds: NoticeEmbed[] } | { error: string } {
  if (input === undefined || input === null) return { embeds: [] };
  if (!Array.isArray(input)) return { error: '붙임 목록 모양이 맞지 않아요.' };
  if (input.length > MAX_EMBEDS)
    return { error: `이미지·링크는 ${MAX_EMBEDS}개까지 붙일 수 있어요.` };
  const out: NoticeEmbed[] = [];
  for (const raw of input as unknown[]) {
    if (!raw || typeof raw !== 'object') return { error: '붙임 모양이 맞지 않아요.' };
    const e = raw as Record<string, unknown>;
    if (e.kind === 'image') {
      const image = str(e.image, 26);
      if (!image || !/^[0-9A-Z]{26}$/.test(image)) return { error: '이미지를 다시 올려 주세요.' };
      out.push({ kind: 'image', image, alt: str(e.alt, 100) ?? '' });
    } else if (e.kind === 'link') {
      const title = str(e.title, 100);
      const url = str(e.url, 500);
      if (!title) return { error: '링크 이름을 적어 주세요 (100자까지).' };
      if (!url || !isSafeUrl(url))
        return {
          error: '링크 주소는 https:// 로 시작하거나 / 로 시작하는 사이트 안 경로여야 해요.',
        };
      out.push({ kind: 'link', title, url });
    } else {
      return { error: '이미지·링크만 붙일 수 있어요. 영상은 유튜브 주소를 링크로 붙여 주세요.' };
    }
  }
  return { embeds: out };
}

/** 받는 사람 목록이 맞는지 (빈 배열 = 모두) */
export function normalizeAudience(input: unknown): PlanEdition[] | null {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return null;
  const set = new Set<PlanEdition>();
  for (const v of input as unknown[]) {
    if (!NOTICE_EDITIONS.includes(v as PlanEdition)) return null;
    set.add(v as PlanEdition);
  }
  // 네 판을 다 고른 것은 '모두'와 같다: 새 판이 생겨도 빠지지 않게 빈 배열로 둔다
  return set.size === NOTICE_EDITIONS.length ? [] : NOTICE_EDITIONS.filter((e) => set.has(e));
}

/** 이 판의 사람에게 보이는 공지인지 */
export const audienceIncludes = (audience: unknown, edition: PlanEdition): boolean =>
  !Array.isArray(audience) || audience.length === 0 || (audience as unknown[]).includes(edition);

/** 저장된 embeds에서 그림 id들 (공지 저장 때 그림을 이 공지에 묶는다) */
export const imageIdsOf = (embeds: NoticeEmbed[]): string[] =>
  embeds.flatMap((e) => (e.kind === 'image' ? [e.image] : []));

// 본문 마크다운의 그림: ![설명](image:<그림 id 26자>). 화면(FE2 core/markdown.ts)은 이 모양만 그림으로 그린다 —
// 바깥 그림 주소는 CSP(img-src 'self')에 막히고 추적 픽셀이 될 수 있어 받지 않는다. 그래서 서버는 본문이 가리키는 그림도
// 붙임 그림처럼 이 공지에 묶어 둔다 (안 묶으면 공지 그림 주소가 '쓰이지 않는 그림'으로 남는다)
const BODY_IMAGE = /!\[[^\]\n]*\]\(image:([0-9A-Z]{26})\)/g;
export const bodyImageIds = (body: string): string[] =>
  [...body.matchAll(BODY_IMAGE)].map((m) => m[1]);
