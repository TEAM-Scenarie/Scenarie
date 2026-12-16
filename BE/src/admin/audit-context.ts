// 감사 기록에 붙일 "이 요청이 무엇이었나" 정보: 요청 id·브라우저 요약. 순수 함수는 audit-context.spec.ts.
//
// [왜 AsyncLocalStorage인가]
//   감사 기록을 남기는 곳이 30곳이 넘는다(admin*.controller·service). 곳마다 req를 넘기게 바꾸면 모양이 다 바뀌고
//   하나라도 빠뜨리면 그 기록만 비어 있다. 관리자 서버 main.ts의 미들웨어가 요청마다 한 번 이 저장소를 열고,
//   AdminAuditService.write가 여기서 꺼내 붙인다. 요청 밖(CLI·워커)에서 남기면 둘 다 null이다.
// [요청 id]
//   앞단(Caddy)이 X-Request-Id를 붙여 오면 그것을, 없으면 새로 만든다. 응답 헤더로도 돌려줘 화면 오류와 기록을 이어 찾게 한다.
//   바깥에서 온 값은 글자 모양·길이를 검사해 로그·DB에 이상한 글자가 들어가지 않게 한다
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface AuditRequestContext {
  requestId: string;
  userAgent: string | null;
}

export const auditContext = new AsyncLocalStorage<AuditRequestContext>();

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** 브라우저 원문 UA → 'Chrome 131 · Windows' 같은 짧은 요약 (모르면 앞 60자) */
export function summarizeUserAgent(ua: string | undefined | null): string | null {
  if (!ua) return null;
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad|iOS/.test(ua)
        ? 'iOS'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  // 순서가 중요하다: Edge·Opera·Whale은 UA에 Chrome도 함께 적고, Chrome은 Safari도 함께 적는다
  const browsers: [string, RegExp][] = [
    ['Edge', /Edg\/(\d+)/],
    ['Whale', /Whale\/(\d+)/],
    ['Opera', /OPR\/(\d+)/],
    ['Samsung Internet', /SamsungBrowser\/(\d+)/],
    ['Firefox', /Firefox\/(\d+)/],
    ['Chrome', /Chrome\/(\d+)/],
    ['Safari', /Version\/(\d+).*Safari/],
  ];
  const hit = browsers.map(([name, re]) => [name, re.exec(ua)?.[1]] as const).find(([, v]) => v);
  if (!hit && !os) return ua.slice(0, 60);
  return [hit ? `${hit[0]} ${hit[1]}` : null, os].filter(Boolean).join(' · ').slice(0, 120);
}

/** 관리자 서버 미들웨어: 요청마다 감사 맥락을 연다 (main.ts) */
export function auditContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const given = req.headers['x-request-id'];
  const requestId = typeof given === 'string' && REQUEST_ID.test(given) ? given : randomUUID();
  res.setHeader('X-Request-Id', requestId);
  auditContext.run({ requestId, userAgent: summarizeUserAgent(req.headers['user-agent']) }, next);
}

/**
 * 바꾸기 전·후에서 실제로 달라진 칸만 { 칸: { from, to } }로 (감사 기록의 '무엇을 바꿨나').
 * keys를 주면 그 칸만 본다. 비교는 JSON 글자로 해서 배열·날짜도 같은 규칙으로 본다
 */
export function changesOf(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown>,
  keys: readonly string[] = Object.keys(after),
): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of keys) {
    if (!(k in after)) continue; // 보내지 않은 칸은 바꾸지 않은 칸이다
    const from = before?.[k] ?? null;
    const to = after[k] ?? null;
    if (JSON.stringify(from) !== JSON.stringify(to)) out[k] = { from, to };
  }
  return out;
}
