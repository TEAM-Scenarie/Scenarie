// 요금제(판별 단가·월 구독 가격·기본 제공 크레딧)의 규칙. DB·Nest와 관계없는 순수 함수만 둔다 (단위 테스트: plan.rules.spec.ts).
//
// [값을 고르는 순서]  단가·주간 크레딧 각각 따로, 위에서부터 값이 있는(NULL이 아닌) 첫 번째를 쓴다
//   1) 계정 설정       users.ai_image_unit_price_krw · weekly_credit_krw  (영업 계약처럼 이 계정만 다른 조건)
//   2) 판 기본값       plan_entitlements의 그 계정 지금 판 행 (라이선스가 없으면 FREE 행)
//   3) 서버 기본값     .env AI_IMAGE_UNIT_PRICE_KRW · FREE_WEEKLY_CREDIT_KRW(FREE만)
//   왜 계정 설정이 판보다 먼저인가: 운영자가 한 계정에 따로 정한 값은 "이 고객만의 약속"이라 판 전체 값보다 구체적이다.
//   판 값이 바뀌어도 그 약속은 그대로여야 한다 (흔한 SaaS의 "계정별 예외 > 요금제 > 전역 기본" 순서).
//   월 한도는 없다: 생성은 크레딧(주간 → 잔액)과 청구로만 조절한다. 코드 혜택(할인)은 고른 단가 위에 더한다 (usage.service.ts planFor).
//
// [판 = 라이선스]  FREE는 라이선스가 아니라 "효과 있는 라이선스가 없음"이다. 라이선스가 끝나면 FREE로 돌아간다.
// [판 순서]  FREE → PRO → MAX → ENTERPRISE(기업용). 화면·관리자 목록·검증 안내가 모두 이 순서를 쓴다
import type { Edition } from '../redeem-codes/benefit.rules';

export type PlanEdition = 'FREE' | Edition;
export const PLAN_EDITIONS: PlanEdition[] = ['FREE', 'PRO', 'MAX', 'ENTERPRISE'];
/** 판 이름 (FE2 core/labels.ts PLAN_EDITION과 같은 문구) */
export const PLAN_EDITION_LABEL: Record<PlanEdition, string> = {
  FREE: 'FREE',
  PRO: 'PRO',
  MAX: 'MAX',
  ENTERPRISE: 'ENTERPRISE',
};

/** 값이 어디서 왔는지: 계정 설정 · 판 기본값 · 서버 기본값 */
export type PlanSource = 'ACCOUNT' | 'EDITION' | 'DEFAULT';

/** 위 [값을 고르는 순서]. null = 그 단계에 값이 없음 */
export function resolveSetting<T>(
  account: T | null,
  edition: T | null,
  server: T,
): { value: T; source: PlanSource } {
  if (account !== null) return { value: account, source: 'ACCOUNT' };
  if (edition !== null) return { value: edition, source: 'EDITION' };
  return { value: server, source: 'DEFAULT' };
}

/** 사람이 읽는 출처. 예: '계정 설정', '판 기본값(PRO)', '서버 기본값' (관리자 화면·운영자 명령) */
export function planSourceLabel(source: PlanSource, edition: PlanEdition): string {
  if (source === 'ACCOUNT') return '계정 설정';
  if (source === 'EDITION') return `요금제 기본값(${PLAN_EDITION_LABEL[edition]})`;
  return '서버 기본값';
}

// ---------- 월 구독 가격 (plan_entitlements.monthly_price_krw, 자동결제 domains/billing) ----------
//
// [스스로 결제해 살 수 있는 판]  PRO와 그 윗판 MAX. 기업용은 영업(문의하기 → 운영자가 라이선스 켜기·제품 키), 무료는 판이 없음.
//   가격이 NULL이면 그 판은 팔지 않는다 (화면은 '준비 중'). 가격을 지어내 넣지 않는다: 운영자(재무)가 관리자 화면에서 정한다.
export const SELF_SERVE_EDITIONS: PlanEdition[] = ['PRO', 'MAX'];
export type SelfServeEdition = 'PRO' | 'MAX';
/** 월 가격 범위(원). 아래는 카드 결제 최소 금액(토스페이먼츠 100원), 위는 실수로 0을 더 친 값을 막는 정도 */
export const PRICE_LIMITS = { min: 100, max: 10_000_000 };

/** 월 가격이 맞는지. 틀리면 해요체 안내, 맞으면 null */
export function monthlyPriceError(edition: PlanEdition, price: number): string | null {
  if (!SELF_SERVE_EDITIONS.includes(edition)) {
    return `${PLAN_EDITION_LABEL[edition]} 요금제는 직접 구독할 수 없어 월 구독 가격을 설정할 수 없어요.`;
  }
  if (!Number.isInteger(price) || price < PRICE_LIMITS.min || price > PRICE_LIMITS.max) {
    return `월 가격은 ${PRICE_LIMITS.min.toLocaleString('ko-KR')}~${PRICE_LIMITS.max.toLocaleString('ko-KR')}원 사이의 정수로 적어 주세요.`;
  }
  return null;
}

// ---------- 크레딧에 막혔을 때 업그레이드 안내 (GET /projects/:pid/drafts/estimate upgrade) ----------
//
// [보일 때]  무료(FREE) 계정이 크레딧이 모자라 막혔고(allowed false) PRO를 팔고 있을 때만. 화면은 대표에게 '업그레이드',
//   다른 사람에게 '대표에게 요청하세요'를 보인다. 유료 판은 크레딧을 다 써도 청구로 계속 만들므로 막히지 않는다.
// [약속하지 않는 것]  숫자는 판 표(plan_entitlements)에 있는 값만 그대로 준다. 기능은 말하지 않는다.
export interface UpgradeHint {
  edition: 'PRO';
  monthlyPriceKrw: number; // PRO 월 가격
}

export function upgradeHint(
  plan: { edition: PlanEdition },
  pro: { monthlyPriceKrw: number | null } | null,
): UpgradeHint | null {
  if (plan.edition !== 'FREE' || !pro || pro.monthlyPriceKrw === null) return null;
  return { edition: 'PRO', monthlyPriceKrw: pro.monthlyPriceKrw };
}

// ---------- 만들기 한도 (plan_entitlements.max_workspaces · max_projects_per_workspace, plans/billing-account.ts) ----------
//
// [무엇을 세나]  작업실: 그 계정이 대표(OWNER)인 살아 있는 작업실 수 (초대받은 작업실은 그 작업실 대표의 판을 따르므로 세지 않는다).
//   프로젝트: 그 작업실의 지우지 않은 프로젝트 수 (보관한 것도 센다). 판은 그 작업실 대표(청구 계정)의 것.
// [NULL]  제한 없음. 운영자가 관리자 '요금제'에서 판마다 정한다 (예전엔 .env로 FREE만 1·2였다 — 판마다 다르게 둘 수 없었다).
// [이미 넘긴 데이터]  한도를 낮춰도 있던 작업실·프로젝트는 그대로 둔다. 새로 만드는 것만 막는다 (403 PLAN_LIMIT_REACHED)
// maxFilesPerProject: 프로젝트마다 올린 자료 수 (제품·참고 사진, 문서. 휴지통은 세지 않는다). 판은 그 작업실 대표의 것
export type CreateLimitKey = 'maxWorkspaces' | 'maxProjectsPerWorkspace' | 'maxFilesPerProject';
export type CreateLimits = Record<CreateLimitKey, number | null>;
/** 한도 칸 범위. 0은 "하나도 못 만듦"이라 판의 뜻이 없어 받지 않는다 (막으려면 판을 팔지 않는다) */
export const CREATE_LIMIT_RANGE = { min: 1, max: 10_000 };

/**
 * 하나 더 만들 수 없으면 안내 문구, 만들 수 있으면 null.
 * 업그레이드 안내는 지금 판보다 위인 판 중에 한도가 없거나(NULL) 더 큰 판이 있을 때만 그 판 이름으로 붙인다:
 * 올려도 안 풀리는데 "올리면 돼요"라고 하지 않으려고. receiving = 대표 넘기기로 받는 쪽의 문구(받는 분 기준)
 */
export function createLimitError(
  edition: PlanEdition,
  key: CreateLimitKey,
  count: number,
  byEdition: Record<PlanEdition, CreateLimits>,
  receiving = false,
): string | null {
  const limit = byEdition[edition][key];
  if (limit === null || count < limit) return null;
  const higher = PLAN_EDITIONS.slice(PLAN_EDITIONS.indexOf(edition) + 1).find((e) => {
    const v = byEdition[e][key];
    return v === null || v > limit;
  });
  const label = PLAN_EDITION_LABEL[edition];
  if (receiving) {
    return `받는 분이 ${label} 요금제라 대표인 작업실을 ${limit}개보다 더 가질 수 없어요.${higher ? ` 그분이 ${PLAN_EDITION_LABEL[higher]}로 올리면 넘길 수 있어요.` : ''}`;
  }
  if (key === 'maxFilesPerProject') {
    return `${label} 요금제는 프로젝트마다 자료를 ${limit}개까지 올릴 수 있어요. 안 쓰는 자료를 지우거나${higher ? ` ${PLAN_EDITION_LABEL[higher]}로 올리면` : ''} 더 올릴 수 있어요.`;
  }
  const what =
    key === 'maxWorkspaces' ? `작업실 ${limit}개까지` : `작업실마다 프로젝트 ${limit}개까지`;
  return `${label} 요금제는 ${what} 만들 수 있어요.${higher ? ` ${PLAN_EDITION_LABEL[higher]}로 올리면 더 만들 수 있어요.` : ''}`;
}
