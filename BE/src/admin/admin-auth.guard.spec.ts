// 관리자 가드가 로그인한 관리자의 요청을 거절할 때도 접속 기록을 남기는지 (가드에서 던지면 조회 기록 인터셉터가 돌지 않는다)
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AdminAccessLogInterceptor } from './admin-access-log.interceptor';
import { AdminAuthGuard } from './admin-auth.guard';
import { AdminAuthService } from './admin-auth.service';
import { ROLES_KEY } from './admin-policy';

describe('AdminAuthGuard: 거절도 접속 기록', () => {
  it('SUPPORT가 OWNER 전용 화면을 부르면 403을 기록하고 거절한다', async () => {
    const actor = { id: 1, role: 'SUPPORT', mustChangePassword: false, totpEnabled: true };
    const auth = { resolve: jest.fn().mockResolvedValue(actor) } as unknown as AdminAuthService;
    const record = jest.fn().mockResolvedValue(undefined);
    const accessLog = { record } as unknown as AdminAccessLogInterceptor;
    const reflector = {
      getAllAndOverride: (key: string) => (key === ROLES_KEY ? ['OWNER'] : undefined),
    } as unknown as Reflector;
    const req = { method: 'GET', headers: {}, cookies: { scn_admin: 'x' }, ip: '127.0.0.1' };
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => null,
      getClass: () => null,
    } as unknown as ExecutionContext;

    await expect(
      new AdminAuthGuard(reflector, auth, accessLog).canActivate(ctx),
    ).rejects.toMatchObject({ status: 403 });
    expect(record).toHaveBeenCalledWith(req, 403, null);
  });
});
