// AI 사용량의 응답용 모양. (3차)
// 공급사 원가(cost_krw)는 내부 정보라서 어떤 응답에도 넣지 않는다. (관리자 기능에서만 본다)
import { UsageEntryType } from '../../generated/prisma/client';
import { PersonRef } from '../projects/project.model';
import type { PlanEdition, PlanSource, UpgradeHint } from '../plans/plan.rules';

/**
 * 어디서 정한 값인지: 운영자가 이 계정에 정한 값(ACCOUNT) · 지금 판의 기본값(EDITION, plan_entitlements) · 서버 기본값(DEFAULT).
 * 고르는 순서는 domains/plans/plan.rules.ts 상단 주석
 */
export type UsagePlanSource = PlanSource;

/**
 * 이 계정(요금제를 가진 사람)에 지금 적용되는 단가. (운영자가 관리자 화면·src/cli/admin.ts usage:price로만 바꾼다)
 * 지금 값이다: 지난달을 조회해도 그때의 단가가 아니라 지금 단가를 보여준다.
 * (청구 금액은 원장 행에 예약 시점 단가로 남아 있어서 단가가 바뀌어도 지난 금액은 그대로다)
 * 월 한도는 없다: 생성은 크레딧(주간 → 잔액)과 청구로만 조절한다
 */
export interface UsagePlan {
  unitPriceKrw: number; // 이미지 1장 단가 (새 예약부터 적용, 할인 혜택 반영)
  unitPriceSource: UsagePlanSource;
  // 지금 판 (효과 있는 라이선스의 판, 없으면 FREE). source가 EDITION일 때 어느 판의 값인지 보이려고 같이 준다
  edition: PlanEdition;
  discountPercent: number; // 지금 기간 안의 가장 큰 단가 할인율 (0 = 할인 없음). unitPriceKrw에 이미 반영된 값이다
}

/** 그 달의 장수 현황 (장). 한도가 아니라 지금 상태를 보여 준다 */
export interface MonthlyQuota {
  month: string; // "2026-10" (한국 시간)
  used: number; // 이번 달 확정된 유료 장수 (무료 혜택으로 덮은 장수 제외)
  reserved: number; // 생성 중이라 아직 확정·반환되지 않은 장수 (이번 달을 볼 때만)
  free: number; // 남은 무료 장수 (FREE_IMAGES 혜택. 이번 달을 볼 때만, 지난달은 0)
}

/**
 * 생성 전 예상 사용량 (GET /projects/:pid/drafts/estimate)
 *
 * [MEMBER(담당자)에게 보이는 범위]
 *   요금제·사용량은 대표 계정의 정보다(GET /me/usage는 계정 주인만). 담당자도 생성을 요청하므로
 *   "지금 요청하면 되는지(allowed)"는 필요하지만, 단가·예상 금액·크레딧과 대표 계정 전체의 장수(quota)는
 *   MANAGER 이상에게만 준다 (MEMBER에게는 null).
 */
export interface UsageEstimate {
  imageCount: number;
  allowed: boolean; // 지금 요청할 수 있는지 (막는 것은 무료 계정의 크레딧 부족뿐)
  unitPriceKrw: number | null; // 이미지 1장 단가 (MANAGER 이상만, MEMBER는 null)
  // (imageCount - freeImages) × unitPriceKrw. 실패한 장수는 청구하지 않는다 (MANAGER 이상만)
  amountKrw: number | null;
  freeImages: number | null; // 이번 요청 중 무료로 덮일 것으로 보이는 장수 (MANAGER 이상만. 실제로는 확정 때 정해진다)
  quota: MonthlyQuota | null; // 대표 계정의 이번 달 확정·생성 중·무료 장수 (MANAGER 이상만)
  // 무료(FREE) 계정이고 크레딧이 모자라 막혔는지 (allowed false의 이유). 모든 역할에 준다
  creditShort: boolean;
  // 대표 계정의 크레딧 잔액(원, 생성 중 예약은 빼지 않은 값). MANAGER 이상만, MEMBER는 null
  creditKrw: number | null;
  // 이번 주 기본 제공 크레딧 (MANAGER 이상만, 주간 크레딧이 없는 판이면 null)
  weeklyCredit: WeeklyCredit | null;
  // 크레딧에 막혔고 PRO로 바꾸면 계속 만들 수 있을 때 PRO 가격 (plans/plan.rules.ts upgradeHint). 아니면 null. 모든 역할에 준다
  //   (화면이 대표에게는 '업그레이드', 다른 사람에게는 '대표에게 요청하세요'를 고른다)
  upgrade: UpgradeHint | null;
}

/** 프로젝트별 확정 사용량 */
export interface ProjectUsage {
  projectId: string; // projects.public_id
  title: string;
  workspace: { id: string; name: string } | null; // 프로젝트의 작업실 (계정 합계라 여러 작업실이 섞인다)
  images: number;
  freeImages: number; // images 중 무료 혜택으로 덮은 장수
  amountKrw: number;
}

/** 계정 월별 사용량 (GET /me/usage): 내가 대표인 작업실 전부의 합계 */
export interface UsageSummary {
  month: string;
  // images = 확정 장수 전체, freeImages = 그중 무료 혜택으로 덮은 장수, amountKrw = 청구 금액 (유료 장수만)
  // creditKrw = amountKrw 중 크레딧으로 낸 금액 (실제로 받을 돈 = amountKrw - creditKrw)
  confirmed: { images: number; freeImages: number; amountKrw: number; creditKrw: number };
  creditBalanceKrw: number; // 지금 크레딧 잔액 (월과 관계없이 지금 값)
  weeklyCredit: WeeklyCredit | null; // 이번 주 기본 제공 크레딧 (주간 크레딧이 없는 판이면 null)
  released: { images: number }; // 실패 등으로 반환된 장수 (청구하지 않음)
  quota: MonthlyQuota;
  plan: UsagePlan; // 지금 적용되는 단가
  byProject: ProjectUsage[]; // 확정 장수가 많은 순
  // 날짜별 확정 장수·청구 금액 (한국 날짜, 기록이 있는 날만, 날짜 순). 홈 '이번 달 사용량 추이' 막대 그래프가 쓴다
  daily: DailyUsage[];
}

/** 하루치 확정 사용량. amountKrw는 confirmed.amountKrw와 같은 기준(유료 장수의 청구 금액, 크레딧으로 낸 몫 포함) */
export interface DailyUsage {
  date: string; // "YYYY-MM-DD" (한국 날짜)
  images: number;
  amountKrw: number;
}

/**
 * 사용량 원장 한 행 (GET /me/usage/entries, CSV도 같은 내용)
 * 생성 작업 1건마다 RESERVE 1행, 끝나면 CONFIRM·RELEASE 행이 붙는다 (usage.service.ts 상단 주석)
 */
export interface UsageEntryView {
  createdAt: string; // 기록된 시각 (ISO 8601, UTC)
  type: UsageEntryType; // RESERVE(예약) | CONFIRM(확정 = 청구) | RELEASE(반환 = 청구 안 함)
  quantity: number; // 이미지 장수 (항상 양수, 의미는 type이 정한다)
  freeQuantity: number; // 확정 행만: quantity 중 무료 혜택으로 덮은 장수 (0원). 예약·반환 행은 0
  unitPriceKrw: number; // 예약 시점의 장당 단가 (그때 단가 할인 혜택이 있었으면 할인한 단가)
  // 예약·반환 행은 quantity × unitPriceKrw, 확정 행은 (quantity - freeQuantity) × unitPriceKrw. 행마다 있는 "이 행의 장수만큼의 금액"이라 청구 금액이 아니다 (예약·반환 행에도 있다).
  // 모든 행을 더하면 청구액의 2배 이상이 되므로 합계에는 billedAmountKrw를 쓴다
  amountKrw: number;
  // 이 행으로 청구되는 금액: CONFIRM 행은 amountKrw - creditKrw(크레딧으로 낸 몫은 이미 냈으니 뺀다), RESERVE·RELEASE 행은 0.
  // 모든 행을 더하면 그 달의 청구 합계 (GET /workspaces/:wid/usage 의 confirmed.amountKrw - confirmed.creditKrw, CSV의 "청구 금액(원)" 열 합계와 같다)
  billedAmountKrw: number;
  promptAmountKrw: number; // 확정 행만: 그중 '자료 프롬프트 변환 AI' 금액 (실제 든 만큼). 예약·반환 행은 0
  workspace: { id: string; name: string }; // 생성이 일어난 작업실
  project: { id: string; title: string };
  draft: { id: string; title: string };
  draftVersion: { id: string; version: number };
  generationJobId: string; // 같은 작업의 예약·확정·반환 행을 묶어 볼 때 쓴다 (generation_jobs.public_id)
  requestedBy: PersonRef; // 생성을 요청한 사람
}

/** FREE 주간 무료 크레딧: 매주 수요일 12시(한국 시간)에 limitKrw로 처음부터 (domains/credits/weekly-credit.rules.ts) */
export interface WeeklyCredit {
  limitKrw: number;
  remainingKrw: number;
  resetsAt: string; // 다음 초기화 시각 (ISO)
}
