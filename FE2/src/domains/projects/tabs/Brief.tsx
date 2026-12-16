import { useNavigationGuard } from '../../../core/useNavigationGuard';
import { leavesProject } from '../../../core/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { blockEnterSubmit } from '../../../core/enterGuard';
import { ApiError, api } from '../../../core/api';
import { dayTime } from '../../../core/labels';
import { setQueries, setQuery, useLocation } from '../../../core/router';
import { Avatar, ConfirmDialog, Dialog, Empty, ErrorLine, Field, I, Icon, IconButton, Loaded, useAction, useLoad, type ConfirmAsk } from '../../../core/ui';
import { useRefreshOnFocus } from '../../../core/useRefreshOnFocus';
import type { Ctx } from '../Project';
import { PersonName } from '../../../core/PersonName';
import { PeopleDialog } from './People';
import { TeamChip, type TeamRoleBadge } from '../../workspaces/TeamRoles';
import { warnBeforeLeave } from '../../../core/platform';
import { listsChanged } from '../../../core/realtime';
import { uiZoom } from '../../../core/uiScale';

type Deliverable = { type: 'PHOTO' | 'VIDEO' | 'ETC'; count: number; seconds?: number; note?: string };
type BriefBody = {
  productName: string;
  productFeatures: string;
  purpose: string;
  mood: string[];
  color: string[];
  lighting: string[];
  composition: string[];
  deliverables: Deliverable[];
  memo: string | null;
};
type Brief = BriefBody & {
  version: number;
  confirmed: boolean;
  confirmedBy: { name: string } | null;
  createdBy: { userId?: string; name: string };
  createdAt: string;
};
type Version = { version: number; createdBy: { userId?: string; name: string }; createdAt: string; confirmed: boolean };
/** GET /brief/diff의 한 줄. 글자 필드는 before·after, 배열 필드(키워드·결과물)는 added·removed도 온다 (API.md) */
type Change = { field: keyof BriefBody; before: unknown; after: unknown; added?: unknown[]; removed?: unknown[] };

const KEYWORDS: { key: 'mood' | 'color' | 'lighting' | 'composition'; label: string; example: string }[] = [
  { key: 'mood', label: '분위기', example: '따뜻한, 미니멀' },
  { key: 'color', label: '색감', example: '베이지, 우드톤' },
  { key: 'lighting', label: '빛', example: '자연광, 역광' },
  { key: 'composition', label: '구도', example: '위에서, 가까이' },
];
const KIND = { PHOTO: '사진', VIDEO: '영상', ETC: '기타' };
/** 비교 결과에서 필드 이름 대신 작성 폼의 칸 이름을 보여 준다 */
const FIELD: Record<keyof BriefBody, string> = {
  productName: '무엇을 찍나요',
  productFeatures: '제품 특징',
  purpose: '어디에 쓰나요',
  mood: '분위기',
  color: '색감',
  lighting: '빛',
  composition: '구도',
  deliverables: '받을 결과물',
  memo: '메모',
};

const deliverableText = (d: Deliverable) => `${KIND[d.type]} ${d.count}개${d.seconds ? `, ${d.seconds}초` : ''}${d.note ? `, ${d.note}` : ''}`;

/** 그 사이 다른 사람이 저장해 내가 본 버전이 최신이 아님 (저장·복원의 baseVersion, 광고주 확인) */
const isStale = (e: unknown) => e instanceof ApiError && e.code === 'BRIEF_NOT_LATEST';

const empty: BriefBody = {
  productName: '',
  productFeatures: '',
  purpose: '',
  mood: [],
  color: [],
  lighting: [],
  composition: [],
  deliverables: [], // 받을 결과물 입력은 뺐다: 새 브리프는 빈 목록
  memo: null,
};

export default function BriefTab({ ctx }: { ctx: Ctx }) {
  const pid = ctx.project.id;
  const brief = useLoad(() => api.get<Brief | null>(`/projects/${pid}/brief`), [pid]);
  const [editing, setEditing] = useState(false);
  const canEdit = ctx.canWrite && !ctx.isClient;
  // 위 '지금 할 일'의 '브리프 쓰기' 단추가 ?edit=1을 붙인다: 브리프가 이미 있어도 보기 화면이 아니라 편집 칸을 바로 연다.
  // 한 번 쓰고 지워, 새로고침·뒤로 가기 때 다시 편집이 열리지 않게 한다
  const askEdit = useLocation().query.get('edit') === '1';
  useEffect(() => {
    if (!askEdit) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- ?edit=1로 들어오면 편집 칸을 한 번 열고 주소에서 지운다
    if (canEdit) setEditing(true);
    setQuery('edit', null);
  }, [askEdit, canEdit]);
  // 이 탭은 다른 탭을 보는 동안에도 숨겨진 채 붙어 있어, 창으로 돌아올 때 다시 읽지 않으면 광고주의 확인·팀원의 새 버전이
  // 새로고침 전까지 안 보인다 (시안 탭과 같은 방식). 단 폼이 열려 있으면(고치는 중, 또는 첫 브리프를 쓰는 중) 건너뛴다:
  // 그 사이 다른 사람이 저장한 브리프가 오면 첫 브리프 폼이 보기 화면으로 바뀌어 쓰던 글이 사라지기 때문이다.
  // 고치는 중의 충돌은 저장할 때 baseVersion(409)으로 따로 알린다
  const formOpen = editing || (brief.data === null && canEdit);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- brief는 매 렌더 새 객체라 reload 함수에만 묶는다
  useRefreshOnFocus(useCallback(() => !formOpen && brief.reload(), [formOpen, brief.reload]), { projectId: pid });

  return (
    <Loaded state={brief} rows={4}>
      {(b) =>
        editing || (!b && canEdit) ? (
          <BriefForm
            pid={pid}
            start={b}
            onCancel={b ? () => setEditing(false) : undefined}
            // 준비 단계에서 브리프를 쓰면 다음 할 일은 늘 '브리프 단계로 넘기기'다. 저장 단추 옆에 같이 두어 위로 올라가 다시 누르지 않게 한다
            advance={
              canEdit && ctx.project.status === 'DRAFT' && ctx.project.nextStatuses?.includes('BRIEFING')
                ? async () => {
                    await api.post(`/projects/${pid}/status`, { status: 'BRIEFING' });
                    listsChanged();
                  }
                : undefined
            }
            onSaved={() => {
              setEditing(false);
              brief.reload();
              ctx.reload();
            }}
          />
        ) : !b ? (
          <Empty title="아직 브리프가 없어요" line="제작팀이 무엇을 찍을지 적으면 여기에 보여요." />
        ) : (
          <div className="split">
            <BriefView b={b} />
            <aside className="stack-lg">
              {b.confirmed ? (
                <p className="sealed">
                  <Icon d={I.check} /> {b.confirmedBy?.name}님이 확인했어요
                </p>
              ) : ctx.isClient ? (
                <ConfirmBrief pid={pid} version={b.version} onDone={brief.reload} />
              ) : (
                // 버전 번호를 붙인다: 확인받은 브리프를 고쳐 저장하면 확인이 풀리는데, 번호가 없으면 예전 확인이 사라진 것인지 알 수 없다
                <p className="muted">{b.version}번째 브리프를 광고주가 아직 확인하지 않았어요.</p>
              )}
              {canEdit && (
                <button type="button" className="btn btn--quiet" onClick={() => setEditing(true)}>
                  <Icon d={I.edit} />
                  브리프 고치기
                </button>
              )}
              <Versions pid={pid} current={b.version} canRestore={canEdit} onRestored={brief.reload} />
              <ProjectSide pid={pid} wid={ctx.project.workspace?.id} canEdit={canEdit} canAssign={ctx.canManage && ctx.canWrite} onProject={ctx.reload} />
            </aside>
          </div>
        )
      }
    </Loaded>
  );
}

/**
 * 브리프 옆: 함께하는 사람 (최근 기록은 날개에 있다). canEdit: 비었을 때 사람 탭으로 보내는 단추를 보일지.
 * onProject: 담당을 바꾼 뒤 프로젝트(담당자·내 수정 권한 canEdit)도 다시 읽는다. 사람 탭의 changed와 같다: 나를 담당에서 빼면 수정 단추가 남으면 안 된다
 */
function ProjectSide({ pid, wid, canEdit, canAssign, onProject }: { pid: string; wid?: string; canEdit: boolean; canAssign: boolean; onProject: () => void }) {
  const people = useLoad(
    () => api.get<{ userId: string; name: string; displayName: string; avatar: string | null; role: 'ASSIGNEE' | 'CLIENT'; teamRoles: TeamRoleBadge[] }[]>(`/projects/${pid}/members`),
    [pid],
  );
  // 팀원 = 담당 맡기기, 광고주 = 광고주 초대. 사람 탭으로 옮기지 않고 떠 있는 창에서 (작업실 홈의 '초대하기'와 같은 모양)
  const [dialog, setDialog] = useState<'assign' | 'client' | null>(null);
  return (
    <>
      {canEdit && (
        <section className="wing__box stack-sm" aria-labelledby="project-invite-title">
          <h3 id="project-invite-title" className="wing__title">
            초대하기
          </h3>
          <div className="home-invite">
            {canAssign && (
              <button type="button" className="btn btn--quiet btn--small" onClick={() => setDialog('assign')}>
                <Icon d={I.userPlus} />
                팀원
              </button>
            )}
            <button type="button" className="btn btn--quiet btn--small" onClick={() => setDialog('client')}>
              <Icon d={I.mail} />
              광고주
            </button>
          </div>
        </section>
      )}
      {dialog && <PeopleDialog pid={pid} wid={wid} mode={dialog} onClose={() => setDialog(null)} onDone={() => { people.reload(); onProject(); }} />}
      <section className="stack-sm side-block" aria-label="함께하는 사람">
        <h3>함께하는 사람</h3>
        <Loaded state={people} rows={2}>
          {(ps) =>
            ps.length ? (
              <ul className="plain mini-people">
                {ps.map((p) => (
                  <li key={p.userId}>
                    <Avatar name={p.displayName} src={p.avatar} size={32} person={p.userId} />
                    {/* 사람 탭과 같은 '별명 (이름)' + 팀 역할 칩: 화면마다 이름이 다르거나 같은 이름을 가를 수 없으면 헷갈린다.
                        실명 칸은 .muted를 쓰지 않는다: .mini-people .muted는 역할 글자를 오른쪽 끝으로 미는 규칙이라 */}
                    <span className="brief-person">
                      <span>
                        {p.displayName}
                        {p.displayName !== p.name && <span className="brief-person__real"> ({p.name})</span>}
                      </span>
                      {p.teamRoles.length > 0 && (
                        <span className="tags">
                          {p.teamRoles.map((r) => (
                            <TeamChip key={r.id} role={r} />
                          ))}
                        </span>
                      )}
                    </span>
                    <span className="muted">{p.role === 'CLIENT' ? '광고주' : '담당자'}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="stack-sm">
                <p className="muted">아직 담당자와 광고주가 없어요.</p>
                {/* 글자로만 '사람 칸에서'라고 하면 막다른 길이라, 누르면 사람 탭으로 가게 한다.
                    다만 쓸 권한이 없는 사람(읽기 전용 팀원·광고주·보관된 프로젝트)은 사람 탭에서도 누구도 정할 수 없어
                    오히려 막다른 길로 보내는 셈이니, 정할 수 있는 사람(canEdit)에게만 단추를 보인다 */}
                {canEdit && (
                  <button type="button" className="text-btn" onClick={() => setQueries({ tab: 'settings', section: 'people' })}>
                    사람 탭에서 정하기
                  </button>
                )}
              </div>
            )
          }
        </Loaded>
      </section>
    </>
  );
}

/**
 * 화면에 꽉 차게: 상자 위쪽부터 창 바닥까지의 높이를 재서 --fit-h로 건다 (브리프 쓰기·보기, app.css가 최소 높이로 쓴다).
 * 실제로 스크롤되는 상자는 본문 칸(.main)이라 그 아래 여백만큼 넘칠 수 있다: 넘친 만큼 다시 뺀다 (scrollHeight는 배율 전 px).
 * 창 크기가 바뀌면 다시 잰다. 내용이 더 길면 최소 높이라 그대로 늘어난다
 */
function useFitHeight<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      const z = uiZoom();
      const top = el.getBoundingClientRect().top + scrollY * z;
      let h = Math.max(0, (innerHeight - top) / z - 24);
      el.style.setProperty('--fit-h', `${h}px`);
      const box = el.closest('.main');
      const over = box ? box.scrollHeight - box.clientHeight : 0;
      if (over > 0) {
        h = Math.max(0, h - over);
        el.style.setProperty('--fit-h', `${h}px`);
      }
    };
    fit();
    addEventListener('resize', fit);
    return () => removeEventListener('resize', fit);
  }, []);
  return ref;
}

function BriefView({ b }: { b: Brief }) {
  // 쓰기 화면과 같은 틀(왼쪽 무엇·어디에, 오른쪽 느낌 2×2 + 메모)로 보여 준다: 한 줄 목록이면 값이 짧아 오른쪽이 텅 비었다.
  // 비어 있는 칸도 자리를 지켜 어디가 비었는지 보이게 한다
  const ref = useFitHeight<HTMLElement>();
  const text = (v: string | null | undefined) => (v?.trim() ? <p className="brief-box__text">{v}</p> : <p className="brief-box__none">적지 않았어요</p>);
  return (
    <article ref={ref} className="paper brief-view">
      <header className="brief-view__head">
        <h2>{b.productName}</h2>
        <p className="muted">
          {b.version}번째 브리프 · <PersonName person={b.createdBy} /> · {dayTime(b.createdAt)}
        </p>
      </header>
      <div className="brief-view__grid">
        <div className="brief-view__col">
          <p className="brief-col">
            <Icon d={I.camera} />
            무엇을 · 어디에
          </p>
          <section className="brief-box brief-box--grow">
            <h3>제품 특징</h3>
            {text(b.productFeatures)}
          </section>
          <section className="brief-box brief-box--grow">
            <h3>어디에 쓰나요</h3>
            {text(b.purpose)}
          </section>
          {b.deliverables.length > 0 && (
            <section className="brief-box">
              <h3>받을 결과물</h3>
              <ul className="plain">
                {b.deliverables.map((d, i) => (
                  <li key={i}>{deliverableText(d)}</li>
                ))}
              </ul>
            </section>
          )}
        </div>
        <div className="brief-view__col">
          <p className="brief-col">
            <Icon d={I.sparkles} />
            어떤 느낌으로
          </p>
          <div className="brief-kws">
            {KEYWORDS.map((k) => (
              <section key={k.key} className="brief-box brief-kw" data-kind={k.key}>
                <h3 className="field__label">{k.label}</h3>
                {b[k.key].length ? (
                  <span className="tags">
                    {b[k.key].map((t) => (
                      <span key={t} className="tag">
                        {t}
                      </span>
                    ))}
                  </span>
                ) : (
                  <p className="brief-box__none">없음</p>
                )}
              </section>
            ))}
          </div>
          <section className="brief-box brief-box--grow">
            <h3>메모</h3>
            {text(b.memo)}
          </section>
        </div>
      </div>
    </article>
  );
}

function Fact({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="facts__row">
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** 바뀐 칸만 한 줄씩: 글자는 "전 → 후", 목록은 더한 것·뺀 것 */
function Changes({ changes }: { changes: Change[] }) {
  if (!changes.length) return <p className="muted">달라진 곳이 없어요.</p>;
  const item = (x: unknown) => (typeof x === 'string' ? x : deliverableText(x as Deliverable));
  const describe = (c: Change) => {
    if (!Array.isArray(c.after)) return `${(c.before as string | null) || '(없음)'} → ${(c.after as string | null) || '(없음)'}`;
    const parts: string[] = [];
    if (c.added?.length) parts.push(`더함: ${c.added.map(item).join(', ')}`);
    if (c.removed?.length) parts.push(`뺌: ${c.removed.map(item).join(', ')}`);
    return parts.join(' / ') || '순서만 바뀌었어요'; // 순서만 바뀐 배열은 added·removed가 비어서 온다
  };
  return (
    <dl className="facts">
      {changes.map((c) => (
        <Fact key={c.field} name={FIELD[c.field]}>
          {describe(c)}
        </Fact>
      ))}
    </dl>
  );
}

function ConfirmBrief({ pid, version, onDone }: { pid: string; version: number; onDone: () => void }) {
  const act = useAction();
  // 그 사이 새 브리프가 저장됐으면 확인할 수 없다(409) → 오류 문장은 남기고 최신 브리프를 다시 불러와 그걸 읽고 누르게 한다
  const confirm = () =>
    api.post(`/projects/${pid}/brief/versions/${version}/confirm`).catch((e) => {
      if (isStale(e)) onDone();
      throw e;
    });
  return (
    <div className="stack-sm">
      <p>내용을 검토한 뒤 확인해 주세요. 제작팀은 이 브리프를 기준으로 촬영해요.</p>
      <button
        type="button"
        className="btn"
        disabled={act.busy}
        onClick={() => act.run(confirm).then((ok) => ok && onDone())}
      >
        <Icon d={I.approve} />
        이 브리프가 맞아요
      </button>
      {act.error && <ErrorLine text={act.error} />}
    </div>
  );
}

function Versions({ pid, current, canRestore, onRestored }: { pid: string; current: number; canRestore: boolean; onRestored: () => void }) {
  const list = useLoad(() => api.get<Version[]>(`/projects/${pid}/brief/versions`), [pid, current]);
  const [peek, setPeek] = useState<number | null>(null);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  return (
    <details className="disclosure">
      <summary>지난 브리프 보기</summary>
      <Loaded state={list} rows={2}>
        {(vs) => (
          // 고칠 때마다 한 줄씩 늘어 옆 칸이 끝없이 길어지지 않게 높이를 묶는다 (brief-versions)
          <ul className="plain stack-sm brief-versions">
            {vs.map((v) => (
              <li key={v.version} className="version-row" aria-current={v.version === current ? 'true' : undefined}>
                <span>
                  {v.version}번째, <PersonName person={v.createdBy} />, {dayTime(v.createdAt)}
                  {v.confirmed ? ', 광고주 확인' : ''}
                  {v.version === current && <span className="chip chip--small brief-now">지금</span>}
                </span>
                {v.version !== current && (
                  <IconButton icon={I.eye} label={`${v.version}번째 보기`} onClick={() => setPeek(v.version)} />
                )}
                {/* ConfirmButton에 icon을 주면 늘 빨간(지우기) 단추가 된다. 되돌리기는 지금 내용도 기록에 남아 잃는 것이 없으므로
                    목록의 단추는 보통 아이콘 단추로 그려 줄마다 빨간 단추가 늘어서지 않게 한다.
                    확인 창은 공용 ConfirmDialog를 쓰므로 마지막 '되돌리기' 단추만은 빨갛다: 공용 조각이 확인 단추를 늘 빨갛게 그리고,
                    되돌리기도 최신 브리프를 바꾸는(광고주 확인이 풀리는) 일이라 한 번 멈춰 보게 하는 정도로는 맞다 */}
                {canRestore && v.version !== current && (
                  <IconButton
                    icon={I.undo}
                    label={`${v.version}번째로 되돌리기`}
                    onClick={() =>
                      setAsk({
                        title: `${v.version}번째로 되돌리기`,
                        question: `${v.version}번째 내용을 새 브리프로 다시 저장해요. 지금 내용도 기록에 남아요.`,
                        confirmLabel: '되돌리기',
                        // baseVersion: 오래 열어 둔 화면에서 되돌려 그 사이 다른 사람이 저장한 최신본을 모르고 덮지 않게.
                        // 최신이 아니면(409) 오류 문장을 남기고 브리프를 다시 불러와 지금 무엇이 최신인지 보이게 한다
                        onConfirm: () =>
                          api
                            .post(`/projects/${pid}/brief/versions/${v.version}/restore`, { baseVersion: current })
                            .then(onRestored)
                            .catch((e) => {
                              if (isStale(e)) onRestored();
                              throw e;
                            }),
                      })
                    }
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </Loaded>
      {peek !== null && <VersionPeek pid={pid} version={peek} current={current} onClose={() => setPeek(null)} />}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </details>
  );
}

/** 지난 브리프를 되돌리기 전에 열어 본다: 지금 브리프와 다른 점 + 그때 내용 전체 */
function VersionPeek({ pid, version, current, onClose }: { pid: string; version: number; current: number; onClose: () => void }) {
  const data = useLoad(
    () =>
      Promise.all([
        api.get<Brief>(`/projects/${pid}/brief/versions/${version}`),
        api.get<{ changes: Change[] }>(`/projects/${pid}/brief/diff?from=${version}&to=${current}`),
      ]),
    [pid, version, current],
  );
  return (
    <Dialog open title={`${version}번째 브리프`} onClose={onClose}>
      <Loaded state={data} rows={4}>
        {([b, diff]) => (
          <div className="stack-lg">
            <section className="stack-sm">
              <h3>
                {version}번째에서 지금({current}번째)까지 바뀐 점
              </h3>
              <Changes changes={diff.changes} />
            </section>
            <BriefView b={b} />
          </div>
        )}
      </Loaded>
    </Dialog>
  );
}

function BriefForm({ pid, start, onCancel, onSaved, advance }: { pid: string; start: Brief | null; onCancel?: () => void; onSaved: () => void; advance?: () => Promise<void> }) {
  // first = 이 폼이 기준으로 삼은 내용. 저장 안 한 변경(dirty)을 알아내는 데 쓴다
  const [first, setFirst] = useState<BriefBody>(() => (start ? { ...empty, ...start } : empty));
  const [b, setB] = useState<BriefBody>(first);
  // base = 이 내용이 어느 버전을 고친 것인지 (동시 편집 확인 baseVersion). 충돌 뒤 사용자가 고르면 최신 버전으로 바뀐다
  const [base, setBase] = useState<number | null>(start?.version ?? null);
  const [conflict, setConflict] = useState<{ latest: Brief; changes: Change[] } | null>(null);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const act = useAction();
  const set = <K extends keyof BriefBody>(k: K, v: BriefBody[K]) => setB({ ...b, [k]: v });
  const dirty = JSON.stringify(b) !== JSON.stringify(first);
  useNavigationGuard(dirty || act.busy, to => leavesProject(to, pid));

  // 긴 브리프를 쓰다 창·탭을 닫거나 새로고침하면 브라우저가 묻는다 (SettingsPanel과 같은 방식)
  useEffect(() => {
    if (!dirty) return;
    return warnBeforeLeave(); // core/platform.ts (데스크톱 앱에서는 걸지 않는다: 창 닫기가 막힌다)
  }, [dirty]);

  const send = (baseVersion: number | null, then?: () => Promise<void>) => {
    const body = {
      productName: b.productName,
      productFeatures: b.productFeatures,
      purpose: b.purpose,
      mood: b.mood,
      color: b.color,
      lighting: b.lighting,
      composition: b.composition,
      deliverables: b.deliverables.map((d) => ({ ...d, seconds: d.type === 'VIDEO' ? d.seconds : undefined, note: d.note || undefined })),
      memo: b.memo || null,
      baseVersion,
    };
    act.run(async () => {
      try {
        await api.put(`/projects/${pid}/brief`, body);
      } catch (e) {
        if (!isStale(e)) throw e;
        // 그 사이 다른 사람이 저장했다: 쓴 내용은 그대로 두고, 누가 무엇을 바꿨는지 보여 준 뒤 사용자가 고르게 한다
        const latest = (await api.get<Brief | null>(`/projects/${pid}/brief`))!;
        const changes = baseVersion === null ? [] : (await api.get<{ changes: Change[] }>(`/projects/${pid}/brief/diff?from=${baseVersion}&to=${latest.version}`)).changes;
        setConflict({ latest, changes });
        return;
      }
      setConflict(null);
      // 저장은 끝났으니 단계 이동이 실패해도 저장한 내용은 남는다. 오류는 이 폼 아래 ErrorLine에 나온다
      if (then) await then();
      onSaved();
    });
  };
  const formRef = useFitHeight<HTMLFormElement>();
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    send(base);
  };

  return (
    // 제품명·숫자 칸 Enter가 새 브리프 버전을 만들고 광고주 확인을 초기화하던 것을 막는다: 저장은 단추로만 (#11-3)
    <form ref={formRef} className="paper stack-lg brief-form" onSubmit={save} onKeyDown={blockEnterSubmit}>
      {/* 제목·설명 줄은 두지 않는다: 위 탭이 이미 '브리프'이고, 한 화면에 스크롤 없이 담기 위해서다.
          '저장할 때마다 새 브리프로 남는다'는 안내는 아래 저장 줄의 문구가 맡는다.
          확인받은 브리프를 고치면 새 버전은 미확인이 된다: 저장 전에 알려 다시 확인받아야 한다는 다음 일을 보이게 */}
      {start?.confirmed && <p className="notice">저장하면 새 브리프가 되어 광고주가 다시 확인해야 해요.</p>}
      {/* 옆으로 길게 늘이지 않고 반씩: 왼쪽은 무엇·특징·어디에, 오른쪽은 분위기·색감·빛·구도 낱말 (좁으면 위아래로) */}
      <div className="brief-top">
        <div className="stack">
          {/* 두 칸에 머리글: 왼쪽은 찍을 것, 오른쪽은 느낌. 칸 성격이 한눈에 갈리게 */}
          <p className="brief-col">
            <Icon d={I.camera} />
            무엇을 · 어디에
          </p>
      {/* 칸 아래 도움말 대신 칸 안 예시 글: 도움말 줄이 칸마다 높이를 더해 화면 아래가 잘렸다 */}
      <Field label="무엇을 찍나요">
        <input className="input" placeholder="제품 이름 (예: 핸드메이드 캔들)" value={b.productName} onChange={(e) => set('productName', e.target.value)} maxLength={200} required />
      </Field>
      <Field label="제품 특징">
        <textarea className="input" placeholder="강조하고 싶은 특징" value={b.productFeatures} onChange={(e) => set('productFeatures', e.target.value)} />
      </Field>
      <Field label="어디에 쓰나요">
        <textarea className="input" placeholder="예: 스마트스토어 상세페이지, 인스타 릴스" value={b.purpose} onChange={(e) => set('purpose', e.target.value)} />
      </Field>
        </div>
        <div className="stack">
          <p className="brief-col">
            <Icon d={I.sparkles} />
            어떤 느낌으로
            {/* 키워드 칸 넷에 같은 안내를 칸마다 넣으면 잘려서, 머리글에 한 번만 */}
            <span className="brief-col__hint">Enter로 추가 · 누르면 빼기</span>
          </p>
      <div className="brief-kws">
        {KEYWORDS.map((k) => (
          <Keywords key={k.key} kind={k.key} label={k.label} example={k.example} value={b[k.key]} onChange={(v) => set(k.key, v)} />
        ))}
        </div>
        {/* 메모도 오른쪽 칸 아래로: 키워드 아래 빈자리를 채워 폼 전체 높이를 줄인다 */}
        <Field label="메모">
          <textarea className="input" value={b.memo ?? ''} onChange={(e) => set('memo', e.target.value)} />
        </Field>
        </div>
      </div>
      {/* 받을 결과물 입력은 뺐다 (쓰지 않는 칸). 예전에 적은 값은 그대로 저장돼 아래 보기에서만 보인다 */}
      {conflict && (
        <div className="notice" role="alert">
          <p>
            그 사이 {conflict.latest.createdBy.name}님이 {conflict.latest.version}번째 브리프를 저장했어요. 쓰신 내용은 아직 그대로 있어요.
          </p>
          {base !== null && <Changes changes={conflict.changes} />}
          <div className="actions actions--start">
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => {
                const latest = { ...empty, ...conflict.latest };
                setFirst(latest);
                setB(latest);
                setBase(conflict.latest.version);
                setConflict(null);
              }}
            >
              <Icon d={I.refresh} />
              최신 내용 불러오기 (쓴 내용은 지워져요)
            </button>
            <button
              type="button"
              className="btn"
              disabled={act.busy || !b.productName.trim()}
              onClick={() => {
                // 최신본을 보고도 내 내용으로 저장하기로 했으니 기준을 최신 버전으로 옮긴다
                setBase(conflict.latest.version);
                send(conflict.latest.version);
              }}
            >
              <Icon d={I.save} />
              내 내용으로 저장하기
            </button>
          </div>
        </div>
      )}
      {act.error && <ErrorLine text={act.error} />}
      <div className="actions brief-save">
        <p className="muted brief-save__note">
          <Icon d={I.info} />
          저장할 때마다 새 브리프로 남고, 광고주가 확인하기 전까지 언제든 고칠 수 있어요.
        </p>
        {onCancel && (
          <button
            type="button"
            className="btn btn--quiet"
            onClick={() =>
              dirty
                ? setAsk({ title: '수정 취소', question: '저장하지 않은 내용은 사라져요.', confirmLabel: '취소', onConfirm: async () => onCancel() })
                : onCancel()
            }
          >
            취소
          </button>
        )}
        <button type="submit" className={advance ? 'btn btn--quiet' : 'btn'} disabled={act.busy || !b.productName.trim()} aria-busy={act.busy}>
          <Icon d={I.save} />
          브리프 저장하기
        </button>
        {advance && (
          <button type="button" className="btn" data-advance disabled={act.busy || !b.productName.trim()} aria-busy={act.busy} onClick={() => send(base, advance)}>
            저장하고 브리프 단계로
            <Icon d={I.chevronRight} />
          </button>
        )}
      </div>
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </form>
  );
}

/** 낱말 칸: 적고 Enter(또는 쉼표)를 누르면 낱말 하나가 붙는다 */
function Keywords({ kind, label, example, value, onChange }: { kind: string; label: string; example: string; value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState('');
  const add = () => {
    const words = text.split(',').map((w) => w.trim()).filter((w) => w && !value.includes(w));
    if (words.length) onChange([...value, ...words].slice(0, 20));
    setText('');
  };
  return (
    <div className="field brief-kw" data-kind={kind}>
      <span className="field__label">{label}</span>
      {/* 칩과 입력을 한 칸 안에: 칩 줄이 따로 생겨 칸이 키워드마다 높아지지 않게 (넘치면 칸 안에서 줄바꿈) */}
      <div className="input brief-kw__box">
        {value.map((t) => (
          <button key={t} type="button" className="tag tag--remove" onClick={() => onChange(value.filter((x) => x !== t))} aria-label={`${t} 빼기`}>
            {t}
            {/* × 표시: 누르면 빠진다는 것을 도움말 없이도 보이게 */}
            <Icon d={I.close} />
          </button>
        ))}
      <input
        value={text}
        maxLength={30}
        placeholder={value.length ? '' : example}
        aria-label={`${label} 키워드 추가`}
        onChange={(e) => setText(e.target.value)}
        onBlur={add}
        onKeyDown={(e) => {
          // 한글 조합 중의 Enter는 글자를 확정하는 키다: 여기서 붙이면 확정된 마지막 글자가 빈 칸에 다시 남는다 (시안 의견 칸과 같은 규칙)
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            add();
          }
        }}
      />
      </div>
    </div>
  );
}
