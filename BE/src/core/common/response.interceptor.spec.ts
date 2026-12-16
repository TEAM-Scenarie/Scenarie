import { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { ResponseInterceptor } from './response.interceptor';

describe('ResponseInterceptor', () => {
  const interceptor = new ResponseInterceptor();
  const ctx = {} as ExecutionContext;
  const run = (value: unknown) =>
    lastValueFrom(interceptor.intercept(ctx, { handle: () => of(value) } as CallHandler));

  it('일반 응답은 { data }로 감싼다', async () => {
    await expect(run({ id: 'a' })).resolves.toEqual({ data: { id: 'a' } });
  });

  it('페이지 응답은 { data, meta }로 감싼다', async () => {
    await expect(run({ items: [1, 2], page: 1, size: 20, total: 2 })).resolves.toEqual({
      data: [1, 2],
      meta: { page: 1, size: 20, total: 2 },
    });
  });
});
