// 파일 서명 URL 비밀키 (file-url-secret.ts) 단위 테스트
//
// .env.example처럼 "FILE_URL_SECRET=" 를 빈 값으로 둔 경우를 실제 ConfigModule(app.module.ts와 같은 설정)로 재현한다.
// 검증된 값은 undefined지만 ConfigService.get은 process.env의 ''를 돌려주므로, 그 ''가 서명 키가 되지 않는지 확인한다.
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createHmac } from 'node:crypto';
import { sha256 } from '../common/utils/crypto';
import { FileService } from '../../domains/files/file.service';
import { ShareLinkService } from '../../domains/share-links/share-link.service';
import { Env, validateEnv } from './env.validation';
import { assertSigningSecret, configuredFileUrlSecret } from './file-url-secret';

const JWT = 'jwt-secret-jwt-secret-jwt-secret-jwt-secret';

async function configWith(env: Record<string, string | undefined>) {
  const saved = { ...process.env };
  Object.assign(process.env, {
    DATABASE_URL: 'mysql://user:pass@127.0.0.1:3306/db',
    JWT_ACCESS_SECRET: JWT,
  });
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        cache: true,
        ignoreEnvFile: true,
        validate: validateEnv,
      }),
    ],
  }).compile();
  const config = moduleRef.get<ConfigService<Env, true>>(ConfigService);
  // process.env는 테스트가 끝나면 원래대로 돌린다. ConfigService.get은 읽을 때 process.env를 보므로 확인은 restore 전에 끝낸다
  const restore = () => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  };
  return { config, restore };
}

const fileService = (config: ConfigService<Env, true>) =>
  new FileService(null as never, null as never, null as never, null as never, config);

const emptyKeyArchiveSig = (did: string, exp: number) =>
  createHmac('sha256', '').update(`delivery:${did}:zip:${exp}`).digest('base64url');

describe('configuredFileUrlSecret', () => {
  it('FILE_URL_SECRET이 빈 값이면 설정하지 않은 것으로 보고, 파일 서명 키는 JWT 비밀키에서 파생한다', async () => {
    const { config, restore } = await configWith({ FILE_URL_SECRET: '' });
    try {
      // 바탕: ConfigService.get은 빈 문자열을 그대로 돌려주거나(@nestjs/config 11) 값 없음으로 돌려준다(12). 어느 쪽도 키로 쓰면 안 된다
      expect(['', undefined]).toContain(config.get('FILE_URL_SECRET', { infer: true }));
      expect(configuredFileUrlSecret(config)).toBeUndefined();

      const files = fileService(config);
      const secret = (files as unknown as { urlSecret: string }).urlSecret;
      expect(secret).toBe(sha256(`file-url:${JWT}`));
      expect(secret.length).toBeGreaterThanOrEqual(32);

      // 빈 키로 계산한 서명은 통과하지 않는다
      const exp = Math.floor(Date.now() / 1000) + 60;
      expect(files.verifyArchiveUrl('01DELIVERY', exp, emptyKeyArchiveSig('01DELIVERY', exp))).toBe(
        false,
      );
      // 서버가 발급한 서명은 통과한다
      const issued = new URL(files.signedArchiveUrl('01DELIVERY').url);
      expect(
        files.verifyArchiveUrl(
          '01DELIVERY',
          Number(issued.searchParams.get('exp')),
          issued.searchParams.get('sig')!,
        ),
      ).toBe(true);
    } finally {
      restore();
    }
  });

  it('FILE_URL_SECRET이 빈 값이면 공유 링크 열람 키도 JWT 비밀키에서 만든다 (빈 값에서 만든 고정 키가 아니다)', async () => {
    const { config, restore } = await configWith({ FILE_URL_SECRET: '' });
    try {
      const links = new ShareLinkService(
        null as never,
        null as never,
        null as never,
        null as never,
        null as never,
        null as never,
        config,
        null as never,
      );
      const key = (links as unknown as { accessSecret: string }).accessSecret;
      expect(key).not.toBe(sha256('share-access:'));
      expect(key).toBe(sha256(`share-access:${JWT}`));
    } finally {
      restore();
    }
  });

  it('FILE_URL_SECRET을 넣으면 그 값을 그대로 쓴다', async () => {
    const own = 'file-url-secret-file-url-secret-file-url';
    const { config, restore } = await configWith({ FILE_URL_SECRET: own });
    try {
      expect(configuredFileUrlSecret(config)).toBe(own);
      expect((fileService(config) as unknown as { urlSecret: string }).urlSecret).toBe(own);
    } finally {
      restore();
    }
  });

  it('검증을 거치지 않은 설정에서도 공백뿐인 값은 없는 것으로, 짧은 값은 거절한다', () => {
    const fake = (v: unknown) => ({ get: () => v }) as unknown as ConfigService<Env, true>;
    expect(configuredFileUrlSecret(fake('   '))).toBeUndefined();
    expect(configuredFileUrlSecret(fake(undefined))).toBeUndefined();
    expect(() => configuredFileUrlSecret(fake('short'))).toThrow(/FILE_URL_SECRET/);
    expect(() => assertSigningSecret('X', '')).toThrow(/32자 이상/);

    // 서비스도 같은 규칙을 따르는지 확인한다: 함수만 맞고 서비스가 ConfigService 값을 그대로 쓰면
    // 공백뿐인 키("   ")나 짧은 키로 서명하게 되므로, 키 이름별로 값을 돌려주는 설정으로 서비스를 직접 만든다
    const env = (values: Record<string, string>) =>
      ({ get: (key: string) => values[key] }) as unknown as ConfigService<Env, true>;
    const blank = env({ FILE_URL_SECRET: '   ', JWT_ACCESS_SECRET: JWT });
    expect((fileService(blank) as unknown as { urlSecret: string }).urlSecret).toBe(
      sha256(`file-url:${JWT}`),
    );
    // 짧은 키는 서버가 뜨는 시점(서비스 생성)에 바로 실패한다. 짧은 키로 서명 URL을 발급하지 않는다
    expect(() => fileService(env({ FILE_URL_SECRET: 'short', JWT_ACCESS_SECRET: JWT }))).toThrow(
      /FILE_URL_SECRET/,
    );
  });
});
