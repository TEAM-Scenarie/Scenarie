// 만들기 한도 판단 (순수 함수, planLimits.test.ts). 화면 쪽 hook은 planLimits.ts
import type { License } from '../../core/labels';

export type PlanName = 'FREE' | 'PRO' | 'MAX' | 'ENTERPRISE';
export type Limits = Record<PlanName, { maxWorkspaces: number | null; maxProjectsPerWorkspace: number | null }>;

/** 라이선스가 없거나 끝났으면 FREE */
export const editionOf = (cur: License | null | undefined): PlanName => (cur?.active ? cur.edition : 'FREE');

/** 한도에 닿았는지 (null·undefined = 제한 없음) — 순수 함수, planLimits.test.ts */
export const limitHit = (limit: number | null | undefined, count: number): boolean => limit != null && count >= limit;

/** 한도 안내 문장. 업그레이드는 부르는 쪽이 단추로 붙인다 */
export const limitLine = (edition: PlanName, what: '작업실' | '프로젝트', limit: number) =>
  what === '작업실' ? `${edition}는 작업실을 ${limit}개까지 만들 수 있어요.` : `${edition}는 작업실마다 프로젝트를 ${limit}개까지 만들 수 있어요.`;

