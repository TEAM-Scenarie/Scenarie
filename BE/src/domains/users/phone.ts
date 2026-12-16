// 전화번호 입력을 한 가지 표기로 맞추는 규칙. (PATCH /me의 phone, user.schema.ts)
//
// [왜 맞춰서 저장하나]
//   전화번호는 연락처 앱·문서·웹 페이지에서 복사해 붙여 넣는 일이 많고, 그때 숫자와 구분 기호가 여러 모양으로 들어온다.
//     전각 숫자 "０１０-１２３４-５６７８", 전각 하이픈 "010－1234－5678", 줄바꿈 없는 공백(NBSP)·대시(–, ‑) 구분,
//     점 구분 "010.1234.5678", 괄호 지역번호 "(02) 123-4567", 국가번호 "+82 (0)10 1234 5678",
//     복사할 때 함께 딸려 오는 보이지 않는 글자(글자 방향 표시·폭 없는 공백 등)
//   같은 번호를 다른 모양으로 저장하면 화면마다 다르게 보이고, 나중에 번호로 찾거나 비교할 때 다른 번호가 된다.
//   그래서 받을 때 아래 규칙으로 맞춘 뒤 검사하고, 맞춘 값만 저장한다. 맞출 수 없으면 400이다.
//
// [저장하는 모양]
//   국내 번호(0으로 시작, 또는 +82)  : 지역·통신사 번호 - 국번(3~4자리) - 번호(4자리)
//     휴대폰·지역번호 010-1234-5678, 031-123-4567 / 서울 02-123-4567, 02-1234-5678 / 050X 0505-123-4567
//     +82로 온 번호는 국내 표기로 바꾼다: +82 10-1234-5678, +82 (0)10 1234 5678, +82 010… → 010-1234-5678
//     (국내 서비스라 화면에 보여 줄 때 가장 익숙한 표기로 통일한다. 같은 번호가 두 가지로 저장되지 않게 하는 것이 목적이다)
//   대표번호(15XX·16XX·18XX 등 8자리) : 1588-1234
//   해외 번호(+ 뒤 국가번호가 82가 아님): + 와 숫자만 (국제 표준 E.164 모양, 8~15자리). 예: +1 415-555-2671 → +14155552671
//     나라마다 묶는 규칙이 달라 하이픈을 넣지 않는다. "(0)"으로 적은 국내 접두 0은 빼고 센다 (+44 (0)20… → +4420…).
//
// [받는 글자]
//   NFKC로 전각·호환 글자를 보통 글자로 바꾸고, 보이지 않는 서식 글자(유니코드 Cf 분류)를 지운 뒤
//   숫자, 맨 앞의 +, 구분 기호(하이픈과 대시류, 점, 가운뎃점, 공백류, 괄호)만 허용한다. 구분 기호는 위치와 관계없이 버리고
//   숫자만으로 다시 묶는다. 그 밖의 글자(문자, 내선 번호 표기, 슬래시 등)가 있으면 맞추지 않는다(400).
import { ValidateBy, ValidationOptions } from 'class-validator';

// 하이픈과 같은 뜻으로 쓰이는 대시·빼기 기호. NFKC가 바꿔 주지 않는 것들이다.
//   U+2010 하이픈, U+2011 줄바꿈 없는 하이픈, U+2012 숫자 대시, U+2013 en 대시, U+2014 em 대시, U+2015 가로줄,
//   U+2212 빼기 기호, U+FE58 작은 em 대시, U+FE63 작은 하이픈 (전각 하이픈 U+FF0D는 NFKC가 '-'로 바꾼다)
const DASHES = /[\u2010-\u2015\u2212\uFE58\uFE63]/g;
// 보이지 않는 서식 글자: 글자 방향 표시(U+200E 등), 폭 없는 공백(U+200B), BOM(U+FEFF), 소프트 하이픈(U+00AD) 등
const FORMAT_CHARS = /\p{Cf}/gu;
// 맞춘 뒤 허용하는 모양: 맨 앞의 + 하나, 그 뒤로 숫자와 구분 기호(하이픈·점·가운뎃점·공백류·괄호)
//   \s는 NFKC 뒤에도 남는 공백류(탭 등)까지 포함한다. 가운뎃점 U+00B7은 "010·1234·5678"처럼 쓰는 경우가 있어 받는다.
const SHAPE = /^(\+?)([\d\s\-.()\u00B7]+)$/u;
// 입력 길이 상한 (구분 기호 포함). 저장 모양은 최대 16자(+ 와 숫자 15자리)지만, 구분 기호·공백이 많이 섞인 붙여 넣기를 받으려고 넉넉히 둔다
const RAW_MAX = 40;

/**
 * 이미 저장할 모양인지 (= 맞춰도 그대로인 값인지). user.schema.ts의 @IsCanonicalPhone이 쓴다.
 * 저장 모양을 정규식으로 따로 적지 않고 canonicalPhone의 결과와 비교한다. 규칙을 두 곳에 적으면 둘이 어긋나
 * "맞출 수는 없는데 정규식은 통과하는" 값이 생길 수 있기 때문이다 (예: 자리 수가 맞지 않는 국내 번호).
 */
export function isCanonicalPhone(value: unknown): boolean {
  return typeof value === 'string' && canonicalPhone(value) === value;
}

/**
 * 전화번호 필드 검사. 검증 전에 @Transform으로 canonicalPhone을 적용해 두고, 이 검사는 그 결과가 저장 모양인지만 본다.
 * (맞출 수 없는 입력은 Transform이 원래 값 그대로 두므로 여기서 걸린다)
 */
export function IsCanonicalPhone(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isCanonicalPhone',
      validator: { validate: (value: unknown) => isCanonicalPhone(value) },
    },
    options,
  );
}

/**
 * 전화번호 입력을 저장할 모양으로 맞춘다. 맞출 수 없으면 null.
 * (위 파일 상단 주석의 규칙. 결과를 다시 넣어도 같은 값이 나온다: isCanonicalPhone)
 */
export function canonicalPhone(raw: string): string | null {
  const s = raw.normalize('NFKC').replace(FORMAT_CHARS, '').replace(DASHES, '-').trim();
  if (s.length === 0 || s.length > RAW_MAX) return null;
  const m = SHAPE.exec(s);
  if (!m) return null;
  const [, plus, body] = m;
  if (plus) {
    // "(0)": 국가번호 뒤에 국내 접두 0을 괄호로 적는 관례. 국제 번호에서는 빼고 센다
    const digits = body.replace(/\(\s*0\s*\)/g, '').replace(/\D/g, '');
    if (digits.startsWith('82')) {
      // +82 10…, +82 010… 모두 국내 번호 010…으로 (국내 접두 0을 붙여 썼으면 한 번만 센다)
      const rest = digits.slice(2);
      return domestic(rest.startsWith('0') ? rest : `0${rest}`);
    }
    return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
  }
  return domestic(body.replace(/\D/g, ''));
}

/** 국내 번호 숫자열을 "앞자리-국번-번호"로 묶는다. 국내 번호 모양이 아니면 null */
function domestic(d: string): string | null {
  // 대표번호: 15XX·16XX·18XX 등 + 4자리 (지역번호 없음)
  if (/^1[5-9]\d{6}$/.test(d)) return `${d.slice(0, 4)}-${d.slice(4)}`;
  // 0으로 시작해야 하고, 00(국제전화 접두)으로 시작하면 안 된다
  if (!/^0[1-9]/.test(d)) return null;
  // 앞자리 길이: 서울 02는 2자리, 050X(평생번호 등)는 4자리, 나머지(010·031·070·080 등)는 3자리
  const head = d.startsWith('02') ? 2 : d.startsWith('050') ? 4 : 3;
  const middle = d.length - head - 4; // 국번 자리 수: 3 또는 4
  if (middle !== 3 && middle !== 4) return null;
  return `${d.slice(0, head)}-${d.slice(head, head + middle)}-${d.slice(head + middle)}`;
}
