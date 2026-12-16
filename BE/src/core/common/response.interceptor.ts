// 성공 응답을 공통 형식으로 감싸는 전역 인터셉터. (main.ts에서 등록)
//
// [응답 형식]
//   일반:   { "data": { ... } }
//   페이지: { "data": [ ... ], "meta": { "page": 1, "size": 20, "total": 57 } }
//
// [컨트롤러에서는 어떻게 쓰나?]
//   감쌀 필요 없이 결과만 return 하면 된다.
//     return user;                                   → { data: user }
//     return { items, page, size, total };            → { data: items, meta: { page, size, total } }
//     return; (+ @HttpCode(204))                       → 바디 없음
//
// 오류 응답 { error: ... } 은 여기가 아니라 core/errors/all-exceptions.filter.ts가 만든다.
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  StreamableFile,
} from '@nestjs/common';
import { Observable, map } from 'rxjs';

/** 목록 API가 반환하는 모양. 이 모양이면 meta를 붙여준다 */
export interface Paginated<T> {
  items: T[];
  page: number; // 1부터 시작
  size: number; // 한 페이지 개수
  total: number; // 전체 개수 (프론트 페이지네이션 계산용)
}

function isPaginated(v: unknown): v is Paginated<unknown> {
  return typeof v === 'object' && v !== null && 'items' in v && 'total' in v && 'page' in v;
}

@Injectable()
export class ResponseInterceptor implements NestInterceptor {
  intercept(_ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    // next.handle(): 컨트롤러 메서드를 실행하고, 그 반환값을 스트림(Observable)으로 돌려준다.
    // .pipe(map(...)): 그 반환값을 응답으로 보내기 직전에 한 번 가공한다.
    return next.handle().pipe(
      map((result: unknown) => {
        if (result === undefined) return undefined; // 204 No Content 등 바디가 없는 응답
        // 파일 다운로드(StreamableFile)는 감싸면 안 된다. 그대로 넘겨야 Nest가 바이트를 흘려보낸다
        if (result instanceof StreamableFile) return result;
        if (isPaginated(result)) {
          // 페이지 정보 밖의 값(예: 알림 목록의 unread)도 meta에 함께 옮긴다
          const { items, page, size, total, ...extra } = result;
          return { data: items, meta: { page, size, total, ...extra } };
        }
        return { data: result };
      }),
    );
  }
}
