// AI 사용량 원장 CSV의 형식. (순수 함수, 단위 테스트: usage-csv.spec.ts)
// GET /workspaces/:wid/usage/entries.csv 가 이 함수들로 한 줄씩 만들어 흘려보낸다 (usage-report.service.ts).
//
// [엑셀에서 한글이 깨지지 않게]
//   엑셀은 BOM이 없는 CSV를 시스템 코드 페이지(한국어 Windows는 CP949)로 읽어 UTF-8 한글이 깨진다.
//   파일 맨 앞에 UTF-8 BOM(EF BB BF)을 붙이면 UTF-8로 읽는다.
//
// [셀 내용이 수식으로 실행되지 않게]
//   프로젝트·시안 제목, 요청자 이름은 고객이 입력한 값이다. "=HYPERLINK(...)"처럼 =, +, -, @ 로 시작하는 셀은
//   스프레드시트가 수식으로 해석해 실행한다. 그래서 글자 셀이 이 문자(또는 탭·CR)로 시작하면 앞에 '를 붙여
//   글자로만 보이게 한다. 숫자 셀(장수·금액)은 우리가 만든 값이고 음수가 없어서 그대로 둔다.
//
// [금액 열은 청구 금액만]
//   생성 작업 1건은 원장에 예약(RESERVE)·확정(CONFIRM)·반환(RELEASE) 행을 남기고, 행마다 장수 × 단가가 있다.
//   세 행의 금액을 한 열에 모두 적으면 엑셀에서 열 합계(SUM)가 실제 청구액의 2배 이상으로 나온다 (예약 장수 + 확정·반환 장수 = 예약의 두 배분).
//   그래서 금액 열은 "청구 금액(원)" 하나로, 확정 행에만 값을 적고 예약·반환 행은 비워 둔다 → 열 합계 = 청구 합계
//   (월별 사용량 GET /workspaces/:wid/usage 의 confirmed.amountKrw - confirmed.creditKrw와 같다: 크레딧으로 낸 몫은 청구하지 않는다). 예약·반환의 금액은 장수 × 단가로 알 수 있다.
//
// [따옴표 규칙] (RFC 4180)
//   쉼표·따옴표·줄바꿈이 들어간 셀은 큰따옴표로 감싸고, 셀 안의 큰따옴표는 두 번 쓴다. 줄 끝은 CRLF.
import { UsageEntryType } from '../../generated/prisma/client';
import { kstDateTime } from '../../core/common/utils/month';
import { UsageEntryView } from './usage.model';

/** UTF-8 BOM. 파일의 맨 앞에 한 번 붙인다 */
export const CSV_BOM = '\uFEFF';

// 스프레드시트가 수식으로 해석하는 첫 글자 (탭·CR은 일부 프로그램이 앞 공백으로 떼어 낸 뒤 수식으로 본다)
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/** 셀 하나를 CSV 표기로. null·undefined는 빈 칸 */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);
  const safe = FORMULA_PREFIX.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** 한 줄 (CRLF로 끝남) */
export function csvLine(cells: (string | number | null | undefined)[]): string {
  return `${cells.map(csvCell).join(',')}\r\n`;
}

const TYPE_LABEL: Record<UsageEntryType, string> = {
  RESERVE: '예약',
  CONFIRM: '확정',
  RELEASE: '반환',
};

/**
 * 머리글. 예약·확정·반환 장수를 열로 나눠 두어 엑셀에서 열 합계(SUM)로 바로 셀 수 있다.
 * "청구 금액(원)"은 확정 행에만 적어 열 합계가 그대로 청구 합계가 된다 (파일 상단 [금액 열은 청구 금액만]).
 */
export const USAGE_CSV_HEADER = [
  '시각(한국 시간)',
  '구분',
  '예약 장수',
  '확정 장수',
  '반환 장수',
  '무료 장수', // 확정 장수 중 무료 혜택으로 덮은 장수 (청구 금액에 들어가지 않는다)
  '장당 단가(원)',
  '청구 금액(원)',
  '자료 프롬프트 변환 AI(원)', // 청구 금액에 포함된 글 모델 금액 (실제 든 만큼)
  '작업실', // 계정 합계라 여러 작업실이 섞인다
  '프로젝트',
  '시안',
  '버전',
  '요청자',
  '프로젝트 ID',
  '시안 버전 ID',
  '생성 작업 ID',
];

/** 원장 한 행 → CSV 한 줄의 셀들 (USAGE_CSV_HEADER 순서) */
export function usageCsvCells(e: UsageEntryView): (string | number | null)[] {
  return [
    kstDateTime(new Date(e.createdAt)),
    TYPE_LABEL[e.type],
    e.type === 'RESERVE' ? e.quantity : null,
    e.type === 'CONFIRM' ? e.quantity : null,
    e.type === 'RELEASE' ? e.quantity : null,
    e.type === 'CONFIRM' ? e.freeQuantity : null,
    e.unitPriceKrw,
    // 확정 행만 청구 금액. 예약·반환 행은 빈 칸 (0을 적으면 "0원 청구"로 읽혀 행마다 의미가 흐려진다)
    e.type === 'CONFIRM' ? e.billedAmountKrw : null,
    e.type === 'CONFIRM' ? e.promptAmountKrw : null,
    e.workspace.name,
    e.project.title,
    e.draft.title,
    `v${e.draftVersion.version}`,
    e.requestedBy.name,
    e.project.id,
    e.draftVersion.id,
    e.generationJobId,
  ];
}
