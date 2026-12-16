// 감사 기록 한 줄을 사람이 읽는 문장·복사용 글로 바꾸는 순수 함수 (auditText.test.ts).
// 서버는 동작 이름(action)·대상·요약(summary: changes·reason·그 밖의 값)을 남긴다 (BE admin-audit.service.ts).
// 화면은 그걸 "권현진의 크레딧 0원 → 5,000원 (사유: 보상)"처럼 한 문장으로 보여 주고, 펼치면 칸마다 전→후 표를 보여 준다.
// 이 파일은 React·다른 모듈을 쓰지 않는다: node --test로 바로 돌리려고

export type AuditRowLike = {
  createdAt: string;
  admin: { name: string; username: string } | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  targetLabel?: string | null;
  summary: Record<string, unknown> | null;
  ip: string | null;
  requestId?: string | null;
  userAgent?: string | null;
};

type Change = { from: unknown; to: unknown };

/** 칸 이름 → 한국어 (모르는 칸은 그대로) */
const FIELD: Record<string, string> = {
  creditKrw: '크레딧',
  weeklyCreditKrw: '주간 크레딧',
  maxWorkspaces: '작업실 수 한도',
  maxProjectsPerWorkspace: '프로젝트 수 한도',
  maxFilesPerProject: '자료 수 한도',
  monthlyPriceKrw: '월 구독 가격',
  unitPriceKrw: '장당 단가',
  listPriceKrw: '기준 단가',
  edition: '요금제',
  endsAt: '끝나는 날',
  on: '켜짐',
  title: '제목',
  body: '본문',
  display: '보이는 곳',
  audience: '대상 요금제',
  startsOn: '시작일',
  endsOn: '종료일',
  priority: '순서',
  active: '켜짐',
  dismissible: '닫기 허용',
  ctaLabel: '버튼 문구',
  ctaUrl: '버튼 링크',
  embeds: '첨부 자료',
  label: '표시 이름',
  model: '공급사 모델',
  description: '설명',
  enabled: '켜짐',
  isDefault: '기본 모델',
  sortOrder: '순서',
  role: '역할',
  name: '이름',
  username: '아이디',
  email: '이메일',
  status: '상태',
  reason: '사유',
};

/** 칸 이름을 한국어로 (펼친 전→후 표·복사 글 공용). 모르는 칸은 영문 그대로 */
export const fieldLabel = (k: string): string => FIELD[k] ?? k;

const LIMITS = new Set(['maxWorkspaces', 'maxProjectsPerWorkspace', 'maxFilesPerProject']);
const MONEY = new Set(['creditKrw', 'weeklyCreditKrw', 'monthlyPriceKrw', 'unitPriceKrw', 'listPriceKrw', 'amountKrw']);

const SWITCH: Record<string, string> = {
  signup_blocked: '새 가입 차단',
  ai_paused: 'AI 시안 일시 중지',
  share_links_paused: '공유 링크 일시 중지',
};

const REASON: Record<string, string> = {
  no_account: '없는 계정',
  disabled: '비활성 계정',
  wrong_password: '비밀번호 틀림',
  wrong_totp: '인증 코드 틀림',
  locked: '잠긴 계정',
  // 예전 기록의 값
  unknown: '없는 계정',
  wrong: '비밀번호 틀림',
};

/** 값 한 개를 읽기 좋게: 돈은 원, 참·거짓은 켬·끔, 날짜 꼴은 YYYY-MM-DD, 없음은 '없음' */
export function fmt(field: string, v: unknown): string {
  // 한도 칸의 빈 값은 '없음'이 아니라 '제한 없음'이다 (plan_entitlements null = 제한 없음)
  if ((v === null || v === undefined) && LIMITS.has(field)) return '제한 없음';
  if (v === null || v === undefined || v === '') return '없음';
  if (MONEY.has(field) && typeof v === 'number') return `${v.toLocaleString('ko-KR')}원`;
  if (typeof v === 'boolean') return v ? '켬' : '끔';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return v.slice(0, 10);
  if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ') : '없음';
  if (typeof v === 'object') return JSON.stringify(v);
  const s = String(v);
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

export const changesOf = (row: Pick<AuditRowLike, 'summary'>): [string, Change][] => {
  const c = row.summary?.changes;
  if (!c || typeof c !== 'object') return [];
  // 예전 기록 중 일부(내 계정 정보 변경)는 {before, after}로 남았다 → 같은 {from, to}로 읽는다
  type Raw = { from?: unknown; to?: unknown; before?: unknown; after?: unknown };
  return Object.entries(c as Record<string, Raw>).map(([k, v]) => [
    k,
    'from' in v || 'to' in v ? { from: v.from, to: v.to } : { from: v.before, to: v.after },
  ]);
};

/** 대상: 이름이 있으면 이름, 없으면 긴급 설정은 한국어 이름, 그 밖은 id */
export function targetText(row: AuditRowLike): string {
  if (row.targetLabel) return row.targetLabel;
  if (row.targetType === 'setting' && row.targetId) return SWITCH[row.targetId] ?? row.targetId;
  return row.targetId ?? '';
}

/** 한 줄 문장. 동작 이름(actionLabel)은 화면의 ACTION 표에서 받아 온다 */
export function sentence(row: AuditRowLike, actionLabel: string): string {
  const who = targetText(row);
  const s = row.summary ?? {};
  const changes = changesOf(row);
  const reason = typeof s.reason === 'string' && s.reason ? ` (사유: ${s.reason})` : '';
  if (row.action === 'auth.login.fail') {
    const why = REASON[String(s.reason)] ?? String(s.reason ?? '');
    return `로그인 실패 · ${s.username ?? who}${why ? ` · ${why}` : ''}${s.step === 'totp' ? ' (인증 코드 단계)' : ''}`;
  }
  if (row.action === 'account.credit' && typeof s.amountKrw === 'number') {
    const sign = s.amountKrw >= 0 ? '+' : '−';
    return `${who}의 크레딧 ${sign}${Math.abs(s.amountKrw).toLocaleString('ko-KR')}원${reason}`;
  }
  if (changes.length) {
    const parts = changes
      .slice(0, 3)
      .map(([k, c]) => `${FIELD[k] ?? k} ${fmt(k, c.from)} → ${fmt(k, c.to)}`)
      .join(', ');
    const more = changes.length > 3 ? ` 외 ${changes.length - 3}개` : '';
    return `${who ? `${who}: ` : ''}${actionLabel} · ${parts}${more}${reason}`;
  }
  return `${who ? `${who}: ` : ''}${actionLabel}${reason}`;
}

/** 복사용 전체 글 (채팅·이슈에 붙여 넣기 좋게) */
export function detailText(row: AuditRowLike, actionLabel: string): string {
  const lines = [
    `[감사 기록] ${row.createdAt}`,
    `관리자: ${row.admin ? `${row.admin.name} (${row.admin.username})` : '-'}`,
    `동작: ${actionLabel} (${row.action})`,
    `대상: ${targetText(row) || '-'}${row.targetId && row.targetId !== targetText(row) ? ` [${row.targetType ?? ''} ${row.targetId}]` : ''}`,
    `내용: ${sentence(row, actionLabel)}`,
  ];
  const changes = changesOf(row);
  if (changes.length) {
    lines.push('변경 항목:');
    for (const [k, c] of changes) lines.push(`  - ${FIELD[k] ?? k}: ${fmt(k, c.from)} → ${fmt(k, c.to)}`);
  }
  const rest = Object.entries(row.summary ?? {}).filter(([k]) => k !== 'changes' && k !== 'reason');
  if (rest.length) lines.push(`추가 정보: ${rest.map(([k, v]) => `${k}=${fmt(k, v)}`).join(', ')}`);
  if (typeof row.summary?.reason === 'string' && row.summary.reason && row.action !== 'auth.login.fail')
    lines.push(`사유: ${row.summary.reason}`);
  lines.push(`IP: ${row.ip ?? '-'} · 브라우저: ${row.userAgent ?? '-'} · 요청 id: ${row.requestId ?? '-'}`);
  return lines.join('\n');
}
