// 브리프의 응답용 모양과 변환 함수.
//
// briefs 테이블은 "수정할 때마다 새 행"을 쌓는다. (version 1, 2, 3 ...)
// 그래서 과거 버전이 그대로 남아 있어, 광고주와 합의한 내용이 언제 어떻게 바뀌었는지 추적할 수 있다.
//
// [광고주 확인(합의)]
//   버전 행마다 광고주가 확인한 사람·시각(confirmed_by·confirmed_at)이 있다. 새 버전은 새 행이라 확인 전 상태로 시작한다.
//   확인한 사용자 행이 지워지면 confirmedBy만 null이 되고 confirmed·confirmedAt은 남는다 (ON DELETE SET NULL).
import { Brief, Prisma, User } from '../../generated/prisma/client';
import { DeliverableDto } from './brief.schema';
import {
  PERSON_REF_SELECT,
  PersonRef,
  PersonRefUser,
  toPersonRef,
} from '../projects/project.model';
import { BriefContent, BriefFieldChange } from './brief-diff';

/**
 * 브리프 응답에 필요한 관계 (작성자·확인한 광고주). 브리프 내용을 읽는 곳이 이 include를 쓴다
 * (내용 없이 요약만 내보내는 버전 목록은 아래 BRIEF_SUMMARY_SELECT로 필요한 열만 읽는다)
 */
// 작성자·확인한 광고주는 응답에 이름만 쓰므로 필요한 열만 읽는다 (project.model.ts PERSON_REF_SELECT: 프로필 사진·배너 BLOB 제외)
export const BRIEF_INCLUDE = {
  createdBy: { select: PERSON_REF_SELECT },
  confirmedBy: { select: PERSON_REF_SELECT },
} satisfies Prisma.BriefInclude;

export type BriefWithAuthor = Brief & {
  createdBy: PersonRefUser;
  confirmedBy: PersonRefUser | null;
};

/**
 * 버전 목록(GET /brief/versions)이 읽는 열만. 목록 한 줄에는 본문(제품 특징·목적·메모, JSON 키워드·납품 형식)이 들어가지 않으므로
 * 버전이 쌓여도 쓰지 않는 긴 열을 읽지 않게 필요한 열만 고른다. 응답 모양은 BRIEF_INCLUDE로 읽은 행과 같다
 */
export const BRIEF_SUMMARY_SELECT = {
  version: true,
  createdAt: true,
  confirmedAt: true,
  createdBy: { select: { publicId: true, name: true, nickname: true } },
  confirmedBy: { select: { publicId: true, name: true, nickname: true } },
} satisfies Prisma.BriefSelect;

/**
 * 요약·광고주 확인 여부를 만드는 데 필요한 값만 담은 모양.
 * BRIEF_SUMMARY_SELECT로 읽은 행과 BRIEF_INCLUDE로 읽은 행(BriefWithAuthor) 모두 이 모양에 맞는다
 */
type AuthorRef = Pick<User, 'publicId' | 'name' | 'nickname'>;
export type BriefSummarySource = Pick<Brief, 'version' | 'createdAt' | 'confirmedAt'> & {
  createdBy: AuthorRef;
  confirmedBy: AuthorRef | null;
};

/** 광고주 확인 여부 (버전마다) */
export interface BriefConfirmation {
  confirmed: boolean; // 광고주가 이 버전에 동의했는지
  confirmedBy: PersonRef | null; // 처음 확인한 광고주 (확인 전이거나 계정이 지워졌으면 null)
  confirmedAt: string | null;
}

/** 브리프 한 버전의 전체 내용 */
export interface BriefView extends BriefConfirmation {
  version: number;
  productName: string;
  productFeatures: string;
  purpose: string;
  mood: string[];
  color: string[];
  lighting: string[];
  composition: string[];
  deliverables: DeliverableDto[];
  memo: string | null;
  createdBy: PersonRef; // 이 버전을 저장한 사람
  createdAt: string; // 이 버전이 저장된 시각
}

const toConfirmation = (b: BriefSummarySource): BriefConfirmation => ({
  confirmed: b.confirmedAt !== null,
  confirmedBy: b.confirmedBy ? toPersonRef(b.confirmedBy) : null,
  confirmedAt: b.confirmedAt?.toISOString() ?? null,
});

// JSON 컬럼은 Prisma 타입이 JsonValue라서, 저장할 때 검증한 모양으로 다시 지정해 준다
/** DB 행 → 비교·복원에 쓰는 내용만 (brief-diff.ts) */
export const toBriefContent = (b: Brief): BriefContent => ({
  productName: b.productName,
  productFeatures: b.productFeatures,
  purpose: b.purpose,
  mood: b.mood as string[],
  color: b.color as string[],
  lighting: b.lighting as string[],
  composition: b.composition as string[],
  deliverables: b.deliverables as unknown as DeliverableDto[],
  memo: b.memo,
});

export const toBriefView = (b: BriefWithAuthor): BriefView => ({
  version: b.version,
  ...toBriefContent(b),
  createdBy: toPersonRef(b.createdBy),
  createdAt: b.createdAt.toISOString(),
  ...toConfirmation(b),
});

/** 버전 목록의 한 줄 (내용 없이 누가·언제 + 광고주 확인 여부) */
export interface BriefVersionSummary extends BriefConfirmation {
  version: number;
  createdBy: PersonRef;
  createdAt: string;
}

export const toBriefVersionSummary = (b: BriefSummarySource): BriefVersionSummary => ({
  version: b.version,
  createdBy: toPersonRef(b.createdBy),
  createdAt: b.createdAt.toISOString(),
  ...toConfirmation(b),
});

/** GET /projects/:pid/brief/diff 응답: 두 버전의 요약과 바뀐 필드 */
export interface BriefDiffView {
  from: BriefVersionSummary;
  to: BriefVersionSummary;
  changes: BriefFieldChange[]; // 바뀐 필드만 (작성 폼 순서). 같으면 빈 배열
}
