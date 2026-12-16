// 브리프 두 버전의 차이를 계산하는 순수 함수. (GET /projects/:pid/brief/diff?from=&to=)
// 단위 테스트: brief-diff.spec.ts
//
// [왜 서버에서 비교하나?]
//   프론트가 두 버전을 각각 받아 비교할 수도 있지만, 배열 필드(키워드·납품 형식)의 "추가·삭제 항목"을 화면마다
//   다르게 계산하면 광고주와 제작자가 서로 다른 변경 내역을 보게 된다. 합의 내용이 어떻게 바뀌었는지를 한 기준으로 보여 주려고
//   비교 규칙을 여기 한 곳에 둔다.
//
// [비교 규칙]
//   글자 필드 (productName·productFeatures·purpose·memo): 값이 다르면 { before, after }
//     memo의 null과 ""는 둘 다 "메모 없음"이라 같은 값으로 본다 (저장 시 생략하면 null, 빈 글자를 보내면 ""가 된다)
//   배열 필드 (mood·color·lighting·composition·deliverables): 순서까지 같지 않으면 { before, after, added, removed }
//     added   = after에만 있는 항목, removed = before에만 있는 항목 (같은 항목이 여러 번이면 개수 차이만큼)
//     순서만 바뀐 경우 added·removed가 모두 빈 배열이다 (프론트는 "순서 변경"으로 보여줄 수 있다)
//     납품 형식은 객체라서 { type, count, seconds, note } 네 값이 모두 같아야 같은 항목으로 본다.
//     (수량만 바뀌어도 "이전 항목 삭제 + 새 항목 추가"로 나온다. 어느 값이 바뀌었는지는 before/after로 볼 수 있다)
//   바뀐 필드만 changes에 담고, 순서는 아래 BRIEF_FIELDS 순서(작성 폼 순서)다.
import { DeliverableDto } from './brief.schema';

/** 비교에 쓰는 브리프 내용 (버전 번호·작성자 같은 메타 정보는 뺀다) */
export interface BriefContent {
  productName: string;
  productFeatures: string;
  purpose: string;
  mood: string[];
  color: string[];
  lighting: string[];
  composition: string[];
  deliverables: DeliverableDto[];
  memo: string | null;
}

const BRIEF_TEXT_FIELDS = ['productName', 'productFeatures', 'purpose', 'memo'] as const;
// 배열 필드 목록은 파일 안에서 타입(ListField)으로만 쓰인다. export 없이 두면 "값을 쓰지 않는 변수"로 lint 오류가 나서
// 이 상수만 export를 남긴다 (글자 필드 목록·전체 순서는 isTextField·diffBriefContent가 값으로 쓰므로 export하지 않는다)
export const BRIEF_LIST_FIELDS = [
  'mood',
  'color',
  'lighting',
  'composition',
  'deliverables',
] as const;
type TextField = (typeof BRIEF_TEXT_FIELDS)[number];
type ListField = (typeof BRIEF_LIST_FIELDS)[number];

/** 응답에 담기는 필드 순서 (작성 폼 순서) */
const BRIEF_FIELDS: readonly (TextField | ListField)[] = [
  'productName',
  'productFeatures',
  'purpose',
  'mood',
  'color',
  'lighting',
  'composition',
  'deliverables',
  'memo',
];

export interface BriefTextChange {
  field: TextField;
  before: string | null;
  after: string | null;
}

export interface BriefListChange {
  field: ListField;
  before: unknown[];
  after: unknown[];
  added: unknown[];
  removed: unknown[];
}

export type BriefFieldChange = BriefTextChange | BriefListChange;

const isTextField = (f: TextField | ListField): f is TextField =>
  (BRIEF_TEXT_FIELDS as readonly string[]).includes(f);

/**
 * 배열 항목을 비교용 문자열로 바꾼다.
 * 키워드는 글자 그대로, 납품 형식은 정해진 순서의 JSON으로 바꿔 키 순서·생략된 값(undefined/null) 차이를 없앤다.
 */
function itemKey(item: unknown): string {
  if (typeof item === 'string') return `s:${item}`;
  const d = item as DeliverableDto;
  return `d:${JSON.stringify([d.type ?? null, d.count ?? null, d.seconds ?? null, d.note ?? null])}`;
}

/** base에는 있고 other에는 없는 항목 (같은 항목이 여러 번이면 개수 차이만큼) */
function missingFrom(base: unknown[], other: unknown[]): unknown[] {
  const remaining = new Map<string, number>();
  for (const item of other) {
    const k = itemKey(item);
    remaining.set(k, (remaining.get(k) ?? 0) + 1);
  }
  const result: unknown[] = [];
  for (const item of base) {
    const k = itemKey(item);
    const left = remaining.get(k) ?? 0;
    if (left > 0) remaining.set(k, left - 1);
    else result.push(item);
  }
  return result;
}

const sameList = (a: unknown[], b: unknown[]) =>
  a.length === b.length && a.every((item, i) => itemKey(item) === itemKey(b[i]));

/** before → after로 바뀐 필드 목록. 같으면 빈 배열 */
export function diffBriefContent(before: BriefContent, after: BriefContent): BriefFieldChange[] {
  const changes: BriefFieldChange[] = [];
  for (const field of BRIEF_FIELDS) {
    if (isTextField(field)) {
      const b = before[field];
      const a = after[field];
      // memo의 null과 ""는 같은 "없음"으로 본다 (다른 글자 필드는 null이 될 수 없다)
      if ((b ?? '') !== (a ?? '')) changes.push({ field, before: b, after: a });
      continue;
    }
    const b: unknown[] = before[field];
    const a: unknown[] = after[field];
    if (sameList(b, a)) continue;
    changes.push({
      field,
      before: b,
      after: a,
      added: missingFrom(a, b),
      removed: missingFrom(b, a),
    });
  }
  return changes;
}
