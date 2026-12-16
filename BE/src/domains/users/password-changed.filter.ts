// 비밀번호 변경·설정 API(PATCH·POST /me/password)에만 붙이는 오류 필터.
// 같은 세션이 방금 비밀번호를 바꿔서 이 요청의 Access Token이 낡은 경우, 401 UNAUTHORIZED를 409 PASSWORD_ALREADY_CHANGED로 바꾼다.
// 왜 필요한지와 보안상 괜찮은 이유는 recent-password-change.ts 상단 주석.
//
// [가드가 아니라 오류 필터인 이유]
//   두 번째 요청을 거절하는 곳은 전역 인증 가드(jwt-auth.guard.ts)와 비밀번호 변경 처리(user.service.ts changePassword) 두 군데다.
//   전역 가드는 모든 API에 걸리므로 거기에 이 API만의 예외를 넣지 않고, 이 API에 붙인 필터가 "나가는 401"만 보고 바꾼다.
//   Nest는 가드에서 던진 예외도 그 API에 붙은 필터로 보낸다. 요청을 받아들이는 판단(가드)은 그대로이고, 오류 종류만 바뀐다.
// [바꾸는 조건] 모두 맞아야 한다
//   1) 오류가 401 UNAUTHORIZED (토큰 만료 TOKEN_EXPIRED 등 다른 오류는 그대로)
//   2) 요청의 Access Token 서명이 맞고 만료되지 않았음 (위조한 토큰으로는 기록을 맞춰 볼 수 없다)
//   3) 그 토큰의 사용자·세션이 RECENT_PASSWORD_CHANGE_MS(10초) 안에 비밀번호를 바꿨고, 토큰 버전이 그 변경 바로 전 버전
//   아니면 받은 오류를 그대로 전역 오류 필터의 형식으로 내보낸다.
import { ArgumentsHost, Catch, ExceptionFilter, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { AccessTokenPayload } from '../../core/common/guards/jwt-auth.guard';
import { AllExceptionsFilter, AppException, ErrorBody } from '../../core/errors';
import { readBearer } from '../auth/auth-cookies';
import { UserService } from './user.service';

@Catch(AppException) // AppException만 받는다. 그 밖의 예외(요청 수 제한 429 등)는 전역 필터로 바로 간다
@Injectable()
export class PasswordChangedFilter implements ExceptionFilter {
  // 응답 형식은 전역 오류 필터와 같아야 하므로 같은 필터에 넘긴다 (이 필터가 고르면 전역 필터는 따로 불리지 않는다)
  private readonly fallback = new AllExceptionsFilter();

  constructor(
    private readonly jwt: JwtService,
    private readonly users: UserService,
  ) {}

  catch(exception: AppException, host: ArgumentsHost): void {
    const req = host.switchToHttp().getRequest<Request>();
    this.fallback.catch(this.isRepeat(exception, req) ? alreadyChanged() : exception, host);
  }

  /** 위 [바꾸는 조건] */
  private isRepeat(exception: AppException, req: Request): boolean {
    if ((exception.getResponse() as ErrorBody).code !== 'UNAUTHORIZED') return false;
    const token = readBearer(req);
    if (!token) return false;
    let payload: Partial<AccessTokenPayload>;
    try {
      payload = this.jwt.verify<AccessTokenPayload>(token); // 서명·만료 확인 (가드와 같은 설정)
    } catch {
      return false;
    }
    const { sub, sid, ver } = payload;
    if (typeof sub !== 'string' || typeof sid !== 'string' || typeof ver !== 'number') return false;
    return this.users.isRepeatOfRecentPasswordChange(sub, sid, ver);
  }
}

const alreadyChanged = () =>
  new AppException(
    'PASSWORD_ALREADY_CHANGED',
    '비밀번호가 방금 바뀌었어요. 바뀐 비밀번호로 다시 로그인해 주세요.',
  );
