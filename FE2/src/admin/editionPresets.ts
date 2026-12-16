// 제품 키의 판(PRO·MAX·기업용)마다 '코드 만들기' 창과 작업실 상세의 '라이선스 부여'가 미리 채워 주는 라이선스 기간.
//
// [임시 값이에요]  아래 기간은 아직 정해지지 않은 자리 표시 값이다. 실제 요금제가 아니다.
//   주인이 나중에 이 파일 하나만 고치면 된다 (화면의 다른 곳·서버에는 기본 기간이 없다).
//   운영자가 창에서 기간을 고쳐 보내는 값이 그대로 키의 기간이 된다 (BE domains/redeem-codes/license.rules.ts).
//   그래서 여기 값을 바꿔도 이미 만든 키에는 영향이 없다. 화면에는 '[임시] 기본값'이라고 붙여 보인다 (사용자 화면에는 나오지 않는다).
//   (BE 마이그레이션 20261113210000_workspace_licenses가 옛 키에 넣은 기간도 이 값과 같다)
// 제품 키는 혜택을 주지 않는다. 판이 바꾸는 단가·기본 제공 크레딧은 '요금제' 화면(pages/Plans.tsx)에서 정한다.
import type { BenefitType, Edition, Period } from '../core/labels';

/** 제품 키·운영자 켜기로 줄 수 있는 판 (BE license.rules.ts KEY_EDITIONS) */
export type KeyEdition = Edition;
export const KEY_EDITIONS: KeyEdition[] = ['PRO', 'MAX', 'ENTERPRISE'];

export type PresetBenefit = { type: BenefitType; amount: number; months: number | null };

export const EDITION_PRESETS: Record<KeyEdition, Period> = {
  PRO: { value: 12, unit: 'month' },
  MAX: { value: 12, unit: 'month' },
  ENTERPRISE: { value: 12, unit: 'month' },
};

/** 프로모션 코드의 처음 값. 기간 혜택을 더하면 기본 1개월 */
export const PROMO_PRESET: { benefits: PresetBenefit[]; months: number } = {
  benefits: [{ type: 'FREE_IMAGES', amount: 10, months: null }],
  months: 1,
};
