// 파일 다운로드 서명 URL(core/common/utils/signed-url.ts)과 공유 링크 열람 토큰의 비밀키를 정한다.
//
// [왜 ConfigService.get 결과를 그대로 쓰지 않나?]
//   .env.example은 "FILE_URL_SECRET=" 처럼 값을 비워 두고 "비우면 JWT_ACCESS_SECRET에서 파생"이라고 안내한다.
//   이 빈 값은 docker-compose의 env_file이나 Prisma 클라이언트가 읽어 들인 .env를 통해 process.env에 ''로 들어온다.
//   env.validation.ts는 ''를 "없음(undefined)"으로 바꾸지만, @nestjs/config의 ConfigService.get은
//   검증된 값이 undefined이면 process.env의 원래 값('')을 대신 돌려준다.
//   그래서 `get('FILE_URL_SECRET') ?? 파생값` 은 ''를 그대로 남기고(''는 null·undefined가 아님),
//   빈 문자열이 서명 키가 되어 누구나 같은 서명을 계산할 수 있게 된다.
//   여기서는 빈 값·공백뿐인 값을 모두 "설정하지 않음"으로 보고, 실제로 쓰는 키가 32자 이상인지 한 번 더 확인한다.
import { ConfigService } from '@nestjs/config';
import { Env } from './env.validation';

// HMAC 키로 받아들이는 최소 길이. env.validation.ts의 FILE_URL_SECRET·JWT_ACCESS_SECRET 규칙과 같다
export const MIN_SIGNING_SECRET_LENGTH = 32;

/**
 * 운영자가 FILE_URL_SECRET에 직접 넣은 값. 비어 있거나 공백뿐이면 undefined (→ 호출하는 쪽이 JWT 비밀키에서 파생한다).
 * 값이 있는데 32자보다 짧으면 서버를 띄우지 않는다 (검증을 거치지 않고 process.env에서 온 값까지 막기 위해).
 */
export function configuredFileUrlSecret(config: ConfigService<Env, true>): string | undefined {
  const raw: unknown = config.get('FILE_URL_SECRET', { infer: true });
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  assertSigningSecret('FILE_URL_SECRET', raw);
  return raw;
}

/** 서명에 쓸 키가 충분히 긴지 확인한다. 짧거나 빈 키로는 서명을 만들지 않는다 (시작할 때 바로 실패) */
export function assertSigningSecret(name: string, secret: string): void {
  if (secret.length < MIN_SIGNING_SECRET_LENGTH) {
    throw new Error(`${name}: 서명 키는 ${MIN_SIGNING_SECRET_LENGTH}자 이상이어야 합니다.`);
  }
}
