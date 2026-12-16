import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { blockEnterSubmit } from '../../../core/enterGuard';
import { ApiError, api } from '../../../core/api';
import { listsChanged, realtimeOpen } from '../../../core/realtime';
import { dayTime, weeklyLine, won, wonWhole, type WeeklyCredit } from '../../../core/labels';
import { setQueries, setQuery, useLocation } from '../../../core/router';
import { Dialog, Empty, ErrorLine, Field, I, Icon, Loaded, Menu, Tabs, useAction, useLoad, type MenuItem, ConfirmDialog, type ConfirmAsk } from '../../../core/ui';
import type { Ctx } from '../Project';
import { useRefreshOnFocus } from '../../../core/useRefreshOnFocus';

import { Thumb } from './Thumb';
import type { AiCost } from './AiCost';
import { Allowance } from './Allowance';
import { Talk } from './Talk';
import { PhotoViewer } from '../../../core/PhotoViewer';
import { UpgradeButton } from '../../workspaces/LicenseBadge';
import { CreateShareLink } from './Deliveries';

type VStatus = 'QUEUED' | 'GENERATING' | 'READY' | 'FAILED' | 'CANCELLED';
type Review = 'INTERNAL' | 'IN_REVIEW' | 'CHANGES_REQUESTED' | 'APPROVED' | 'SUPERSEDED';
type Summary = { id: string; version: number; status: VStatus; reviewStatus: Review; imageCount: number; createdAt: string };
type Draft = { id: string; title: string; status: 'OPEN' | 'APPROVED' | 'ARCHIVED'; versions: Summary[]; createdAt: string };
type Version = Summary & {
  draft: { id: string; title: string; status: Draft['status'] };
  instructions: string | null;
  images: { fileId: string; index: number; width: number; height: number; hasThumbnail: boolean }[];
  job: { errorCode: string | null; startedAt: string | null } | null;
  approval: { approvedBy: { name: string }; note: string | null; imageIndex: number | null } | null;
  requestedBy: { name: string };
  model: { label: string } | null; // 만들 때 고른 AI 모델 (팀만, 모델 목록이 없으면 null)
};
/** GET /ai-models 한 줄 (켜진 모델). 단가는 예상 사용량(estimate)이 권한에 맞춰 알려 준다 */
type AiModel = { id: string; label: string; description: string | null; isDefault: boolean };
// creditKrw: 대표 계정의 크레딧 잔액 (관리자 이상만, 아니면 null). 무료 계정은 크레딧이 모자라면 reason CREDIT_INSUFFICIENT.
// 월 한도는 없다: 막는 이유는 무료 계정의 크레딧 부족과 보관·종료뿐 (BE usage.service.ts [월 한도는 없다])
type Estimate = { amountKrw: number | null; creditKrw?: number | null; weeklyCredit?: WeeklyCredit | null; allowed: boolean; reason: string | null };

/** 시안 목록 한 페이지 (BE DraftPage) */
type DraftPage = { items: Draft[]; nextCursor: string | null; archivedCount: number };
const DRAFT_PAGE = 30;
/** 따로 받은 묶음(?draft=)을 목록 끝에 붙인다. 목록에 이미 있으면 목록 쪽(최신)을 쓴다 */
const withSingle = (items: Draft[], one: Draft | null | undefined) => (one && !items.some((d) => d.id === one.id) ? [...items, one] : items);

const MAKING: VStatus[] = ['QUEUED', 'GENERATING'];
const V_LABEL: Record<VStatus, string> = { QUEUED: '대기 중', GENERATING: '생성 중', READY: '생성 완료', FAILED: '생성 실패', CANCELLED: '생성 취소' };
const R_LABEL: Record<Review, string> = {
  INTERNAL: '팀 검토 중',
  IN_REVIEW: '광고주 검토 중',
  CHANGES_REQUESTED: '수정 요청',
  APPROVED: '승인됨',
  SUPERSEDED: '검토 끝남',
};
// 광고주에게는 팀 쪽 말('광고주가 보는 중', '다 만들었어요')이 남 얘기처럼 읽혀, 메타 줄을 광고주 입장의 짧은 말로 바꾼다 (광고주는 INTERNAL을 못 본다)
const R_CLIENT: Partial<Record<Review, string>> = {
  IN_REVIEW: '검토해 주세요',
  CHANGES_REQUESTED: '수정 요청함',
  APPROVED: '승인함',
  SUPERSEDED: '지난 시안',
};
const REASON: Record<string, string> = {
  PROJECT_ARCHIVED: '보관한 프로젝트라 만들 수 없어요.',
  PROJECT_CLOSED: '끝난 프로젝트라 만들 수 없어요.',
  CREDIT_INSUFFICIENT: '무료 크레딧을 다 썼어요. 대표에게 알려 주세요.',
};

/** 비용이 드는 생성 요청의 Idempotency-Key (API.md "중복 요청 방지").
 *  보내는 내용이 같으면 같은 키 → 응답을 못 받아 다시 눌러도 두 번 만들어지지 않는다. 내용을 고치면 새 키 */
// crypto.randomUUID는 https·localhost에서만 있다 → http로 연 개발 서버(휴대폰 QA의 LAN 주소)에서 렌더 중 터지지 않게
// 어디서나 되는 getRandomValues로 16바이트(UUID와 같은 세기)를 만든다
const useIdemKey = (deps: unknown[]) =>
  // eslint-disable-next-line react-hooks/use-memo, react-hooks/exhaustive-deps -- 부르는 쪽이 넘긴 deps가 바뀔 때만 새 멱등 키를 만든다
  useMemo(() => ({ 'Idempotency-Key': Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('') }), deps);

/** 생성이 503 QUEUE_UNAVAILABLE이면 묶음·버전은 이미 FAILED로 저장돼 있다 → 그 id (같은 요청을 다시 보내면 실패한 묶음이 또 생긴다) */
const queueFailed = (e: unknown) =>
  e instanceof ApiError && e.code === 'QUEUE_UNAVAILABLE' ? (e.details[0] as { draftId: string; versionId: string } | undefined) : undefined;

export default function DraftsTab({ ctx }: { ctx: Ctx }) {
  const pid = ctx.project.id;
  const { query } = useLocation();
  // 묶음 목록은 커서 페이지로 나눠 받는다 (BE GET /projects/:pid/drafts?cursor=&limit=). 받은 페이지 수는 ref에 둔다:
  // useLoad의 deps에 넣으면 '더 보기'마다 대상이 바뀐 것으로 보여 목록이 뼈대로 깜빡인다. 다시 읽기(포커스·실시간·폴링)는
  // 받아 둔 페이지 수만큼 처음부터 다시 읽어, 순서가 바뀌어도(최근 변경 순) 빠지거나 겹치는 묶음이 없다
  const pages = useRef(1);
  const drafts = useLoad(async () => {
    let items: Draft[] = [];
    let cursor: string | null = null;
    let archivedCount = 0;
    for (let i = 0; i < pages.current; i++) {
      const q = new URLSearchParams({ limit: String(DRAFT_PAGE) });
      if (cursor) q.set('cursor', cursor);
      const p: DraftPage = await api.get<DraftPage>(`/projects/${pid}/drafts?${q}`);
      items = items.concat(p.items);
      cursor = p.nextCursor;
      archivedCount = p.archivedCount;
      if (!cursor) break;
    }
    return { items, more: cursor !== null, archivedCount };
  }, [pid]);
  // 프로젝트를 바꾸면 첫 페이지부터 (렌더 중 ref를 바꾸지 않게 effect에서)
  useEffect(() => () => void (pages.current = 1), [pid]);
  // 주소로 고른 묶음(?draft=)이 받은 페이지에 없으면(오래된 묶음 링크·알림) 그 묶음만 따로 받는다
  const want = query.get('draft');
  const inList = !!drafts.data?.items.some((d) => d.id === want);
  const single = useLoad(
    () => (want && drafts.data && !inList ? api.get<Draft>(`/drafts/${want}`).catch(() => null) : Promise.resolve(null)),
    [want, inList, !!drafts.data],
  );
  // useRefreshOnFocus가 함수가 바뀔 때마다 구독을 다시 걸지 않게 고정한다 (두 reload는 deps가 같으면 그대로다)
  const { reload: reloadList } = drafts;
  const { reload: reloadSingle } = single;
  const reloadAll = useCallback(() => {
    reloadList();
    reloadSingle();
  }, [reloadList, reloadSingle]);
  useRefreshOnFocus(reloadAll, { projectId: pid });
  const qs = query.toString();
  useEffect(() => {
    const list = drafts.data && withSingle(drafts.data.items, single.data);
    if (!list?.length) return;
    // 다시 읽기(포커스·실시간)로 최신 묶음·버전이 맨 앞에 와도 보던 것이 바뀌어 쓰던 글이 날아가지 않게, 처음 고른 것을 주소에 적어 둔다
    const want = query.get('draft');
    const found = list.find((x) => x.id === want);
    // ?draft는 있는데 목록에 아직 없으면(새 묶음을 만든 뒤 다시 읽는 중이라 낡은 목록이 보이는 때) 다른 묶음의 버전을 주소에 박지 않는다.
    // 여기서 list[0]의 버전을 적으면 새 목록이 와도 ?version이 이미 차 있어 고쳐지지 않고, 새 묶음을 고른 채 옛 묶음 버전이 보인다
    if (want && !found) return;
    const d = found ?? list[0];
    // 두 키를 한 번에 바꾼다: 따로 부르면 이동·전체 렌더가 두 번 일어났다 (#8-2)
    const next: Record<string, string> = {};
    if (!want) next.draft = d.id;
    if (!query.get('version') && d.versions[0]) next.version = d.versions[0].id;
    if (Object.keys(next).length) setQueries(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- query는 매 렌더 새 객체라 문자열(qs)로 비교한다
  }, [drafts.data, single.data, qs]);
  // 의견의 author에는 역할이 없어, 광고주 글에 [광고주]를 붙이려고 프로젝트 참여자에서 광고주 id를 모은다.
  // 버전을 바꾸면 VersionView가 key로 새로 그려지므로, 의견 칸에서 읽으면 버전을 고를 때마다 같은 참여자 목록을 또 받는다 → 프로젝트마다 여기서 한 번만 읽는다
  const clients = useLoad(
    () => api.get<{ userId: string; role: 'ASSIGNEE' | 'CLIENT' }[]>(`/projects/${pid}/members`).then((ms) => new Set(ms.filter((m) => m.role === 'CLIENT').map((m) => m.userId))),
    [pid],
  );
  const [creating, setCreating] = useState(false);
  const team = !ctx.isClient;
  // 왼쪽 날개의 장수·비용 ('AI 비용'과 같은 기록). 팀만 (BE도 광고주에게 403).
  // 묶음 목록이 '실제로 바뀔 때'(버전 수·상태 — 생성 끝 등)만 다시 읽는다 (#3-3). 예전엔 drafts.data 객체를 deps로 둬서
  // 목록을 다시 읽을 때마다(포커스·실시간·폴링) 비용도 매번 다시 받았고, 목록이 오기 전·온 뒤 두 번 받았다
  const costKey = drafts.data?.items.map((d) => `${d.id}:${d.status}:${d.versions.map((x) => x.status).join('.')}`).join('|');
  const costs = useLoad(
    () => (team && costKey !== undefined ? api.get<AiCost>(`/projects/${pid}/ai-cost`).catch(() => null) : Promise.resolve(null)),
    [pid, team, costKey],
  );

  return (
    <Loaded state={drafts} rows={3}>
      {(page) => {
        const list = withSingle(page.items, single.data);
        const draft = list.find((d) => d.id === query.get('draft')) ?? list[0];
        const vid = query.get('version') ?? draft?.versions[0]?.id;
        const archived = list.filter((d) => d.status === 'ARCHIVED');
        // 보관함 숫자는 서버가 센 전체 개수 (받은 페이지에 없는 보관 묶음도 센다)
        const archivedTotal = Math.max(page.archivedCount, archived.length);
        return (
          <div className="stack-xl">
            {list.length === 0 ? (
              <>
                <Empty
                  title={team ? '아직 시안이 없어요' : '아직 보여 드릴 시안이 없어요'}
                  line={team ? '브리프와 참고 자료를 바탕으로 AI 시안을 만들 수 있어요.' : '제작팀이 시안을 보내면 여기에 보여요.'}
                />
                {team && ctx.canWrite && (
                  <button type="button" className="btn drafts-first" data-shortcut="draft.new" aria-keyshortcuts="N" onClick={() => setCreating(true)}>
                    <Icon d={I.sparkles} />
                    새 시안 만들기
                  </button>
                )}
              </>
            ) : (
              <div className={team && costs.data ? 'drafts drafts--wing' : 'drafts'}>
                {/* 묶음이 늘어도 끝없이 길어지지 않게 높이를 묶는다(drafts-scroll). 보관한 묶음은 손볼 일이 없어 맨 아래 접힌 '보관함'으로 뺀다.
                    지금 보는 묶음이 보관함에 있으면 처음부터 펼쳐 둔다: 접혀 있으면 어느 묶음을 보는지 안 보인다 */}
                <div className="drafts-side">
                <nav className="draft-list drafts-scroll" aria-label="시안 묶음" data-keylist>
                  {/* 새 묶음은 목록 맨 위에서 만든다: 목록 위에 따로 둔 단추는 단계 상자의 '시안 만들기'와 같은 일을 두 번 보였다 */}
                  {team && ctx.canWrite && (
                    <button type="button" className="draft-list__new" data-shortcut="draft.new" aria-keyshortcuts="N" onClick={() => setCreating(true)}>
                      <Icon d={I.plus} />
                      새 시안 만들기
                    </button>
                  )}
                  {list.filter((d) => d.status !== 'ARCHIVED').map((d) => draftItem(d, d.id === draft?.id, ctx.isClient))}
                  {page.more && (
                    <button
                      type="button"
                      className="btn btn--quiet btn--small"
                      onClick={() => {
                        pages.current++;
                        drafts.reload();
                      }}
                    >
                      더 보기
                    </button>
                  )}
                  {archivedTotal > 0 && (
                    <details className="disclosure" open={draft?.status === 'ARCHIVED'}>
                      <summary>보관함 ({archivedTotal})</summary>
                      <div className="draft-list">
                        {archived.map((d) => draftItem(d, d.id === draft?.id, ctx.isClient))}
                        {/* 아직 받지 않은 페이지에 있는 보관 묶음은 '더 보기'로 이어 받는다 */}
                        {archived.length < archivedTotal && <p className="muted">더 오래된 보관 묶음은 위의 '더 보기'로 불러와요.</p>}
                      </div>
                    </details>
                  )}
                </nav>
                </div>
                {draft && (
                  // 견적서처럼 시안 본문도 둥근 상자 하나로 묶는다 (app.css .quote-card)
                  <div className="stack-lg quote-card">
                    {vid && draft.versions.length > 1 && (
                      <Tabs
                        label="버전"
                        idPrefix="ver"
                        panelId="version-panel"
                        items={draft.versions.map((v) => ({ key: v.id, label: `${v.version}번째` }))}
                        value={vid}
                        onChange={(k) => setQuery('version', k)}
                      />
                    )}
                    {vid && (
                      <div role="tabpanel" id="version-panel" aria-labelledby={`ver-${vid}`}>
                        <VersionView key={vid} vid={vid} ctx={ctx} clients={clients.data} onChange={reloadAll} />
                      </div>
                    )}
                  </div>
                )}
                {/* 오른쪽 날개: 이 프로젝트의 장수·원가·청구 (팀만) */}
                {team && costs.data && <CostWing c={costs.data} />}
              </div>
            )}
            {creating && (
              <CreateDraft
                pid={pid}
                owner={isOwner(ctx)}
                onClose={() => setCreating(false)}
                onDone={(did) => {
                  setCreating(false);
                  drafts.reload();
                  setQuery('version', null);
                  setQuery('draft', did);
                  ctx.reload();
                }}
              />
            )}
          </div>
        );
      }}
    </Loaded>
  );
}

/** 묶음 목록의 한 줄. 진행 중 묶음은 최신 버전(versions는 최신부터)의 검토 상태를 붙여, 광고주가 볼 묶음·팀이 손볼 묶음을 눌러 보지 않고도 찾게 한다 */
function draftItem(d: Draft, current: boolean, isClient: boolean) {
  const latest = d.versions[0];
  return (
    <button
      key={d.id}
      type="button"
      className="draft-list__item"
      aria-current={current ? 'true' : undefined}
      onClick={() => {
        setQuery('version', null);
        setQuery('draft', d.id);
      }}
    >
      <span className="draft-list__title">{d.title}</span>
      <span className="draft-list__meta">
        {d.status === 'APPROVED' ? '승인됨' : d.status === 'ARCHIVED' ? '보관함' : latest ? `${latest.version}번째 · ${(isClient && R_CLIENT[latest.reviewStatus]) || R_LABEL[latest.reviewStatus]}` : ''}
      </span>
    </button>
  );
}

function VersionView({ vid, ctx, clients, onChange }: { vid: string; ctx: Ctx; clients?: Set<string>; onChange: () => void }) {
  const v = useLoad(() => api.get<Version>(`/draft-versions/${vid}`), [vid]);
  useRefreshOnFocus(v.reload, { projectId: ctx.project.id });
  const making = v.data && MAKING.includes(v.data.status);
  // 만드는 동안 2초마다 다시 본다 (끝나면 멈춤). 탭이 숨겨져 있으면 건너뛴다: 보지도 않는데 요청 제한만 쓴다.
  // 돌아오면 useRefreshOnFocus가 바로 한 번 읽는다
  useEffect(() => {
    if (!making) return;
    // 실시간 연결이 열려 있으면 서버가 '다 만들었어요·실패' 신호를 보내 useRefreshOnFocus가 다시 읽으므로 폴링은 쉰다 (#6-3).
    // 연결이 끊긴 동안만 2초 폴링이 메운다 (기록 탭 Activity.tsx와 같은 규칙)
    const t = setInterval(() => !document.hidden && !realtimeOpen() && v.reload(), 2000);
    return () => clearInterval(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 만드는 중인지(making)가 바뀔 때만 타이머를 다시 건다 (v는 매 렌더 새 객체)
  }, [making]);
  // 만들기가 끝난 순간에만 묶음 목록을 다시 읽는다
  const [wasMaking, setWasMaking] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 만들기가 시작됐음을 적어 두어 끝난 순간을 알아챈다
    if (making) setWasMaking(true);
    else if (wasMaking) {
      setWasMaking(false);
      onChange();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 만드는 중인지(making)가 바뀐 순간에만 돈다
  }, [making]);

  return (
    <Loaded state={v} rows={3}>
      {(ver) => <VersionBody ver={ver} ctx={ctx} clients={clients} reload={() => { v.reload(); onChange(); ctx.reload(); }} />}
    </Loaded>
  );
}

function VersionBody({ ver, ctx, clients, reload }: { ver: Version; ctx: Ctx; clients?: Set<string>; reload: () => void }) {
  const act = useAction();
  // 한 장뿐이면 그 장을 고른 것으로 둔다. 여러 장인데 안 고르면 승인 단추를 막는다:
  // 고르지 않고 승인하면 imageIndex가 null로 남아 제작팀이 어느 컷을 쓸지 모르고, 되돌리려면 관리자의 '승인 취소'가 필요하다
  const [pick, setPick] = useState<number | null>(ver.approval?.imageIndex ?? (ver.images.length === 1 ? ver.images[0].index : null));
  const mustPick = ver.images.length > 1 && pick === null;
  const [asking, setAsking] = useState(false);
  const [revising, setRevising] = useState(false);
  // 크게 보기: 새 탭(서명 URL)으로 나가지 않고 이 화면 위 창에서 넘겨 본다 (납품·공유 화면과 같은 PhotoViewer)
  const [at, setAt] = useState<number | null>(null);
  const team = !ctx.isClient;
  const open = ver.draft.status === 'OPEN';
  const writable = !ctx.project.archivedAt && ctx.project.status !== 'CLOSED';
  const canPick = ctx.isClient && ver.reviewStatus === 'IN_REVIEW';
  const post = (path: string, body?: unknown) => act.run(() => api.post(path, body)).then((ok) => ok && (listsChanged(), reload()));
  // 재시도도 사용량을 예약한다: 이 버전을 보는 동안은 같은 키 (응답을 못 받고 다시 눌러도 한 번만 처리)
  // 성공하면 새 키: 다시 만든 작업이 다음 읽기 전에 또 실패하면 상태는 FAILED 그대로라, 같은 키를 보내면 BE가 지난 성공을 되돌려주기만 한다
  const [retries, setRetries] = useState(0);
  const retryKey = useIdemKey([ver.id, ver.status, retries]);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const [sharing, setSharing] = useState(false);
  // 가끔 쓰는 일(공유 링크·보관·승인 취소)은 ⋯ 메뉴로 모은다. 보관·승인 취소는 창에서 한 번 더 묻는다
  const more: MenuItem[] = [];
  // 승인된 시안만 밖으로 공유할 수 있다 (BE share-link.service.ts createForVersion). 만든 링크 목록·취소는 납품 탭 아래 '공유 링크'
  if (team && ctx.canWrite && ver.reviewStatus === 'APPROVED')
    more.push({ label: '공유 링크 만들기', icon: I.link, onSelect: () => setSharing(true) });
  if (team && ctx.canWrite && open)
    more.push({
      label: '이 묶음 보관하기',
      icon: I.archive,
      onSelect: () =>
        setAsk({
          title: '이 묶음 보관하기',
          question: '더 이상 쓰지 않는 시안 묶음을 보관해요. 보관하면 새 버전을 만들 수 없어요.',
          confirmLabel: '보관하기',
          onConfirm: () => api.post(`/drafts/${ver.draft.id}/archive`).then(reload),
        }),
    });
  if (team && ctx.canManage && ver.reviewStatus === 'APPROVED')
    more.push({
      label: '승인 취소하기',
      icon: I.undo,
      danger: true,
      onSelect: () =>
        setAsk({
          title: '승인 취소하기',
          question: '광고주의 승인을 취소하고 다시 검토 중으로 돌려요. 광고주에게 메일이 가요.',
          confirmLabel: '승인 취소하기',
          onConfirm: () => api.post(`/draft-versions/${ver.id}/unapprove`, {}).then(reload),
        }),
    });
  const shown = at === null ? null : ver.images[at];
  // 머리의 상태 칩: 팀은 만드는 중·실패면 그 상태를, 다 만들었으면 검토 상태를 본다. 광고주는 자기 입장의 말(R_CLIENT)
  const state = team ? (ver.status === 'READY' ? R_LABEL[ver.reviewStatus] : V_LABEL[ver.status]) : R_CLIENT[ver.reviewStatus] ?? R_LABEL[ver.reviewStatus];

  return (
    <article className="stack-lg">
      <header className="version-head">
        <div className="version-head__text">
          <h3>
            {ver.draft.title}
            <span className="version-head__no">{ver.version}번째</span>
          </h3>
          <p className="muted">
            {ver.requestedBy.name} · {dayTime(ver.createdAt)}
            {team && ver.model && ` · ${ver.model.label}`}
          </p>
        </div>
        <span className={`chip version-head__state is-${ver.status === 'READY' ? ver.reviewStatus.toLowerCase() : ver.status.toLowerCase()}`}>{state}</span>
        {team && ver.instructions && (
          <p className="version-head__ask">
            <Icon d={I.sparkles} />
            <span>
              <b>AI에게 한 말</b> {ver.instructions}
            </span>
          </p>
        )}
      </header>

      {MAKING.includes(ver.status) ? (
        <div className="making" role="status">
          <span className="making__bar keep-motion" aria-hidden="true" />
          <p>{V_LABEL[ver.status]}. 완료되면 여기에 사진이 보여요.</p>
        </div>
      ) : ver.status === 'FAILED' || ver.status === 'CANCELLED' ? (
        <p className="notice">{ver.status === 'FAILED' ? '시안을 만들지 못했어요. 사용량은 돌려받았고, 다시 만들 수 있어요.' : '만들기를 멈춘 버전이에요.'}</p>
      ) : (
        // 장수(--n)에 따라 칸 수와 최대 폭을 정한다: 넓은 화면에서 한 장이 화면을 다 덮거나, 좁은 화면에서 네 장이 세로로 길게 늘어서지 않게
        <ul className="shots shots--draft" role="list" style={{ '--n': ver.images.length } as CSSProperties}>
          {ver.images.map((img, i) => {
            const chosen = ver.approval?.imageIndex === img.index;
            const picked = canPick && pick === img.index;
            const n = img.index + 1;
            return (
              <li key={img.index} className={chosen || picked ? 'shot is-chosen' : 'shot'}>
                <button type="button" className="shot__img gallery__open" onClick={() => setAt(i)} aria-label={`${n}번 사진 크게 보기`}>
                  <Thumb fileId={img.fileId} thumbnail={img.hasThumbnail} alt="" width={img.width} height={img.height} />
                  <span className="shot__no" aria-hidden="true">
                    {n}
                  </span>
                  {(chosen || picked) && (
                    <span className="shot__badge" aria-hidden="true">
                      <Icon d={I.check} />
                    </span>
                  )}
                </button>
                {/* 고르기는 사진 아래 큰 단추로: 작은 라디오 점은 잘 안 보이고, 사진을 누르는 건 크게 보기라 겹친다 */}
                {canPick ? (
                  <button type="button" className={picked ? 'btn shot__pick' : 'btn btn--quiet shot__pick'} aria-pressed={picked} onClick={() => setPick(picked && ver.images.length > 1 ? null : img.index)}>
                    <Icon d={I.check} />
                    {picked ? `${n}번을 골랐어요` : `${n}번 고르기`}
                  </button>
                ) : (
                  chosen && <span className="shot__label">{ctx.isClient ? '내가 고른 사진' : '광고주가 고른 사진'}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {ver.approval && (
        <p className="sealed">
          {ver.approval.approvedBy.name}님이 승인했어요{ver.approval.note ? `: ${ver.approval.note}` : ''}
        </p>
      )}

      {/* 광고주가 할 일은 한 상자에 모은다: 고른 사진·정하기·고쳐 달라기가 한눈에 보이게 */}
      {writable && canPick && (
        <div className="decide">
          <p id={`pick-hint-${ver.id}`}>{mustPick ? '마음에 드는 사진을 하나 골라 주세요.' : pick === null ? '이 시안으로 정할까요?' : `${pick + 1}번 사진으로 정할까요?`}</p>
          <div className="decide__acts">
            <button type="button" className="btn btn--quiet" onClick={() => setAsking(true)}>
              <Icon d={I.message} />
              고쳐 주세요
            </button>
            {/* 사진을 고르기 전엔 단추가 꺼져 있다. 화면 읽기 프로그램은 '꺼진 단추'만 읽고 이유를 모르므로 안내 문장을 aria-describedby로 잇는다 */}
            <button
              type="button"
              className="btn"
              disabled={act.busy || mustPick}
              aria-describedby={`pick-hint-${ver.id}`}
              // 광고주는 승인을 되돌릴 수 없다(승인 취소는 팀 관리자 메뉴뿐) → 한 번 더 묻는다
              onClick={() =>
                setAsk({
                  title: '이 사진으로 정할까요',
                  question: `${pick === null ? '이 시안으로' : `${pick + 1}번 사진으로`} 정해요. 바꾸려면 제작팀에 요청해야 해요.`,
                  confirmLabel: pick === null ? '이 시안으로 정하기' : `${pick + 1}번으로 정하기`,
                  danger: false,
                  onConfirm: () => api.post(`/draft-versions/${ver.id}/approve`, { imageIndex: pick }).then(() => { listsChanged(); reload(); }),
                })
              }
            >
              <Icon d={I.approve} />
              {pick === null ? '이 시안으로 정하기' : `${pick + 1}번으로 정하기`}
            </button>
          </div>
        </div>
      )}

      {/* 생성 취소는 보관·끝난 프로젝트에서도 보인다: 비용을 멈추는 일이라 서버도 받는다 (drafts.controller.ts cancel) */}
      {team && MAKING.includes(ver.status) && !ver.job?.startedAt && !writable && (
        <div className="actions actions--start">
          <button type="button" className="btn btn--quiet" disabled={act.busy} onClick={() => post(`/draft-versions/${ver.id}/cancel`)}>
            <Icon d={I.close} />
            생성 취소
          </button>
        </div>
      )}
      {writable && team && (
        <div className="actions actions--start">
          {MAKING.includes(ver.status) && !ver.job?.startedAt && (
            <button type="button" className="btn btn--quiet" disabled={act.busy} onClick={() => post(`/draft-versions/${ver.id}/cancel`)}>
              <Icon d={I.close} />
              생성 취소
            </button>
          )}
          {ctx.canWrite && open && (ver.status === 'FAILED' || ver.status === 'CANCELLED') && (
            <button type="button" className="btn" disabled={act.busy} onClick={() => act.run(() => api.post(`/draft-versions/${ver.id}/retry`, {}, retryKey)).then((ok) => ok && (setRetries((n) => n + 1), reload()))}>
              <Icon d={I.refresh} />
              다시 만들기
            </button>
          )}
          {ctx.canWrite && open && ver.status === 'READY' && ver.reviewStatus === 'INTERNAL' && (
            <button type="button" className="btn" disabled={act.busy} onClick={() => post(`/draft-versions/${ver.id}/review`)}>
              <Icon d={I.send} />
              광고주에게 보여 주기
            </button>
          )}
          {ctx.canWrite && open && !MAKING.includes(ver.status) && (
            <button type="button" className="btn btn--quiet" onClick={() => setRevising(true)}>
              <Icon d={I.edit} />
              고쳐서 새로 만들기
            </button>
          )}
          {more.length > 0 && <Menu label="이 시안 더 보기" items={more} align="start" />}
        </div>
      )}
      {act.error && <ErrorLine text={act.error} />}

      <Comments ver={ver} ctx={ctx} clients={clients} />

      <PhotoViewer at={at} count={ver.images.length} title={shown ? `${ver.draft.title} ${shown.index + 1}번` : ''} onAt={setAt}>
        {/* key: 다음 사진으로 넘기면 앞 사진을 지우고 새로 받는다 (Thumb가 fileId마다 서명 URL을 받는다) */}
        {shown && <Thumb key={shown.fileId} fileId={shown.fileId} thumbnail={false} alt={`${shown.index + 1}번 사진`} width={shown.width} height={shown.height} />}
      </PhotoViewer>
      {asking && (
        <NoteDialog
          title="무엇을 고칠까요"
          help="제작팀이 읽고 새 버전을 만들어요. 예: 배경을 더 밝게 해 주세요."
          submit="고쳐 달라고 보내기"
          icon={I.send}
          onClose={() => setAsking(false)}
          onSubmit={(note) => api.post(`/draft-versions/${ver.id}/request-changes`, { note }).then(() => { setAsking(false); listsChanged(); reload(); })}
        />
      )}
      {revising && <ReviseDialog pid={ctx.project.id} owner={isOwner(ctx)} ver={ver} onClose={() => setRevising(false)} onDone={reload} />}
      {sharing && <CreateShareLink path={`/draft-versions/${ver.id}/share-links`} onClose={() => setSharing(false)} onDone={() => undefined} />}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </article>
  );
}

/** 고쳐서 새 버전 만들기. 만든 뒤에는 새 버전으로 옮겨 가 진행 표시를 보여 준다 (?version=이 옛 버전에 머물지 않게) */
function ReviseDialog({ pid, owner, ver, onClose, onDone }: { pid: string; owner: boolean; ver: Version; onClose: () => void; onDone: () => void }) {
  const [instructions, setInstructions] = useState('');
  // 새 버전도 같은 장수만큼 비용·크레딧을 쓴다(BE는 원래 버전의 장수를 그대로 씀) → 새 시안 창처럼 미리 보여 주고 막는다
  // 고쳐서 새로 만들기는 원본 버전의 모델·단가를 그대로 쓴다 → 예상 사용량도 그 버전 기준(versionId)
  const est = useLoad(() => api.get<Estimate>(`/projects/${pid}/drafts/estimate?imageCount=${ver.imageCount}&versionId=${ver.id}`), [pid, ver.imageCount, ver.id]);
  const key = useIdemKey([instructions]);
  const go = (versionId: string) => {
    onClose();
    setQuery('version', versionId);
    onDone(); // 묶음 목록(버전 탭)과 프로젝트 상태를 다시 읽는다
  };
  return (
    <NoteDialog
      title="어떻게 고칠까요"
      help="원하는 수정 사항을 입력해 주세요. 예: 배경을 더 밝게, 캔들을 더 크게."
      submit="새 버전 만들기"
      icon={I.sparkles}
      note={instructions}
      setNote={setInstructions}
      extra={
        <>
          {ver.model && <p className="muted">AI 모델: {ver.model.label} (처음 만든 모델 그대로)</p>}
          <Loaded state={est} rows={1}>{(e) => <EstimateLine e={e} owner={owner} />}</Loaded>
        </>
      }
      blocked={est.data?.allowed === false}
      onClose={onClose}
      onSubmit={async () => {
        try {
          const nv = await api.post<{ id: string }>(`/drafts/${ver.draft.id}/versions`, { instructions, sourceVersionId: ver.id }, key);
          go(nv.id);
        } catch (e) {
          // 큐에 넣지 못했으면 버전은 이미 FAILED로 저장됐다 → 그 버전('다시 만들기' 단추)으로 보낸다
          const failed = queueFailed(e);
          if (!failed) throw e;
          go(failed.versionId);
        }
      }}
    />
  );
}

/** 이 프로젝트 작업실의 대표인지 (결제·업그레이드는 대표만) */
const isOwner = (ctx: Ctx) => ctx.project.myAccess?.workspaceRole === 'OWNER';

/**
 * 금액·크레딧 안내. 새 시안 창과 고쳐서 새로 만들기 창이 함께 쓴다.
 * 무료 계정이 크레딧에 막히면: 대표에게는 '업그레이드'(설정창 '요금제와 결제'를 이 창 위에 연다), 다른 사람에게는 '대표에게 요청해 주세요'
 */
function EstimateLine({ e, owner }: { e: Estimate; owner: boolean }) {
  // 크레딧이 있으면 비용을 크레딧에서 먼저 낸다는 것도 같이 말한다
  const credit = e.weeklyCredit ? weeklyLine(e.weeklyCredit) : e.creditKrw ? `크레딧 ${wonWhole(e.creditKrw)}에서 먼저 차감돼요` : '';
  // 한 문단에 이어 쓰면 줄이 아무 데서나 꺾여 읽기 어려웠다: 금액 · 크레딧을 한 줄씩
  if (e.allowed)
    return (
      <ul className="plain estimate-lines">
        {e.amountKrw ? (
          <li>
            이번 시안 <strong>{won(e.amountKrw)}</strong>
          </li>
        ) : null}
        {/* 글 모델이 브리프·자료를 프롬프트로 정리하는 값은 만들기 전엔 알 수 없어 실제 든 만큼 더한다 (BE usage.service.ts settle) */}
        {e.amountKrw ? <li className="muted">+ 자료 프롬프트 변환 AI: 실제 사용 금액만큼 (보통 몇십 원)</li> : null}
        {credit && <li className="muted">{credit}</li>}
      </ul>
    );
  if (e.reason === 'CREDIT_INSUFFICIENT')
    return (
      <div className="limit-hit" role="status">
        <p>
          크레딧이 모자라요.{e.weeklyCredit ? ` ${weeklyLine(e.weeklyCredit)}.` : ''}{e.creditKrw ? ` 남은 크레딧은 ${wonWhole(e.creditKrw)}이에요.` : ''} PRO로 올리면 계속 만들 수 있어요.
          {!owner && ' 대표에게 요청해 주세요.'}
        </p>
        {owner && <UpgradeButton />}
      </div>
    );
  return <p className="error-line">{REASON[e.reason ?? ''] ?? '지금은 만들 수 없어요.'}</p>;
}

function NoteDialog({ title, help, submit, icon, onClose, onSubmit, note: outerNote, setNote: outerSetNote, extra, blocked }: {
  title: string;
  help: string;
  submit: string;
  /** 보내기 단추 앞 아이콘: 같은 창이 '고쳐 달라고 보내기'(send)와 '새 버전 만들기'(sparkles)에 쓰여 부르는 쪽이 고른다 */
  icon: string;
  onClose: () => void;
  onSubmit: (note: string) => Promise<unknown>;
  // 부르는 쪽이 글을 알아야 할 때(새 버전의 Idempotency-Key를 글에 맞춰 바꿀 때) 넘긴다
  note?: string;
  setNote?: (v: string) => void;
  /** 입력칸 아래에 붙일 안내(예: 금액·크레딧) */
  extra?: ReactNode;
  /** true면 보내기 단추를 막는다(예: 크레딧이 모자람) */
  blocked?: boolean;
}) {
  const [innerNote, setInnerNote] = useState('');
  const note = outerNote ?? innerNote;
  const setNote = outerSetNote ?? setInnerNote;
  const act = useAction();
  return (
    <Dialog open title={title} onClose={onClose} dirty={!!note.trim()}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); act.run(() => onSubmit(note)); }}>
        <Field label="내용" help={help}>
          <textarea className="input" value={note} onChange={(e) => setNote(e.target.value)} required autoFocus />
        </Field>
        {extra}
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            취소
          </button>
          <button type="submit" className="btn" disabled={act.busy || !note.trim() || blocked}>
            <Icon d={icon} />
            {submit}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function CreateDraft({ pid, owner, onClose, onDone }: { pid: string; owner: boolean; onClose: () => void; onDone: (draftId: string) => void }) {
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState('');
  const [count, setCount] = useState(2);
  // AI 모델: 켜진 모델이 있으면 고른다 (기본 모델을 미리 고름). 목록이 비면 고르지 않고 서버 기본 모델로 만든다
  // 모델마다 1장 예상 금액도 같이 읽어 드롭다운에 '약 N원/장'으로 붙인다. 단가는 계정 계약 단가·요금제·할인까지 반영한 값이고,
  // 단가를 볼 수 없는 역할이면 서버가 amountKrw를 null로 줘서 금액 없이 이름만 보인다 (모델 설명에는 단가를 적지 않는다)
  // 단가는 한 번에 받는다 (GET …/drafts/model-prices): 모델 수만큼 예상 사용량을 부르지 않게
  const models = useLoad(async () => {
    const [l, prices] = await Promise.all([
      api.get<AiModel[]>('/ai-models'),
      api.get<{ modelId: string; unitPriceKrw: number | null }[]>(`/projects/${pid}/drafts/model-prices`).catch(() => []),
    ]);
    const price = new Map(prices.map((p) => [p.modelId, p.unitPriceKrw]));
    return l.map((m) => ({ ...m, price: price.get(m.id) ?? null }));
  }, [pid]);
  const [picked, setPicked] = useState<string | null>(null);
  const list = models.data ?? [];
  const modelId = picked ?? (list.find((m) => m.isDefault) ?? list[0])?.id ?? null;
  const est = useLoad(
    () => api.get<Estimate>(`/projects/${pid}/drafts/estimate?imageCount=${count}${modelId ? `&modelId=${modelId}` : ''}`),
    [pid, count, modelId],
  );
  const act = useAction();
  const key = useIdemKey([title, instructions, count, modelId]);
  return (
    // dirty: 이름·지시를 쓰다 바깥을 눌러도 사라지지 않게 한 번 묻는다 (#11-7)
    <Dialog open title="새 시안 만들기" onClose={onClose} dirty={!!(title.trim() || instructions.trim())}>
      <form
        className="stack"
        // 이름 칸 Enter로 유료 생성이 바로 나가던 것을 막는다: 만들기는 단추로만 (#11-1)
        onKeyDown={blockEnterSubmit}
        onSubmit={(e) => {
          e.preventDefault();
          act.run(async () => {
            try {
              const d = await api.post<Draft>(`/projects/${pid}/drafts`, { title, instructions: instructions || undefined, imageCount: count, modelId: modelId ?? undefined }, key);
              onDone(d.id);
            } catch (e) {
              // 큐에 넣지 못했으면 묶음은 이미 실패한 버전으로 저장됐다 → '만들기'를 또 눌러 실패한 묶음을 늘리지 않게 그 묶음으로 보낸다
              const failed = queueFailed(e);
              if (!failed) throw e;
              onDone(failed.draftId);
            }
          });
        }}
      >
        <Field label="이 시안의 이름" help="예: 따뜻한 자연광">
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} required autoFocus />
        </Field>
        <Field label="추가 생성 지시 (선택)" help="예: 나무 테이블 위에, 아침 햇살">
          <textarea className="input" value={instructions} onChange={(e) => setInstructions(e.target.value)} />
        </Field>
        {list.length > 0 && (
          // 모델마다 장당 단가·한도 차감이 달라 고른 모델로 아래 예상 사용량을 다시 계산한다 (단가는 대표·관리자에게만 보인다)
          // 목록이 길어져 창을 다 차지하지 않게 드롭다운으로 고르고, 고른 모델의 설명만 아래에 보인다
          <Field label="AI 모델" help={(() => {
            const m = list.find((x) => x.id === modelId);
            return m?.description || undefined;
          })()}>
            <select className="input" value={modelId ?? ''} onChange={(e) => setPicked(e.target.value)}>
              {list.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                  {m.price != null ? ` · 약 ${won(m.price)}/장` : ''}
                  {m.isDefault ? ' (기본)' : ''}
                </option>
              ))}
            </select>
          </Field>
        )}
        <fieldset className="field">
          <legend className="field__label">몇 장 만들까요</legend>
          <div className="seg">
            {[1, 2, 3, 4].map((n) => (
              <label key={n} className="seg__item">
                <input type="radio" name="count" checked={count === n} onChange={() => setCount(n)} />
                {n}장
              </label>
            ))}
          </div>
        </fieldset>
        <Loaded state={est} rows={1}>
          {(e) => <EstimateLine e={e} owner={owner} />}
        </Loaded>
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            취소
          </button>
          <button type="submit" className="btn" disabled={act.busy || !title.trim() || est.data?.allowed === false} aria-busy={act.busy}>
            <Icon d={I.sparkles} />
            {count}장 만들기
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** clients = 프로젝트 광고주 id 모음 (DraftsTab이 프로젝트마다 한 번 읽어 내려 준다). 모양·동작은 납품 회차와 함께 쓰는 Talk */
function Comments({ ver, ctx, clients }: { ver: Version; ctx: Ctx; clients?: Set<string> }) {
  return (
    <Talk
      id={ver.id}
      ctx={ctx}
      clients={clients}
      listUrl={`/draft-versions/${ver.id}/comments`}
      postUrl={`/draft-versions/${ver.id}/comments`}
      delUrl={(cid) => `/draft-comments/${cid}`}
      // 보관한 묶음은 BE가 의견 쓰기·지우기를 409로 막는다 → 써 보고 실패하기 전에 입력칸을 숨긴다
      writable={!ctx.project.archivedAt && ctx.project.status !== 'CLOSED' && ver.draft.status !== 'ARCHIVED'}
      about={{
        field: 'imageIndex',
        all: '사진 전체',
        label: '어느 사진에 대한 말인가요',
        // BE는 이 버전에 실제로 있는 번호만 받는다 → 사진이 있을 때(READY)만 고르게 한다
        // 의견은 늘 전체에 남긴다 (사진·파일 고르기 칸을 뺐다: 기록을 남기기 편하게). 예전에 고른 의견의 표시(tag)는 그대로 보인다
        options: [],
        tag: (c) => c.imageIndex != null && <span className="talk__tag">{c.imageIndex + 1}번 사진</span>,
      }}
    />
  );
}

/** 시안 탭 왼쪽 날개: 이 프로젝트의 AI 시안 장수·원가·청구 합계와 묶음별 합 (팀만) */
function CostWing({ c }: { c: AiCost }) {
  const groups = new Map<string, { title: string; images: number; cost: number; amount: number }>();
  for (const v of c.versions) {
    const g = groups.get(v.draftId) ?? { title: v.draftTitle, images: 0, cost: 0, amount: 0 };
    g.images += v.images;
    g.cost += v.costKrw ?? 0;
    g.amount += v.amountKrw ?? 0;
    groups.set(v.draftId, g);
  }
  return (
    <aside className="cost-wing" aria-label="AI 시안 장수와 비용">
      <p className="cost-wing__title">AI 시안 비용</p>
      <p className="cost-wing__total">
        {/* 원가는 매니저 이상에게만 온다 (담당자는 null) */}
        <b>{c.images}장</b>
        {c.costKrw !== null && ` · 원가 약 ${won(Math.round(c.costKrw))}`}
      </p>
      {/* 금액은 매니저 이상에게만 온다 (담당자는 null → 장수만) */}
      {c.amountKrw !== null && <p className="muted">청구 {wonWhole(c.amountKrw)}{(c.creditKrw ?? 0) > 0 && ` · 크레딧 ${wonWhole(c.creditKrw ?? 0)}`}</p>}
      {/* 견적서 AI 비용과 같은 '계정 크레딧' 칸: 주간 크레딧이 있으면 크레딧 중심 (Allowance.tsx) */}
      <Allowance weekly={c.weeklyCredit} quota={c.quota} creditBalanceKrw={c.creditBalanceKrw} />
      {groups.size > 0 && (
        <ul className="cost-wing__list" role="list">
          {/* key는 시안 id: 시안 이름은 사용자가 정해 겹칠 수 있다 (#11-9) */}
          {[...groups].map(([id, g]) => (
            <li key={id}>
              <span>{g.title}</span>
              <span className="muted">
                {g.images}장{c.costKrw !== null && ` · 약 ${won(Math.round(g.cost))}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
