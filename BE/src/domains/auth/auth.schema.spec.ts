// 인증 요청 형식 (auth.schema.ts) 단위 테스트: 이메일을 한 가지 표기로 맞추고, 받을 수 없는 주소는 400으로 거부하는지
import { plainToInstance } from 'class-transformer';
import { getMetadataStorage, validate } from 'class-validator';
import { readdirSync } from 'node:fs';
import * as path from 'node:path';
import { EmailDto, LoginDto, SignupDto, TermsConsentDto } from './auth.schema';

/** 전역 ValidationPipe와 같은 순서: 변환(@Transform) → 검증 */
const check = async <T extends object>(cls: new () => T, body: object) => {
  const dto = plainToInstance(cls, body);
  const errors = await validate(dto);
  return { dto, errors: errors.flatMap((e) => Object.values(e.constraints ?? {})) };
};

/** 이메일만 빼고 통과하는 가입 요청 */
const signup = (email: unknown) => ({
  email,
  password: 'candle-sunset-42',
  name: '홍길동',
  agreeTerms: true,
  agreePrivacy: true,
});

// 계정 이메일로 받지 않는 입력. 가입·로그인·재발송·비밀번호 찾기가 모두 같은 이유로 거부해야 한다
const INVALID_EMAILS = [
  '',
  '@',
  'plainaddress',
  'qa@@example.com',
  'a b@example.com',
  'x@localhost', // 점 없는 도메인
  'hóng@example.com', // @ 앞부분의 악센트 글자
  '홍길동@example.com', // @ 앞부분의 한글
  'vic\u200Btim@example.com', // 폭 없는 공백
  'a\u202Eb@example.com', // 글자 방향을 바꾸는 제어 문자
  'hong@exam\u00ADple.com', // 소프트 하이픈
  'a\tb@example.com', // 탭
  'user@example.com,',
  'a@example.com, b@example.com; c@example.com', // 여러 주소
  '"Name" <x@example.com>', // 이름이 붙은 표기
  'a@example.com\r\nBcc: b@example.com', // 줄바꿈으로 이은 머리글
  'qa@example.com.', // 끝에 점이 붙은 도메인
  'qa@foo.invalid.', // 끝에 점을 붙여 예약 도메인 검사를 비켜 가는 표기
  `${'a'.repeat(250)}@example.com`, // 255자 초과
];

describe('EmailDto / LoginDto 이메일 규칙', () => {
  it('대소문자·앞뒤 공백·전각 문자만 다른 표기는 같은 주소로 맞춘다', async () => {
    for (const email of [' Hong@Example.com ', 'ｈong@example.com', 'HONG@ＥXAMPLE.COM']) {
      const { dto, errors } = await check(LoginDto, { email, password: 'x' });
      expect(errors).toEqual([]);
      expect(dto.email).toBe('hong@example.com');
    }
  });

  it('@ 앞부분에 악센트 글자가 있거나 보이지 않는 글자가 든 주소는 형식 오류다 (응답 문구는 그대로)', async () => {
    for (const email of [
      'hóng@example.com',
      'vic​tim@example.com',
      'hong@exam​ple.com',
      'hong@exam­ple.com',
    ]) {
      const { errors } = await check(EmailDto, { email });
      expect(errors).toEqual(['email must be an email']);
    }
  });

  it('한글 도메인 주소는 그대로 받는다', async () => {
    const { dto, errors } = await check(EmailDto, { email: 'user@한국.kr' });
    expect(errors).toEqual([]);
    expect(dto.email).toBe('user@한국.kr');
  });
});

describe('SignupDto 이메일 규칙 (로그인과 같은 규칙 + 예약 도메인 거부)', () => {
  it('형식이 아닌 주소·여러 주소·보이지 않는 글자·끝에 점이 붙은 도메인은 모두 거부한다', async () => {
    for (const email of INVALID_EMAILS) {
      const { errors } = await check(SignupDto, signup(email));
      // 어떤 입력이 통과했는지 바로 보이게 입력을 같이 비교한다
      expect({ email, rejected: errors.length > 0 }).toEqual({ email, rejected: true });
      // 같은 입력은 로그인·재발송·비밀번호 찾기(EmailDto)에서도 거부된다 → 가입만 되고 로그인은 안 되는 계정이 생기지 않는다
      const login = await check(EmailDto, { email });
      expect({ email, rejected: login.errors.length > 0 }).toEqual({ email, rejected: true });
    }
  });

  it('형식 검사는 로그인과 같은 문구로 알려 주고, 예약된 .invalid 도메인은 따로 거부한다', async () => {
    expect((await check(SignupDto, signup('qa@@example.com'))).errors).toContain(
      'email must be an email',
    );
    expect((await check(SignupDto, signup('qa@foo.invalid'))).errors).toEqual([
      '사용할 수 없는 이메일 도메인이에요.',
    ]);
  });

  it('로그인과 같은 표기로 맞춘 뒤 받는다', async () => {
    const { dto, errors } = await check(SignupDto, signup(' ＨONG@Example.com '));
    expect(errors).toEqual([]);
    expect(dto.email).toBe('hong@example.com');
  });
});

describe('약관·개인정보 동의 (SignupDto, TermsConsentDto)', () => {
  it('둘 다 true여야 통과하고, 하나라도 빠지거나 false면 거부한다', async () => {
    const ok = signup('hong@example.com');
    expect((await check(SignupDto, ok)).errors).toEqual([]);
    expect((await check(TermsConsentDto, { agreeTerms: true, agreePrivacy: true })).errors).toEqual(
      [],
    );
    for (const consent of [
      { agreeTerms: true },
      { agreePrivacy: true },
      { agreeTerms: true, agreePrivacy: false },
      { agreeTerms: 'true', agreePrivacy: true }, // 문자열 "true"도 받지 않는다
    ]) {
      expect({
        consent,
        rejected: (await check(TermsConsentDto, consent)).errors.length > 0,
      }).toEqual({ consent, rejected: true });
      const account = { email: ok.email, password: ok.password, name: ok.name };
      expect((await check(SignupDto, { ...account, ...consent })).errors.length).toBeGreaterThan(0);
    }
  });
});

// [상속한 DTO가 부모의 검사를 잃지 않는지]
//   class-validator는 자식 클래스가 상속한 필드에 검사를 직접 달면, 같은 종류(type)의 부모 검사를 버린다
//   (auth.schema.ts 상단 "상속한 필드" 주석). 모든 *.schema.ts의 클래스에 대해, 부모에 있는 검사가
//   자식의 실제 검사 목록에서 빠지지 않았는지 확인한다. 새 DTO가 같은 방식으로 검사를 잃으면 여기서 실패한다.
describe('*.schema.ts DTO 상속', () => {
  it('자식 클래스의 검사 목록에 부모 클래스의 검사가 모두 들어 있다', () => {
    const srcDir = path.resolve(__dirname, '../..');
    const files = readdirSync(srcDir, { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.schema.ts'),
    );
    const storage = getMetadataStorage();
    const dropped: string[] = [];
    let checked = 0;
    for (const file of files) {
      const mod = require(path.join(srcDir, file)) as Record<string, unknown>; // eslint-disable-line @typescript-eslint/no-require-imports
      for (const [name, value] of Object.entries(mod)) {
        if (typeof value !== 'function') continue;
        const cls = value as new () => object;
        const parent = Object.getPrototypeOf(cls) as unknown;
        if (typeof parent !== 'function' || parent === Function.prototype) continue;
        checked++;
        const actual = storage.getTargetValidationMetadatas(cls, '', false, false);
        const inherited = storage.getTargetValidationMetadatas(parent, '', false, false);
        for (const m of inherited) {
          if (!actual.includes(m))
            dropped.push(`${file} ${name}.${m.propertyName} (${m.name ?? m.type})`);
        }
      }
    }
    expect(checked).toBeGreaterThan(0); // 상속한 DTO를 실제로 찾았는지 (경로가 틀려 아무것도 안 본 채 통과하지 않게)
    expect(dropped).toEqual([]);
  });
});
