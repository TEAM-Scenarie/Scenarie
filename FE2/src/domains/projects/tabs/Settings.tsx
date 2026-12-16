import { DateSelect } from '../../../core/DateSelect';
import { useNavigationGuard } from '../../../core/useNavigationGuard';
import { warnBeforeLeave } from '../../../core/platform';
import { stepOf } from '../../../core/labels';
import { leavesProject } from '../../../core/navigation';
// 프로젝트 '설정' 탭 (디스코드 채널 설정처럼): 왼쪽 목록 + 오른쪽 내용. 주소 ?tab=settings&section=<칸>.
// 칸: 기록 · 견적서 · 사람 · 프로젝트 정보 · 알림 · 공유 링크 · 위험 구역 (누구에게 무엇이 보이는지는 settingsNav.ts settingsKeys)
// [왜] 위 탭 줄에 기록·견적서·사람까지 있으면 노트북 폭에서 넘치고, 매일 하는 일과 가끔 보는 것이 섞였다.
//   보관·삭제·나가기도 머리글 ⋯ 메뉴에 숨어 있어 찾기 어려웠다 → 한 곳(위험 구역)에 모으고 머리글 메뉴는 없앴다.
// [좁은 화면] 목록 → 칸을 고르면 내용만 (← 설정으로 돌아가기). 넓은 화면은 둘을 나란히 두고, 칸을 안 골랐으면 첫 칸을 연다
// [빨간 표시] 사이드바와 같은 규칙(core/notifyTabs.ts): 안 읽은 알림이 있는 칸을 칠한다. 칸을 열면 사이드바가 그 칸 알림만 읽음으로 바꾼다
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../../../core/api';
import { groupUnreadByTab, type UnreadNote } from '../../../core/notifyTabs';
import { goAfterCommit, Link, setQuery, useLocation } from '../../../core/router';
import { ConfirmDialog, ErrorLine, I, Icon, Loaded, useAction, useLoad, type ConfirmAsk } from '../../../core/ui';
import { deleteAsk } from '../deleteAsk';
import { leaveAsk } from '../leaveAsk';
import type { Ctx } from '../Project';
import { settingsLabel } from '../projectTabs';
import { pickSection, settingsKeys, type SettingsSection } from '../settingsNav';
import Activity from './Activity';
import { TrashSection } from './Files';
import { ShareLinks } from './Deliveries';
import People from './People';
import Quote from './Quote';

const WIDE = '(min-width: 721px)'; // app.css .psettings 나란히/한 칸씩 경계와 같다

export default function SettingsTab({ ctx }: { ctx: Ctx }) {
  const { query } = useLocation();
  const pid = ctx.project.id;
  // 광고주는 보낸 견적서가 있을 때만 견적서 칸 (없으면 빈 칸이라). 팀은 늘 있다
  const quote = useLoad(() => (ctx.isClient ? api.get<unknown | null>(`/projects/${pid}/quote`).catch(() => null) : Promise.resolve(null)), [pid, ctx.isClient]);
  const keys = settingsKeys({ isClient: ctx.isClient, canManage: ctx.canManage, canWrite: ctx.canWrite, quoteSent: !!quote.data });
  const asked = query.get('section');
  const section = pickSection(asked, keys);
  // 넓은 화면에서 칸 없이 열렸으면 첫 칸을 주소에 적는다: 사이드바가 '연 칸'의 알림을 읽음 처리할 수 있게 (주소만 바꾼다, 뒤로 가기에 안 쌓인다)
  useEffect(() => {
    if (!quote.loading && section && asked !== section && matchMedia(WIDE).matches) setQuery('section', section);
  }, [asked, section, quote.loading]);
  // 안 읽은 알림이 있는 칸 (사이드바와 같은 묶기). 칸을 옮길 때마다 다시 읽어 읽은 칸의 빨간 표시를 지운다
  const unread = useLoad(() => api.list<UnreadNote>('/me/notifications?unread=true&size=100').then((r) => r.data), [asked]);
  const marked = useMemo(() => groupUnreadByTab(unread.data ?? []).get(pid), [unread.data, pid]);

  return (
    <div className="psettings" data-picked={asked ? '' : undefined}>
      <nav className="psettings__nav" aria-label="프로젝트 설정">
        <ul className="plain">
          {keys.map((k) => {
            const { label, icon } = settingsLabel(k, ctx.isClient);
            const on = k === section;
            return (
              <li key={k}>
                <Link
                  to={`/projects/${pid}?tab=settings&section=${k}`}
                  className={`psettings__item${k === 'danger' ? ' is-danger' : ''}${marked?.has(`settings/${k}`) && !on ? ' side__proj--urgent' : ''}`}
                  aria-current={on ? 'page' : undefined}
                >
                  <Icon d={icon} />
                  <span>{label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      {section && (
        <section className="psettings__body" aria-labelledby="psettings-title">
          <button type="button" className="btn btn--quiet btn--small psettings__back" onClick={() => setQuery('section', null)}>
            <Icon d={I.chevronLeft} /> 설정
          </button>
          <h2 id="psettings-title" className="psettings__title">
            {settingsLabel(section, ctx.isClient).label}
          </h2>
          <Body section={section} ctx={ctx} />
        </section>
      )}
    </div>
  );
}

function Body({ section, ctx }: { section: SettingsSection; ctx: Ctx }) {
  switch (section) {
    case 'activity':
      return <Activity ctx={ctx} />;
    case 'trash':
      return <TrashSection ctx={ctx} />;
    case 'quote':
      return <Quote ctx={ctx} />;
    case 'people':
      return <People ctx={ctx} />;
    case 'info':
      return <Info ctx={ctx} />;
    case 'notify':
      return <Notify ctx={ctx} />;
    case 'links':
      return <ShareLinks pid={ctx.project.id} inline createFrom={
        stepOf(ctx.project.status) >= stepOf('PRODUCTION') ? { to: `/projects/${ctx.project.id}?tab=deliveries`, label: '납품 회차에서 공유하기' }
        : stepOf(ctx.project.status) >= stepOf('DRAFTING') ? { to: `/projects/${ctx.project.id}?tab=drafts`, label: '시안에서 공유하기' }
        : { to: `/projects/${ctx.project.id}`, label: '브리프부터 준비하기' }
      } />;
    case 'danger':
      return <Danger ctx={ctx} />;
  }
}

/** 프로젝트 정보: 제목·광고주명·희망 납기. 고칠 수 있는 사람(BE: 관리자·담당자)만 입력 칸, 나머지는 읽기만 */
function Info({ ctx }: { ctx: Ctx }) {
  const p = ctx.project;
  const editable = ctx.canWrite && !ctx.isClient;
  const [title, setTitle] = useState(p.title);
  const [clientName, setClientName] = useState(p.clientName);
  const [due, setDue] = useState(p.dueDate?.slice(0, 10) ?? '');
  const act = useAction();
  const [saved, setSaved] = useState(false);
  const changed = title.trim() !== p.title || clientName.trim() !== p.clientName || due !== (p.dueDate?.slice(0, 10) ?? '');
  useNavigationGuard(editable && (changed || act.busy), to => leavesProject(to, p.id, 'info'));
  useEffect(() => editable && changed ? warnBeforeLeave() : undefined, [editable, changed]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act.run(async () => {
      await api.patch(`/projects/${p.id}`, { title: title.trim(), clientName: clientName.trim(), dueDate: due || null });
      setSaved(true);
      ctx.reload();
    });
  };
  if (!editable)
    return (
      <dl className="psettings__card psettings__dl">
        <dt>제목</dt>
        <dd>{p.title}</dd>
        <dt>광고주</dt>
        <dd>{p.clientName}</dd>
        <dt>희망 납기</dt>
        <dd>{p.dueDate?.slice(0, 10) ?? '정하지 않음'}</dd>
      </dl>
    );
  return (
    <form className="psettings__card stack-sm" onSubmit={submit}>
      <label className="field">
        <span>제목</span>
        <input className="input" required maxLength={100} value={title} onChange={(e) => (setTitle(e.target.value), setSaved(false))} />
      </label>
      <label className="field">
        <span>광고주</span>
        <input className="input" required maxLength={100} value={clientName} onChange={(e) => (setClientName(e.target.value), setSaved(false))} />
      </label>
      <DateSelect label="희망 납기" value={due} onChange={(v) => (setDue(v), setSaved(false))} />
      <div className="actions">
        {saved && !changed && <span className="muted" role="status">저장했어요</span>}
        <button type="submit" className="btn" disabled={act.busy || !changed || !title.trim() || !clientName.trim()}>
          <Icon d={I.save} /> 저장
        </button>
      </div>
      {act.error && <ErrorLine text={act.error} />}
    </form>
  );
}

/** 이 프로젝트 벨 알림 끄기·켜기 (BE PUT /me/project-mutes/:pid, 계정에 저장돼 모든 기기에 같다) */
function Notify({ ctx }: { ctx: Ctx }) {
  const pid = ctx.project.id;
  const prefs = useLoad(() => api.get<{ mutedProjects: string[] }>('/me/preferences'), []);
  const [muted, setMuted] = useState<boolean | null>(null);
  const act = useAction();
  const on = muted ?? !!prefs.data?.mutedProjects.includes(pid);
  return (
    <div className="psettings__card stack-sm">
      <Loaded state={prefs} rows={1}>
      {() => <label className="switch">
        <input
          type="checkbox"
          checked={!on}
          disabled={act.busy || prefs.loading}
          onChange={(e) =>
            void act.run(async () => {
              const next = !e.target.checked;
              await api.put(`/me/project-mutes/${pid}`, { muted: next });
              setMuted(next);
            })
          }
        />
        <span className="switch__track" aria-hidden="true" />
        <span>
          <b>이 프로젝트 알림 받기</b>
          <span className="muted psettings__sub">
            끄면 이 프로젝트 소식이 벨에 오지 않아요. 납품 도착처럼 꼭 받아야 하는 메일은 그대로 와요.
          </span>
        </span>
      </label>}
      </Loaded>
      {on && (
        <p className="muted">
          <Icon d={I.bellOff} /> 지금 이 프로젝트 알림을 꺼 두었어요.
        </p>
      )}
      {act.error && <ErrorLine text={act.error} />}
    </div>
  );
}

/** 위험 구역: 팀(대표·관리자)은 보관·보관 풀기·삭제, 광고주는 프로젝트 나가기 */
function Danger({ ctx }: { ctx: Ctx }) {
  const p = ctx.project;
  const act = useAction();
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  if (ctx.isClient)
    return (
      <div className="psettings__card psettings__danger">
        <div>
          <b>프로젝트 나가기</b>
          <p className="muted">나가면 이 프로젝트를 더 볼 수 없어요. 다시 들어오려면 제작팀이 다시 초대해야 해요.</p>
        </div>
        <button type="button" className="btn btn--danger" onClick={() => setAsk(leaveAsk(p, () => goAfterCommit('/')))}>
          <Icon d={I.logout} /> 나가기
        </button>
        <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
      </div>
    );
  const archive = (path: 'archive' | 'unarchive') =>
    void act.run(async () => {
      await api.post(`/projects/${p.id}/${path}`);
      ctx.reload();
    });
  return (
    <div className="stack-sm">
      <div className="psettings__card psettings__danger">
        <div>
          <b>{p.archivedAt ? '보관 풀기' : '보관하기'}</b>
          <p className="muted">
            {p.archivedAt ? '다시 고치고 올릴 수 있게 돼요.' : '프로젝트를 목록에서 숨기고 읽기 전용으로 보관해요. 언제든 보관을 해제할 수 있어요.'}
          </p>
        </div>
        <button type="button" className="btn btn--quiet" disabled={act.busy} onClick={() => archive(p.archivedAt ? 'unarchive' : 'archive')}>
          <Icon d={p.archivedAt ? I.undo : I.archive} /> {p.archivedAt ? '보관 풀기' : '보관하기'}
        </button>
      </div>
      <div className="psettings__card psettings__danger">
        <div>
          <b>프로젝트 삭제</b>
          <p className="muted">시안·납품·파일·의견이 모두 사라지고 광고주도 더 볼 수 없어요. 되돌릴 수 없어요.</p>
        </div>
        <button type="button" className="btn btn--danger" onClick={() => setAsk(deleteAsk(p, () => goAfterCommit('/projects')))}>
          <Icon d={I.trash} /> 삭제
        </button>
      </div>
      {act.error && <ErrorLine text={act.error} />}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </div>
  );
}
