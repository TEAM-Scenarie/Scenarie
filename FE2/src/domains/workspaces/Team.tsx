import { PhotoCrop } from '../../core/PhotoCrop';
import { useContext, useEffect, useState } from 'react';
import { api, ApiError, type Invitation, type Me, type Member, type Role, type Ws } from '../../core/api';
import { showUid, UID_RE, waitFor, withWait, type UidPerson } from '../../core/invite';
import { ROLE, ROLE_HELP, day } from '../../core/labels';
import { goAfterCommit, setQuery, useLocation } from '../../core/router';
import { usePresence } from '../../core/presence';
import { Avatar, ConfirmButton, Dialog, ErrorLine, Field, I, Icon, IconButton, Loaded, Menu, Tabs, useAction, useLoad, WsMark, type MenuItem, ConfirmDialog, type ConfirmAsk, PageHead } from '../../core/ui';
import { useRefreshOnFocus } from '../../core/useRefreshOnFocus';
import { SavedContext, useUnsaved } from '../settings/unsaved';
import { LicenseBadge, licenseChanged } from './LicenseBadge';
import { TeamChip, TeamRoles, type TeamRole, type TeamRoleBadge } from './TeamRoles';
import { copyText, reloadNow } from '../../core/platform';
import { openDm } from '../../core/dm';
import { BanList } from './BanList';
import { InviteLinks } from './InviteLinks';
import { NotifyLevel } from './NotifyLevel';

/** 팀원 목록 한 줄. 공용 Member(core/api.ts)에는 팀 역할이 없어 이 화면에서만 넓힌다 (MemberView.teamRoles, position 순서) */
type TeamMember = Member & { teamRoles: TeamRoleBadge[] };
/**
 * 보낸 초대 한 줄. UID 초대는 초대한 쪽에 받는 사람 이메일을 숨겨 email이 null이고 invitee가 온다 (BE InvitationView).
 * 공용 Invitation(core/api.ts)은 받는 쪽 화면 기준이라 이 화면에서만 넓힌다
 */
type SentInvitation = Omit<Invitation, 'email'> & { email: string | null; invitee: UidPerson | null };

/**
 * 작업실 아이콘 (디스코드의 서버 아이콘): 왼쪽 작업실 줄·작업실 메뉴에 이름 첫 글자 대신 보인다. 대표·관리자만.
 * 그림을 고르면 프로필 사진처럼 위치를 고르는 창(PhotoCrop)에서 정사각형으로 잘라 256px로 줄여 올린다 (#7-3 — 예전엔 5MB 원본을
 * 그대로 올리고 서버가 줄였다: 느린 업로드에 서버의 그림 처리까지 들었다). BE는 여전히 128×128로 맞춘다. JPG·PNG·WebP
 */
function IconEditor({ ws, onChange }: { ws: Ws; onChange: () => Promise<void> }) {
  const act = useAction();
  const [pick, setPick] = useState<File | null>(null);
  const upload = (file: Blob) => {
    const form = new FormData();
    form.append('file', file, file.type === 'image/webp' ? 'icon.webp' : 'icon.jpg');
    void act.run(() => api.upload(`/workspaces/${ws.id}/icon`, form).then(onChange));
  };
  return (
    <div className="wing__box stack">
      <h3>아이콘</h3>
      <div className="icon-edit">
        <span className="ws-tile icon-edit__preview" aria-hidden="true">
          <WsMark ws={ws} />
        </span>
        <div className="stack-sm">
          <p className="muted">정사각형 이미지가 가장 잘 보여요. JPG·PNG·WebP, 5MB까지.</p>
          <div className="actions actions--start">
            <label className="btn btn--quiet btn--small" aria-busy={act.busy}>
              <Icon d={I.upload} />
              {ws.icon ? '그림 바꾸기' : '그림 올리기'}
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="visually-hidden"
                disabled={act.busy}
                onChange={(e) => {
                  setPick(e.target.files?.[0] ?? null);
                  e.target.value = ''; // 같은 파일을 다시 골라도 올라가게
                }}
              />
            </label>
            {ws.icon && (
              <IconButton icon={I.trash} label="아이콘 지우기" tone="danger" disabled={act.busy} onClick={() => void act.run(() => api.del(`/workspaces/${ws.id}/icon`).then(onChange))} />
            )}
          </div>
          {act.error && <ErrorLine text={act.error} />}
          <PhotoCrop file={pick} aspect={1} outWidth={256} title="아이콘 위치" onCancel={() => setPick(null)} onDone={(b) => (setPick(null), upload(b))} />
        </div>
      </div>
    </div>
  );
}

/** 설정창의 작업실 항목: workspace = 아이콘·이름·대표 넘기기·지우기(대표) 또는 나가기, members = 초대와 팀원 목록 */
export default function Team({ ws, me, part, onChange }: { ws: Ws; me: Me; part: 'workspace' | 'members'; onChange: () => Promise<void> }) {
  const isOwner = ws.role === 'OWNER';
  // 작업실 화면에서 팀원 목록은 대표 칸(대표 넘기기)만 쓴다. 관리자·팀원의 작업실 화면에서는 받지 않는다 (창으로 돌아올 때마다 다시 받지도 않게)
  const needMembers = part === 'members' || isOwner;
  const members = useLoad(() => (needMembers ? api.get<TeamMember[]>(`/workspaces/${ws.id}/members`) : Promise.resolve([])), [ws.id, needMembers]);
  // 팀원 사진의 접속 상태 점 (슬랙처럼, core/presence.ts)
  const presence = usePresence(part === 'members' ? (members.data ?? []).map((m) => m.userId) : []);
  // 팀 역할은 팀원 화면에서만 쓴다 (거르기 칩·관리 칸·역할 주기). 작업실 화면에서는 받지 않는다
  const roles = useLoad(() => (part === 'members' ? api.get<TeamRole[]>(`/workspaces/${ws.id}/team-roles`) : Promise.resolve([])), [ws.id, part]);
  // 설정창을 열어 둔 사이 초대받은 사람이 들어오거나 다른 관리자가 역할을 바꿀 수 있다. 창으로 돌아오면 다시 받아 최신으로 맞춘다
  useRefreshOnFocus(members.reload);
  useRefreshOnFocus(roles.reload);
  const [q, setQ] = useState('');
  const [roleFilter, setRoleFilter] = useState<string | null>(null);
  // 역할 이름·색·받은 사람 수가 바뀌면 팀원 줄의 칩과 관리 칸의 숫자가 같이 바뀌어야 해서 둘 다 다시 받는다
  const reloadAll = () => {
    members.reload();
    roles.reload();
  };
  const canInvite = ws.role !== 'MEMBER';
  // 초대 탭 옆 숫자(답을 기다리는 초대 수)만 따로 받는다. 초대 탭의 목록은 상태 고르기·더 보기가 있어 그 숫자로 쓸 수 없다
  const pendingCount = useLoad(
    () => (part === 'members' && canInvite ? api.list<SentInvitation>(`/workspaces/${ws.id}/invitations?status=PENDING&page=1`).then((r) => r.meta?.total ?? r.data.length) : Promise.resolve(0)),
    [ws.id, part, canInvite],
  );
  useRefreshOnFocus(pendingCount.reload);
  // ?members=invite 로 들어오면(작업실 홈의 '팀원 초대') 초대 칸부터 연다. 한 번 읽고 주소에서 지워, 다음에 팀원을 열 때는 다시 목록부터
  const wantInvite = useLocation().query.get('members') === 'invite';
  const [asked, setTab] = useState<'members' | 'invite' | 'roles'>(wantInvite ? 'invite' : 'members');
  useEffect(() => {
    if (wantInvite) setQuery('members', null);
  }, [wantInvite]);
  // 대표를 넘긴 뒤 안내: 넘기면 대표용 칸(OwnerTools)이 사라져 화면만 말없이 바뀌므로, 화면 위쪽에 남긴다 (작업실·팀원 화면 둘 다)
  const [transferNote, setTransferNote] = useState('');
  const transferLine = transferNote && (
    <p className="notice" role="status">
      {transferNote}
    </p>
  );
  const leave = () => api.post(`/workspaces/${ws.id}/leave`).then(() => goAfterCommit('/', true)).then(() => reloadNow());

  if (part === 'workspace')
    return (
      <div className="container stack-xl ws-settings">
        <PageHead title="작업실" badge={<LicenseBadge wid={ws.id} upgrade={isOwner} />} lead={isOwner ? `${ws.name}의 아이콘·이름과 대표를 정해요.` : canInvite ? `${ws.name}의 아이콘을 바꾸거나 나갈 수 있어요.` : `${ws.name}에서 나갈 수 있어요.`} />
        {transferLine}
        {canInvite && <IconEditor ws={ws} onChange={onChange} />}
        <NotifyLevel wid={ws.id} />
        {canInvite && <InviteLinks wid={ws.id} />}
        {canInvite && <BanList wid={ws.id} />}
        {isOwner ? (
          // key: 다른 작업실로 바뀌면 이름 칸·창 상태를 새로 시작한다 (이전 작업실 이름이 칸에 남지 않게)
          <OwnerTools key={ws.id} ws={ws} me={me} members={members.data ?? []} onChange={onChange} onMembers={members.reload} onTransferred={setTransferNote} />
        ) : (
          <div className="wing__box stack">
            <h3>이 작업실에서 나가기</h3>
            <p className="muted">맡은 프로젝트에서도 빠지고, 다시 들어오려면 초대를 받아야 해요.</p>
            <div>
              <ConfirmButton label="이 작업실에서 나가기" question={`${ws.name}에서 나갈까요? 다시 들어오려면 초대를 받아야 해요.`} confirmLabel="나가기" onConfirm={leave} />
            </div>
          </div>
        )}
      </div>
    );

  // 이름(작업실 별명·실명)·이메일·UID로 거른다. 대소문자는 가리지 않는다
  const needle = q.trim().toLowerCase();
  const roleList = roles.data ?? [];
  // 거르던 역할이 그 사이 지워졌으면 거르기를 푼다 (아무도 안 보이는 목록에 갇히지 않게)
  const filterRole = roleList.find((r) => r.id === roleFilter);
  const filter = filterRole?.id ?? null;
  const match = (m: TeamMember) =>
    (!needle || [m.displayName, m.name, m.email, m.uid].some((v) => v?.toLowerCase().includes(needle))) && (!filter || m.teamRoles.some((r) => r.id === filter));
  // 0명일 때 무엇 때문에 비었는지 글자·역할을 함께 말한다 (한쪽만 말하면 다른 거르기가 걸린 줄 모른다)
  const emptyWhy = [needle && `"${q.trim()}"`, filterRole?.name].filter(Boolean).join('·');

  /*
   * 팀원·초대·팀 역할은 하는 일이 달라 탭으로 나눈다 (디스코드의 멤버·초대·역할처럼). 기본은 '누가 있나'를 보는 팀원 탭.
   * 탭은 주소가 아니라 화면 상태에 둔다: 설정창을 닫거나 다른 항목으로 옮겨도 ?team=이 뒤 화면 주소에 남아
   * 다음에 팀원을 열면 엉뚱한 탭에서 시작하고, 공유 링크에도 묻어 나갔다. 설정창이 닫히면 함께 사라지는 게 맞다.
   * 팀원(MEMBER)은 초대·역할 관리를 못 하므로 탭 없이 목록만 본다
   */
  const tab = canInvite ? asked : 'members';

  const list = (
        <Loaded state={members} rows={4}>
          {(all) => {
            const ms = all.filter(match);
            return (
              <div className="stack">
                {/* 찾기 칸 + 바로 옆 정사각형 거르기 단추 (팀 역할로 거르기). 칩 줄을 늘 펼쳐 두면 역할이 많을 때 목록이 아래로 밀려서 단추 하나로 접었다 */}
                <div className="team-search">
                <input
                  className="input"
                  type="search"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  onKeyDown={(e) => {
                    // 설정창(dialog) 안이라 Esc가 창의 cancel(닫기)로 갈 수 있다. 찾는 말이 있으면 그것부터 지운다 (설정 찾기 칸과 같은 방식)
                    if (e.key === 'Escape' && q) {
                      e.preventDefault();
                      setQ('');
                    }
                  }}
                  placeholder="이름·이메일·UID로 찾기"
                  aria-label="팀원 찾기"
                />
                {roleList.length > 0 && (
                  <Menu
                    label="팀 역할로 필터링"
                    className={filter ? 'icon-btn team-filter is-on' : 'icon-btn team-filter'}
                    trigger={
                      <>
                        <Icon d={I.filter} />
                        <span className="visually-hidden">팀 역할로 필터링{filter ? ' (필터 적용됨)' : ''}</span>
                      </>
                    }
                    items={[
                      { label: '모든 팀원', icon: I.users, hint: `${members.data?.length ?? ''}명`, checked: !filter, onSelect: () => setRoleFilter(null) },
                      ...roleList.map((r) => ({ label: r.name, color: r.color, hint: `${r.memberCount}명`, checked: filter === r.id, onSelect: () => setRoleFilter(r.id) })),
                    ]}
                  />
                )}
                </div>
                {/* 거르는 중이면 그 역할 칩을 하나만 보여 준다. 누르면 풀린다 */}
                {filterRole && (
                  <div className="tags">
                    <TeamChip role={filterRole} pressed onClick={() => setRoleFilter(null)} />
                  </div>
                )}
                {ms.length === 0 ? (
                  <div className="version-row">
                    <p className="muted">{emptyWhy ? `${emptyWhy}에 맞는 팀원이 없어요.` : '팀원이 없어요.'}</p>
                    {emptyWhy && (
                      <button
                        type="button"
                        className="btn btn--quiet btn--small"
                        onClick={() => {
                          setQ('');
                          setRoleFilter(null);
                        }}
                      >
                        <Icon d={I.close} />
                        필터 초기화
                      </button>
                    )}
                  </div>
                ) : (
                  // 찾기 칸·칩 줄은 상자 밖 위에 두고 목록만 높이를 정해 안에서 스크롤한다 (사람이 많아도 거르기가 화면 밖으로 밀리지 않게)
                  <div className="timeline-box team-box team-box--tall" tabIndex={0} role="region" aria-label="팀원 목록">
                  <ul className="people" role="list">
                    {ms.map((m) => {
                      const self = m.userId === me.id;
                      const canRemove = !self && (isOwner || (ws.role === 'MANAGER' && m.role === 'MEMBER'));
                      const info = [m.email, `${day(m.joinedAt)}부터`, ...(m.contacts ?? []).map((c) => (c.label ? `${c.label} ${c.value}` : c.value)), m.bio].filter(Boolean).join(' · ');
                      return (
                        <li key={m.userId} className="person">
                          <Avatar name={shown(m)} src={m.avatar} size={44} presence={presence[m.userId]} person={m.userId} />
                          <span className="person__main">
                            {/* 직함은 이름 줄 바로 옆에: '띠용 (권현진) (나) · 개발자'처럼 누가 무슨 일을 하는지 한 줄로 읽힌다 */}
                            <span className="team-name-line">
                              {/* (나)는 맨 앞에: 목록을 훑을 때 내 줄을 이름보다 먼저 찾게 */}
                              {self && <span className="team-me">(나)</span>}
                              <b>{shown(m)}</b>
                              {m.displayName && m.displayName !== m.name && <span className="muted"> ({m.name})</span>}
                              {m.title && <span className="team-title">{m.title}</span>}
                              {/* 팀 역할 칩은 이름 바로 옆에 (줄 하나를 따로 쓰지 않게): 오른쪽의 권한(대표·관리자·팀원) 글자와 달리 색 점이 있어 둘이 섞여 보이지 않는다.
                                  보기 전용이다: 줄 안 칩을 눌러 목록이 갑자기 줄어들면 '이 사람 역할을 보려던' 사람이 길을 잃는다 */}
                              {m.teamRoles.map((r) => (
                                <TeamChip key={r.id} role={r} />
                              ))}
                            </span>
                            {/* 이메일·가입일·연락처·소개는 한 줄로 줄인다 (줄이 짧아야 한 화면에 여러 명이 보인다). 다 보려면 마우스를 올린다 */}
                            <span className="muted team-info" title={info}>
                              {info}
                            </span>
                            {m.uid && <UidCopy uid={m.uid} />}
                          </span>
                          <span className="role">{ROLE[m.role as Role]}</span>
                          {/* 쪽지: 같은 작업실 팀원에게 그 자리에서 쪽지 창을 연다 (shell/Messages.tsx) */}
                          {!self && <IconButton icon={I.message} label={`${shown(m)}님에게 쪽지 보내기`} data-tip="쪽지" onClick={() => openDm({ userId: m.userId })} />}
                          {/* 역할 주기는 관리자 이상이면 누구에게나(나·대표 포함). 팀원(MEMBER)은 메뉴 없이 보기만 */}
                          {canInvite && (
                            <MemberMenu
                              wid={ws.id}
                              m={m}
                              roles={roles.data}
                              canRole={isOwner && !self && m.role !== 'OWNER'}
                              canRemove={canRemove}
                              canTransfer={isOwner && !self}
                              transferCtx={{ ws, me, members: members.data ?? [], onMembers: members.reload, onChange, onDone: setTransferNote }}
                              // 내보내면 BE가 그 사람의 팀 역할 연결도 지운다(CASCADE). 역할 칸의 'n명'도 맞추려고 둘 다 다시 받는다
                              onDone={reloadAll}
                              onRoles={reloadAll}
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  </div>
                )}
              </div>
            );
          }}
        </Loaded>
  );

  return (
    <div className="container stack-xl">
      <PageHead title="팀원" lead={`${ws.name}에서 함께 일하는 사람들이에요.`} />
      {transferLine}
      {canInvite ? (
        <div className="stack">
          {/* idPrefix·panelId를 따로 둔다: 뒤의 프로젝트 화면 탭(기본 tab-·tab-panel)과 id가 겹치지 않게 */}
          <Tabs
            label="팀원 관리"
            idPrefix="team-tab"
            panelId="team-tab-panel"
            items={[
              { key: 'members', label: '팀원', icon: I.users, count: members.data?.length },
              { key: 'invite', label: '초대', icon: I.userPlus, count: pendingCount.data },
              { key: 'roles', label: '팀 역할', icon: I.tag, count: roles.data?.length },
            ]}
            value={tab}
            onChange={(k) => setTab(k as typeof asked)}
          />
          {/* 세 칸을 늘 그려 두고 hidden으로만 가린다: 탭을 옮길 때 지우면 초대 칸에 적던 주소·UID·역할과
              보내기 결과가 사라진다 (팀원 탭에서 누가 있나 보고 돌아오는 흐름이 흔하다) */}
          <div role="tabpanel" id="team-tab-panel" aria-labelledby={`team-tab-${tab}`}>
            <div hidden={tab !== 'members'}>{list}</div>
            <div hidden={tab !== 'invite'}>
              <Invite wid={ws.id} memberUids={(members.data ?? []).map((m) => m.uid)} onChange={pendingCount.reload} />
            </div>
            {/* Loaded로 감싸야 처음 읽기가 실패했을 때 칸이 조용히 사라지지 않고 '다시 불러오기'가 보인다 */}
            <div hidden={tab !== 'roles'}>
              <Loaded state={roles} rows={2}>
                {(rs) => <TeamRoles wid={ws.id} roles={rs} onChange={reloadAll} />}
              </Loaded>
            </div>
          </div>
        </div>
      ) : (
        list
      )}
    </div>
  );
}

/** 목록에 보이는 이름. 팀원 목록과 같은 이름(작업실 별명 → 계정 별명 → 실명)을 써야 확인 문구·메뉴에서 누군지 헷갈리지 않는다 */
const shown = (m: Member) => m.displayName ?? m.name;

/**
 * 팀원 줄의 UID: 작게 보이고 옆 단추로 복사한다. 다른 작업실·프로젝트에 이 사람을 UID로 초대할 때 옮겨 적기 쉽게.
 * 비보안 주소(http)·권한 거부에서는 clipboard가 없거나 거절된다. 번호가 화면에 보이니 단추 이름으로만 직접 복사하라고 알린다
 */
function UidCopy({ uid }: { uid: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  // 복사됨 표시는 잠깐만. 줄이 사라지면 타이머도 정리해 사라진 화면에 setState하지 않는다
  useEffect(() => {
    if (state !== 'done') return;
    const t = setTimeout(() => setState('idle'), 2000);
    return () => clearTimeout(t);
  }, [state]);
  const copy = () =>
    // clipboard가 아예 없는 환경(TypeError)도 같은 실패로 다루려고 then 안에서 부른다 (납품 링크 복사와 같은 방식)
    Promise.resolve()
      .then(() => copyText(uid))
      .then(
        () => setState('done'),
        () => setState('failed'),
      );
  const label = state === 'done' ? '복사했어요' : state === 'failed' ? '복사하지 못했어요. 번호를 직접 복사해 주세요' : 'UID 복사하기';
  return (
    <span className="team-uid">
      UID {showUid(uid)}
      <IconButton icon={state === 'done' ? I.check : I.copy} label={label} onClick={() => void copy()} />
      <span className="visually-hidden" role="status">
        {/* 단추 이름이 바뀌는 것은 화면 읽기가 읽어 주지 않는다. 실패(직접 복사하라는 안내)도 여기서 알려야 듣는다 */}
        {state === 'idle' ? '' : label}
      </span>
    </span>
  );
}

/** 팀원 줄의 ⋯ 메뉴: 팀 역할 주기·권한 바꾸기·내보내기를 한곳에 모아 줄마다 단추가 늘어서지 않게 */
function MemberMenu({
  wid,
  m,
  roles,
  canRole,
  canRemove,
  canTransfer = false,
  transferCtx,
  onDone,
  onRoles,
}: {
  wid: string;
  m: TeamMember;
  /** undefined = 팀 역할을 아직 못 받음(읽는 중·실패). 이때 역할 주기 창을 열면 '역할이 없어요'로 잘못 안내하므로 막는다 */
  roles: TeamRole[] | undefined;
  canRole: boolean;
  canRemove: boolean;
  /** 대표만, 다른 사람 줄에서: 이 사람에게 대표 넘기기 */
  canTransfer?: boolean;
  /** 대표 넘기기 창에 필요한 것 (작업실·나·팀원 목록·다시 읽기) */
  transferCtx?: { ws: Ws; me: Me; members: Member[]; onMembers: () => void; onChange: () => Promise<void>; onDone: (text: string) => void };
  onDone: () => void;
  onRoles: () => void;
}) {
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const [transferring, setTransferring] = useState(false);
  const [done, setDone] = useState(''); // 역할을 바꾼 뒤 짧은 안내. 배지만 바뀌면 눌린 건지 알기 어렵다
  const act = useAction(); // 역할 바꾸기 전용. 내보내기는 확인 창(ConfirmDialog)이 자기 오류를 따로 다룬다
  // 안내는 잠깐 보이고 사라진다 (디스코드·슬랙의 저장됨 표시처럼). 안내가 바뀔 때마다 앞 타이머를 정리해야
  // 연달아 바꿨을 때 앞서 건 타이머가 뒤 안내를 일찍 지우지 않고, 줄이 사라진 뒤 setState도 부르지 않는다
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(''), 4000);
    return () => clearTimeout(t);
  }, [done]);
  const next = m.role === 'MANAGER' ? 'MEMBER' : 'MANAGER';
  // 팀 역할은 창을 열지 않고 메뉴에서 바로 붙이고 뗀다 (디스코드의 역할 토글처럼). 색 점 + 붙은 역할에 ✓
  // PUT은 역할 전체를 갈아 끼운다. 저장 직후 다시 불러오기가 오기 전에 또 누르면 옛 props로 목록을 만들어
  // 방금 붙인 역할을 서버에서 지운다. 그래서 성공한 PUT의 목록을 잠깐 들고 있다가, 새 props가 오면 그쪽을 믿는다
  const [localRoles, setLocalRoles] = useState<string[] | null>(null);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- 서버 목록(props)이 새로 오면 잠깐 들고 있던 목록을 버린다 (위 주석)
  useEffect(() => setLocalRoles(null), [m.teamRoles]);
  const has = new Set(localRoles ?? m.teamRoles.map((r) => r.id));
  const toggleRole = (id: string) => {
    const next = has.has(id) ? [...has].filter((x) => x !== id) : [...has, id];
    setDone('');
    void act.run(() => api.put(`/workspaces/${wid}/members/${m.userId}/team-roles`, { roleIds: next })).then((ok) => {
      if (!ok) return;
      setLocalRoles(next);
      onRoles();
    });
  };
  const items: MenuItem[] = (roles ?? []).map((r) => ({ label: r.name, color: r.color, checked: has.has(r.id), multi: true, disabled: act.busy, onSelect: () => toggleRole(r.id) }));
  const roleCount = items.length; // 역할 묶음 다음 첫 항목 위에 나눔선을 긋는다 (아래 return 직전)
  if (canRole)
    items.push({
      label: next === 'MANAGER' ? '관리자로 바꾸기' : '팀원으로 바꾸기',
      icon: next === 'MANAGER' ? I.shield : I.users,
      disabled: act.busy,
      onSelect: () => {
        setDone('');
        void act.run(() => api.patch(`/workspaces/${wid}/members/${m.userId}`, { role: next })).then((ok) => {
          if (!ok) return;
          setDone(next === 'MANAGER' ? `${shown(m)}님을 관리자로 바꿨어요.` : `${shown(m)}님을 팀원으로 바꿨어요.`);
          onDone();
        });
      },
    });
  // 대표 넘기기: 작업실 화면과 같은 확인 창(넘긴 뒤 내 역할 고르기 포함)을 이 자리에서 이 사람을 고른 채 연다
  if (canTransfer && transferCtx)
    items.push({ label: '대표 넘기기', icon: I.crown, danger: true, onSelect: () => setTransferring(true) });
  if (canRemove)
    items.push({
      label: '내보내기',
      icon: I.userMinus,
      danger: true,
      onSelect: () => {
        act.setError('');
        setAsk({
          title: '내보내기',
          question: `${shown(m)}님을 팀에서 내보낼까요? 맡은 프로젝트에서도 빠져요.`,
          confirmLabel: '내보내기',
          onConfirm: () => api.del(`/workspaces/${wid}/members/${m.userId}`).then(onDone),
        });
      },
    });
  // 차단 = 내보내기 + 초대·초대 링크로 다시 못 들어오게 (디스코드의 차단). 풀기는 작업실 설정 > 차단한 사람
  if (canRemove)
    items.push({
      label: '차단하기',
      icon: I.userMinus,
      danger: true,
      onSelect: () => {
        act.setError('');
        setAsk({
          title: '차단하기',
          question: `${shown(m)}님을 내보내고 다시 들어오지 못하게 할까요? 작업실 설정에서 풀 수 있어요.`,
          confirmLabel: '차단하기',
          onConfirm: () => api.post(`/workspaces/${wid}/bans`, { userId: m.userId }).then(onDone),
        });
      },
    });
  if (roleCount > 0 && items[roleCount]) items[roleCount] = { ...items[roleCount], divider: true };
  return (
    <>
      <Menu label={`${shown(m)}님 관리`} items={items} />
      {act.error && <ErrorLine text={act.error} />}
      {done && (
        // person__note: 줄 아래 새 줄로 내려 권한·⋯ 자리가 밀리지 않게 (app.css people 블록)
        <span className="muted person__note" role="status">
          {done}
        </span>
      )}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
      {transferring && transferCtx && <TransferDialog {...transferCtx} initialTo={m.userId} onClose={() => setTransferring(false)} />}
    </>
  );
}

/** 일괄 초대의 건별 결과 (BE API.md 일괄 초대 표). EMPTY는 보내기 전에 빈 칸을 걸러 나오지 않는다 */
const BULK_RESULT: Record<string, string> = {
  INVITED: '보냈어요',
  MAIL_FAILED: '메일을 보내지 못했어요. 다시 보내 주세요',
  ALREADY_MEMBER: '이미 팀원이거나 이 작업실의 광고주예요',
  INVALID_EMAIL: '쓸 수 없는 주소예요',
  DUPLICATE: '위에 같은 주소가 있어요',
  RATE_LIMITED: '잠시 뒤에 보낼 수 있어요',
};
type BulkResult = { input: string | null; email: string | null; result: string; retryAfterSeconds?: number };
/** 다시 보내면 될 수 있는 결과. 칸에 이 주소들만 남겨 고쳐서 바로 다시 보내게 한다 */
const RETRYABLE = ['MAIL_FAILED', 'INVALID_EMAIL', 'RATE_LIMITED'];

/** 초대 목록 상태 고르기. 취소(REVOKED)는 내가 지운 것이라 빼고, 다시 초대할지 판단할 상태만 둔다 */
const INVITE_STATUS = { PENDING: '답을 기다리는 초대', EXPIRED: '만료된 초대', DECLINED: '거절된 초대', ACCEPTED: '수락된 초대' } as const;
type InviteStatus = keyof typeof INVITE_STATUS;

/** 받는 사람 칸 한 줄: @ 앞(아이디)과 뒤(도메인). 도메인은 직접 적거나 목록에서 고른다 */
type InviteRowInput = { key: number; local: string; domain: string };
/** 도메인 칸의 추천 목록 (국내 서비스 가입 화면과 같은 목록). 회사 메일은 그냥 적는다 */
const MAIL_DOMAINS = ['gmail.com', 'naver.com', 'daum.net', 'hanmail.net', 'kakao.com', 'nate.com', 'outlook.com'];
let rowSeq = 0;
/** 'a@b.com'이면 앞뒤로 나눠 한 줄을 만든다 */
const toRow = (text = ''): InviteRowInput => {
  const at = text.lastIndexOf('@');
  return { key: ++rowSeq, local: at < 0 ? text : text.slice(0, at), domain: at < 0 ? '' : text.slice(at + 1).toLowerCase() };
};
const MAX_INVITES = 20; // BE 일괄 초대 한 번의 상한

/** 받는 사람을 적는 방법: 이메일 주소(여러 명 가능) 또는 UID(한 명). 역할 고르기와 보낸 초대 목록은 둘이 같이 쓴다 */
type InviteBy = 'email' | 'uid';

/** onChange: 보낸 초대가 늘거나 줄었을 때. 초대 탭 옆 '답을 기다리는 수'를 맞춘다 */
function Invite({ wid, memberUids, onChange }: { wid: string; memberUids: (string | null | undefined)[]; onChange: () => void }) {
  const [by, setBy] = useState<InviteBy>('email');
  const [uidText, setUidText] = useState('');
  const [rows, setRows] = useState<InviteRowInput[]>(() => [toRow()]);
  const role = 'MEMBER'; // 초대는 늘 팀원으로 (관리자는 들어온 뒤 바꾼다)
  const [sent, setSent] = useState('');
  const [results, setResults] = useState<BulkResult[]>([]);
  const [status, setStatus] = useState<InviteStatus>('PENDING');
  const [pages, setPages] = useState(1);
  // 목록은 페이지 응답(기본 20개)이다. '더 보기'로 늘린 페이지까지 한꺼번에 다시 받아, 취소·재발송 뒤 다시 불러도 늘린 만큼 그대로 보인다
  const pending = useLoad(async () => {
    const got = await Promise.all(Array.from({ length: pages }, (_, k) => api.list<SentInvitation>(`/workspaces/${wid}/invitations?status=${status}&page=${k + 1}`)));
    return { items: got.flatMap((r) => r.data), total: got[0]?.meta?.total ?? 0 };
  }, [wid, status, pages]);
  useRefreshOnFocus(pending.reload); // 창을 비운 사이 수락·거절된 초대를 취소하려다 실패하지 않게
  const act = useAction();
  // UID는 상대가 '123 456 789'·'123-456-789'처럼 띄어 보내기도 해서 공백·하이픈을 지우고 본다
  const uid = uidText.replace(/[\s-]/g, '');
  const uidOk = UID_RE.test(uid);
  // 9자리가 다 차면 바로 찾아 "이 사람이 맞는지" 보여 준다. 404(없거나 찾을 수 없는 계정)는 오류가 아니라 '없음'(null)이다.
  // 찾기는 IP당 분당 20회 제한이라 형식이 맞을 때만 부른다 (deps에 형식이 틀린 값을 넣지 않아 글자마다 다시 부르지 않는다)
  const found = useLoad(
    () =>
      by === 'uid' && uidOk
        ? api.get<UidPerson>(`/users/by-uid/${uid}`).catch((e) => {
            if (e instanceof ApiError && e.status === 404) return null;
            throw e;
          })
        : Promise.resolve(null),
    [by, uidOk ? uid : ''],
  );
  // useLoad는 다시 읽는 동안 앞 결과를 남겨 두므로, 지금 적힌 번호의 결과일 때만 그 사람으로 본다
  const person = !found.loading && found.data?.uid === uid ? found.data : null;
  // 이미 팀원인 사람: 보내면 그제야 오류가 나므로 미리보기에서 알리고 보내기를 막는다
  const already = !!person && memberUids.includes(person.uid);
  const notFound = by === 'uid' && uidOk && !found.loading && !found.error && found.data === null;
  // 형식이 틀리면 찾기를 부르지 않아 미리보기가 비고 보내기 단추만 꺼진다. 왜 꺼졌는지 칸 아래에 알린다
  // (아직 적는 중인 짧은 숫자에는 띄우지 않고, 숫자 아닌 글자가 섞였거나 9자리 이상인데 틀렸을 때만)
  const uidBad = !uidOk && (/\D/.test(uid) || uid.length >= 9) ? 'UID는 0으로 시작하지 않는 9자리 숫자예요.' : '';
  // 아이디를 적은 줄만 보낸다 (+로 늘려 두고 비운 줄은 건너뛴다)
  const emails = rows.filter((r) => r.local.trim()).map((r) => `${r.local.trim()}@${r.domain.trim()}`);
  const patch = (key: number, p: Partial<InviteRowInput>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)));
  /**
   * 아이디 칸에 주소를 통째로 붙여 넣으면(메일 주소록·엑셀 열) 쉼표·세미콜론·줄바꿈·공백으로 나눠 줄을 만든다.
   * 'a@b.com' 하나면 그 줄의 앞뒤 칸에 나눠 넣는다. 20줄을 넘는 것은 버리지 않고 보낼 때 오류로 알린다
   */
  const paste = (key: number, text: string) => {
    const parts = text.split(/[\s,;]+/).filter(Boolean);
    if (!parts.length || (parts.length === 1 && !parts[0].includes('@'))) return false;
    setSent(''); // 붙여 넣기를 가로채면 change가 안 일어나 폼의 지우기가 돌지 않는다
    setRows((rs) => {
      const i = rs.findIndex((r) => r.key === key);
      return [...rs.slice(0, i), ...parts.map(toRow), ...rs.slice(i + 1)];
    });
    return true;
  };
  const refresh = () => {
    pending.reload();
    onChange();
  };
  const after = (text: string) => {
    setSent(text);
    refresh();
  };
  return (
    <div className="wing__box stack">
      <h3>팀원 초대하기</h3>
      <form
        className="stack"
        // 보냄 안내는 다음 사람을 적기 시작하면 지운다 (시간으로 지우면 읽기 전에 사라질 수 있다). 폼 안 칸들의 change가 여기까지 올라온다
        onChange={() => setSent('')}
        onSubmit={(e) => {
          e.preventDefault();
          setSent(''); // 앞선 성공 안내가 이번 실패 오류와 같이 보이지 않게
          setResults([]);
          void act.run(async () => {
            if (by === 'uid') {
              if (!uidOk) throw new ApiError(400, 'VALIDATION_FAILED', 'UID는 9자리 숫자예요.');
              // 이름은 응답의 invitee로 쓴다 (미리보기가 아직 안 끝났어도 보낸 사람이 누군지 맞게 알린다)
              const r = await api.post<SentInvitation>(`/workspaces/${wid}/invitations`, { uid, role }).catch(withWait);
              setUidText('');
              after(`${r.invitee?.displayName ?? uid}님에게 초대 메일을 보냈어요. 7일 안에 수락하면 팀에 들어와요.`);
              return;
            }
            if (!emails.length) throw new ApiError(400, 'VALIDATION_FAILED', '받는 사람 이메일을 적어 주세요.');
            // 도메인을 비운 줄은 'a@'가 되어 서버에서 '쓸 수 없는 주소'로 돌아온다 → 보내기 전에 어느 줄인지 알려 준다
            const noDomain = rows.findIndex((r) => r.local.trim() && !r.domain.trim());
            if (noDomain >= 0) throw new ApiError(400, 'VALIDATION_FAILED', `${noDomain + 1}번째 줄의 @ 뒤(도메인)를 적어 주세요.`);
            if (emails.length > MAX_INVITES) throw new ApiError(400, 'VALIDATION_FAILED', `한 번에 ${MAX_INVITES}명까지 초대할 수 있어요. 지금 ${emails.length}명이에요. 나눠서 보내 주세요.`);
            if (emails.length === 1) {
              await api.post(`/workspaces/${wid}/invitations`, { email: emails[0], role }).catch(withWait);
              setRows([toRow()]);
              after(`${emails[0]}로 초대 메일을 보냈어요. 7일 안에 수락하면 팀에 들어와요.`);
              return;
            }
            const r = await api.post<{ results: BulkResult[]; counts: Record<string, number> }>(`/workspaces/${wid}/invitations/bulk`, { emails, role });
            // 다시 보내면 될 주소만 줄로 남겨 고쳐서 바로 다시 보내게 한다 (모두 보냈으면 빈 줄 하나)
            const again = r.results.filter((x) => RETRYABLE.includes(x.result)).map((x) => toRow(x.input ?? ''));
            setRows(again.length ? again : [toRow()]);
            setResults(r.results);
            // 한 명도 못 보냈으면 성공 안내를 띄우지 않는다. 주소별 결과 줄이 왜 안 됐는지 이미 보여 준다
            const invited = r.counts.INVITED ?? 0;
            if (invited > 0) after(`${invited}명에게 초대 메일을 보냈어요. 7일 안에 수락하면 팀에 들어와요.`);
            else refresh();
          });
        }}
      >
        {/* 이메일로 / UID로: 바꾸면 앞 방식의 오류·결과 줄을 지운다 (다른 방식의 칸을 가리키는 안내가 남지 않게). 적어 둔 값은 남긴다 */}
        <Tabs
          label="받는 사람 적는 방법"
          idPrefix="invite-by"
          panelId="invite-by-panel"
          items={[
            { key: 'email', label: '이메일로', icon: I.mail },
            { key: 'uid', label: 'UID로', icon: I.userPlus },
          ]}
          value={by}
          onChange={(k) => {
            setBy(k);
            act.setError('');
            setResults([]);
          }}
        />
        <div role="tabpanel" id="invite-by-panel" aria-labelledby={`invite-by-${by}`}>
          {by === 'uid' ? (
            <div className="stack-sm">
              {/* 길이 제한(maxLength)은 두지 않는다: 구분자를 넉넉히 넣어 붙여 넣은 번호가 말없이 잘려 형식 오류가 되지 않게.
                  너무 긴 값은 uidBad 안내가 알린다 */}
              <Field label="받는 사람 UID" help="상대에게 받은 9자리 숫자예요. 띄어 쓰거나 - 를 넣어도 돼요." error={uidBad}>
                <input
                  className="input team-uid-input"
                  inputMode="numeric"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="123 456 789"
                  value={uidText}
                  onChange={(e) => setUidText(e.target.value)}
                />
              </Field>
              {/* 미리보기: 찾는 중 → 그 사람(사진+이름) / 없음 안내 / 찾기 오류(429 등). 화면 읽기에도 바뀐 결과를 알린다 */}
              <div role="status">
                {uidOk && found.loading && <p className="muted">찾는 중…</p>}
                {person && (
                  <p className="team-uid-who">
                    <Avatar name={person.displayName} src={person.avatar} size={32} person={person.userId} />
                    <span>{person.displayName}</span>
                  </p>
                )}
                {already && <p className="muted">이미 이 작업실 팀원이에요.</p>}
                {notFound && <p className="muted">이 UID로 찾을 수 있는 사람이 없어요. 번호를 다시 확인해 주세요.</p>}
                {/* useLoad는 deps가 같으면 다시 부르지 않는다. 429 뒤 1분을 기다린 사람이 같은 번호로 다시 찾을 길을 둔다 */}
                {uidOk && found.error && (
                  <div className="team-uid-retry">
                    <ErrorLine text={found.error} />
                    <IconButton icon={I.refresh} label="다시 찾기" onClick={found.reload} />
                  </div>
                )}
              </div>
            </div>
          ) : (
            /* 받는 사람: 줄마다 [아이디] @ [도메인][도메인 고르기] [빼기]. + 로 사람을 더한다 (최대 20명, 한 번에 보낸다).
               아이디 칸의 Enter는 폼 제출(보내기). 주소를 통째로 붙여 넣으면 알아서 나눈다 */
            <fieldset className="invite-to stack-sm">
              <legend>받는 사람 이메일</legend>
              <datalist id="invite-mail-domains">
                {MAIL_DOMAINS.map((d) => (
                  <option key={d} value={d} />
                ))}
              </datalist>
              {rows.map((r, n) => (
                <div key={r.key} className="invite-to__row">
                  <input
                    className="input"
                    aria-label={`${n + 1}번째 이메일 @ 앞부분`}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={r.local}
                    // 주소를 통째로 쳐 넣으면(@ 입력) 뒷부분은 도메인 칸으로 옮긴다
                    onChange={(e) => {
                      const v = e.target.value;
                      const at = v.indexOf('@');
                      patch(r.key, at < 0 ? { local: v } : { local: v.slice(0, at), domain: v.slice(at + 1) || r.domain });
                    }}
                    onPaste={(e) => paste(r.key, e.clipboardData.getData('text')) && e.preventDefault()}
                  />
                  <span className="invite-to__at" aria-hidden="true">@</span>
                  {/* 도메인은 한 칸: 직접 적거나, 칸을 누르면 뜨는 자주 쓰는 도메인 목록(datalist)에서 고른다 */}
                  <input
                    className="input"
                    aria-label={`${n + 1}번째 이메일 도메인`}
                    list="invite-mail-domains"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="gmail.com"
                    value={r.domain}
                    onChange={(e) => patch(r.key, { domain: e.target.value.replace(/^@/, '') })}
                  />
                  {/* 첫 줄 끝은 + 초록(더하기), 둘째 줄부터는 − 빨강(빼기). 첫 줄은 뺄 수 없으니 −를 꺼진 채 두지 않고 그 자리에 +를 둔다.
                      글자 없이 색과 모양으로 구별하고, 이름은 툴팁·화면 읽기로 */}
                  {n === 0 ? (
                    <IconButton
                      icon={I.plus}
                      label={rows.length >= MAX_INVITES ? `한 번에 ${MAX_INVITES}명까지` : '받는 사람 추가'}
                      className="invite-to__plus"
                      disabled={rows.length >= MAX_INVITES}
                      onClick={() => setRows((rs) => [...rs, toRow()])}
                    />
                  ) : (
                    <IconButton
                      icon={I.minus}
                      label={`${n + 1}번째 사람 빼기`}
                      className="invite-to__minus"
                      onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
                    />
                  )}
                </div>
              ))}
            </fieldset>
          )}
        </div>
        {/* 초대는 늘 팀원으로(위 role). 관리자 권한은 들어온 뒤 팀원 줄 ⋯ > '관리자로'에서 준다:
            초대 칸에서 고르게 두면 실수로 관리자를 고른 채 보내, 모르는 사람이 들어오자마자 초대·내보내기를 할 수 있게 된다 */}
        {act.error && <ErrorLine text={act.error} />}
        {sent && <p className="notice" role="status">{sent}</p>}
        {results.length > 0 && (
          <ul className="plain stack-sm" aria-label="주소별 결과">
            {results.map((x, k) => (
              <li key={k} className="version-row">
                <span>{x.email ?? x.input ?? '(읽을 수 없는 칸)'}</span>
                <span className={x.result === 'INVITED' ? 'muted' : 'error-line'}>
                  {x.result === 'RATE_LIMITED' && x.retryAfterSeconds ? `${waitFor(x.retryAfterSeconds)} 뒤에 보낼 수 있어요` : (BULK_RESULT[x.result] ?? x.result)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {/* UID는 찾은 사람이 보일 때만 보낸다 (없는 번호로 보내 404를 받기 전에 막는다) */}
        <button type="submit" className="btn" disabled={act.busy || (by === 'uid' ? !person || already : emails.length === 0)}>
          <Icon d={I.send} />
          {by === 'email' && emails.length > 1 ? `${emails.length}명에게 초대 메일 보내기` : '초대 메일 보내기'}
        </button>
      </form>
      <div className="stack-sm">
        <div className="version-row">
          <h4 className="h3">보낸 초대</h4>
          <label className="field field--inline">
            <span className="field__label">보기</span>
            <select
              className="input"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as InviteStatus);
                setPages(1);
              }}
            >
              {/* 고른 상태의 건수만 붙인다: 이미 받은 목록 응답의 meta.total을 쓰고, 다른 상태 건수를 알려고 요청을 늘리지 않는다.
                  다시 받는 동안은 앞 상태의 숫자가 남아 있어 잘못 붙지 않게 숨긴다 */}
              {(Object.keys(INVITE_STATUS) as InviteStatus[]).map((s) => (
                <option key={s} value={s}>
                  {INVITE_STATUS[s]}
                  {s === status && !pending.loading && pending.data ? ` (${pending.data.total})` : ''}
                </option>
              ))}
            </select>
          </label>
        </div>
        <Loaded state={pending} rows={1}>
          {({ items, total }) =>
            items.length === 0 ? (
              <p className="muted">{INVITE_STATUS[status]}가 없어요.</p>
            ) : (
              <>
                {/* 높이 제한 상자. '더 보기'도 상자 안 끝에 두어 늘린 목록을 따라 내려가면 바로 닿는다.
                    team-box--tall(설정창 높이 채우기)은 팀원 탭만: 여기 붙이면 위 초대 칸과 함께 늘어나 둥근 상자 밖으로 넘친다 */}
                <div className="timeline-box team-box" tabIndex={0} role="region" aria-label="보낸 초대 목록">
                  <ul className="plain stack-sm">
                    {items.map((i) => (
                      <InviteRow key={i.id} wid={wid} i={i} onSent={after} onDone={refresh} />
                    ))}
                  </ul>
                  {total > items.length && (
                    <button type="button" className="text-btn timeline-box__more" disabled={pending.loading} onClick={() => setPages((p) => p + 1)}>
                      더 보기 ({total - items.length}개 남음)
                    </button>
                  )}
                </div>
              </>
            )
          }
        </Loaded>
      </div>
    </div>
  );
}

/** 초대 한 줄: 줄마다 잠금·오류를 따로 둔다 (두 번 눌러 생긴 오류가 조용히 묻히거나, 다른 줄의 오류가 섞이지 않게) */
function InviteRow({ wid, i, onSent, onDone }: { wid: string; i: SentInvitation; onSent: (text: string) => void; onDone: () => void }) {
  const act = useAction();
  const resend = () =>
    void act.run(async () => {
      // 같은 사람에게 다시 초대하면 BE가 새 메일을 보내고 이전 초대를 취소한다 (= 재발송). 만료·거절된 초대는 새 초대가 된다.
      // UID 초대는 이메일이 숨겨져 오므로 같은 UID로 다시 보낸다 (BE가 같은 계정 이메일로 묶어 같은 재발송 규칙을 쓴다)
      const to = i.invitee ? { uid: i.invitee.uid } : { email: i.email };
      await api.post(`/workspaces/${wid}/invitations`, { ...to, role: i.role }).catch(withWait);
      onSent(`${i.invitee ? `${i.invitee.displayName}님에게` : `${i.email}로`} 초대 메일을 다시 보냈어요. 7일 안에 수락하면 팀에 들어와요.`);
    });
  const cancel = () =>
    void act
      .run(() =>
        // 404 = 그 사이 수락·거절·취소된 초대다. 오류 대신 목록을 다시 받아 지금 상태를 보여 준다
        api.del(`/workspaces/${wid}/invitations/${i.id}`).catch((e) => {
          if (!(e instanceof ApiError && e.status === 404)) throw e;
        }),
      )
      .then((ok) => ok && onDone());
  const when = i.status === 'PENDING' ? `${day(i.expiresAt)}까지` : i.status === 'EXPIRED' ? `${day(i.expiresAt)}에 만료` : null;
  return (
    <li className="version-row">
      {/* UID 초대는 이메일 대신 사진+이름+UID (초대한 쪽에는 받는 사람 이메일이 오지 않는다) */}
      <span className={i.invitee ? 'team-uid-who' : undefined}>
        {i.invitee && <Avatar name={i.invitee.displayName} src={i.invitee.avatar} size={24} person={i.invitee.userId} />}
        <span>
          {i.invitee ? `${i.invitee.displayName} (UID ${showUid(i.invitee.uid)})` : i.email}, {ROLE[i.role as Role]}
          {when && `, ${when}`}
        </span>
      </span>
      {i.status !== 'ACCEPTED' && (
        <span className="actions actions--start">
          <IconButton icon={i.status === 'PENDING' ? I.refresh : I.send} label={i.status === 'PENDING' ? '다시 보내기' : '다시 초대'} disabled={act.busy} onClick={resend} />
          {i.status === 'PENDING' && (
            <button type="button" className="btn btn--quiet btn--small" disabled={act.busy} onClick={cancel}>
              초대 취소
            </button>
          )}
        </span>
      )}
      {act.error && <ErrorLine text={act.error} />}
    </li>
  );
}

type NextRole = 'MANAGER' | 'MEMBER' | 'LEAVE';
/** 대표를 넘긴 뒤 내 자리 (BE myNextRole). 넘기고 나가기를 한 번에 해 따로 나가기를 하지 않아도 되게 */
const NEXT_ROLE: Record<NextRole, { title: string; help: string }> = {
  MANAGER: { title: '관리자로 남기', help: ROLE_HELP.MANAGER },
  MEMBER: { title: '팀원으로 남기', help: ROLE_HELP.MEMBER },
  LEAVE: { title: '작업실에서 나가기', help: '넘기면서 바로 나가요. 다시 들어오려면 초대를 받아야 해요.' },
};

function OwnerTools({ ws, me, members, onChange, onMembers, onTransferred }: { ws: Ws; me: Me; members: Member[]; onChange: () => Promise<void>; onMembers: () => void; onTransferred: (text: string) => void }) {
  const [name, setName] = useState(ws.name);
  const markSaved = useContext(SavedContext);
  const [deleting, setDeleting] = useState(false);
  const [typed, setTyped] = useState('');
  const [transferring, setTransferring] = useState(false);
  // 폼마다 따로: 한 폼의 오류·잠금이 다른 폼(이름 칸 아래, 다른 창 안)에 보이지 않게
  const rename = useAction();
  const remove = useAction();
  // 이름을 고친 채 다른 항목으로 가면 말없이 사라지지 않게 설정창 알림 줄에 맡긴다 (프로필 칸과 같은 방식)
  const save = () => {
    const next = name.trim();
    // 앱 전체를 다시 띄우지 않고 작업실 정보만 다시 받아 왼쪽 작업실 줄·제목을 바로 바꾼다
    return rename.run(() => api.patch(`/workspaces/${ws.id}`, { name: next }).then(onChange)).then((ok) => {
      if (ok) setName(next);
      return ok;
    });
  };
  useUnsaved(!!name.trim() && name.trim() !== ws.name, save);
  const others = members.filter((m) => m.userId !== me.id);
  const closeDelete = () => {
    setDeleting(false);
    setTyped('');
    remove.setError('');
  };
  return (
    <>
    <div className="wing__box stack">
      <h3>작업실 이름</h3>
      <form
        className="stack-sm"
        onSubmit={(e) => {
          e.preventDefault();
          // 저장됨 안내는 설정창이 띄운다 (알림 줄의 [변경 저장]과 같은 '저장했어요.')
          void save().then((ok) => ok && markSaved());
        }}
      >
        <Field label="이름">
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={100}
            required
          />
        </Field>
        <button type="submit" className="btn btn--quiet" disabled={rename.busy || !name.trim() || name.trim() === ws.name}>
          <Icon d={I.save} />
          이름 바꾸기
        </button>
      </form>
      {rename.error && <ErrorLine text={rename.error} />}
    </div>
    {/* 되돌리기 어려운 일은 따로 묶고, 고르는 칸은 창 안에서만 보인다 */}
    <div className="wing__box stack">
      <h3>대표 변경 및 작업실 삭제</h3>
      <p className="muted">{others.length > 0 && '대표를 넘긴 뒤 나는 관리자·팀원으로 남거나 나갈 수 있어요. '}지운 작업실은 30일 안에 내 설정 &gt; 계정에서 되살릴 수 있어요.</p>
      <div className="actions actions--start">
        {others.length > 0 && (
          <button type="button" className="btn btn--quiet" onClick={() => setTransferring(true)}>
            <Icon d={I.crown} />
            대표 넘기기
          </button>
        )}
        <button type="button" className="btn btn--danger" onClick={() => setDeleting(true)}>
          <Icon d={I.trash} />
          작업실 지우기
        </button>
      </div>
      {transferring && (
        <TransferDialog ws={ws} me={me} members={members} onClose={() => setTransferring(false)} onMembers={onMembers} onChange={onChange} onDone={onTransferred} />
      )}
      <Dialog open={deleting} title="작업실 지우기" onClose={closeDelete}>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            // 지우면 이 작업실을 가리키던 화면·목록이 모두 쓸모없어지므로 여기만 앱 전체를 다시 띄운다.
            // 주소의 ?settings=workspace를 남긴 채 다시 띄우면 남은 다른 작업실의 설정(또는 작업실이 없으면 내 설정)이 열리므로,
            // 나가기(leave)처럼 홈 주소로 바꾼 뒤 띄운다
            void remove.run(() => api.del(`/workspaces/${ws.id}`)).then((ok) => {
              if (!ok) return;
              goAfterCommit('/', true);
              reloadNow();
            });
          }}
        >
          {/* BE는 작업실을 휴지통으로 옮긴다(30일 안 OWNER가 되살림). 되살려도 함께 취소된 대기 중 초대는 돌아오지 않아 그것도 알린다 */}
          <p>팀원 모두 이 작업실에 들어올 수 없게 돼요. 30일 안에 내 설정 &gt; 계정에서 되살릴 수 있어요(대기 중 초대는 취소돼요). 확인을 위해 작업실 이름 "{ws.name}"을 그대로 적어 주세요.</p>
          <Field label="작업실 이름">
            <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </Field>
          {remove.error && <ErrorLine text={remove.error} />}
          <div className="actions">
            <button type="button" className="btn btn--quiet" onClick={closeDelete}>
              취소
            </button>
            <button type="submit" className="btn btn--danger" disabled={remove.busy || typed !== ws.name}>
              작업실 지우기
            </button>
          </div>
        </form>
      </Dialog>
    </div>
    </>
  );
}

/**
 * 대표 넘기기 확인 창 (작업실 화면의 '대표 넘기기'와 팀원 줄 ⋯ > '대표 넘기기'가 같이 쓴다).
 * 팀원 줄에서 열면 그 사람을 미리 고른 채 연다(initialTo). 화면을 옮기지 않고 그 자리에서 끝낸다.
 * 창을 닫으면(언마운트) 고른 값과 오류가 함께 사라져, 다시 열 때 빈 칸으로 시작한다 (깃허브·리니어의 위험 구역 확인 창처럼)
 */
type TransferDialogProps = {
  ws: Ws;
  me: Me;
  members: Member[];
  /** 팀원 목록의 '대표 넘기기'에서 열면 그 사람을 미리 고른다 */
  initialTo?: string;
  onClose: () => void;
  onMembers: () => void;
  onChange: () => Promise<void>;
  onDone: (text: string) => void;
};

function TransferDialog({ ws, me, members, initialTo = '', onClose, onMembers, onChange, onDone }: TransferDialogProps) {
  const [to, setTo] = useState(initialTo);
  const [nextRole, setNextRole] = useState<NextRole>('MANAGER');
  const transfer = useAction();
  const others = members.filter((m) => m.userId !== me.id);
  return (
  <Dialog open title="대표 넘기기" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void transfer.run(async () => {
            await api.post(`/workspaces/${ws.id}/transfer-ownership`, { userId: to, myNextRole: nextRole });
            if (nextRole === 'LEAVE') {
              // 이 작업실에는 더 들어올 수 없으니 나가기와 같이 첫 화면에서 새로 시작한다
              goAfterCommit('/', true);
              reloadNow();
              return;
            }
            // 내 역할이 바뀌면 이 화면이 대표용에서 관리자·팀원용으로 바뀐다. 전체 새로고침 없이 내 정보와 팀원 역할만 다시 받는다
            const who = members.find((m) => m.userId === to);
            onDone(`${who ? shown(who) : '고른 사람'}님에게 대표를 넘겼어요. 나는 ${nextRole === 'MANAGER' ? '관리자예요' : '팀원이에요'}.`);
            onClose();
            onMembers();
            await onChange();
            licenseChanged(); // 작업실 요금제는 대표의 것: 대표가 바뀌었으니 같은 wid의 배지·배너도 다시 읽는다
          });
        }}
      >
        {/* 되돌리기 어려운 일이라 글자만 있는 select 대신 얼굴·지금 역할·UID를 같이 보이는 고르기 목록. 팀원 목록과 같은 이름 표기.
            넘겨받을 가능성이 큰 관리자를 위로 올리고, 사람이 많아도 창이 길어지지 않게 높이 제한 상자에 넣는다 */}
        <fieldset className="stack-sm team-pick">
          <legend className="field__label">누구에게 넘길까요</legend>
          <div className="timeline-box team-box">
            {[...others]
              .sort((a, b) => Number(b.role === 'MANAGER') - Number(a.role === 'MANAGER'))
              .map((m) => (
                <label key={m.userId} className="person team-pick__row">
                  <input type="radio" name="transfer-to" value={m.userId} checked={to === m.userId} onChange={() => setTo(m.userId)} required />
                  <Avatar name={shown(m)} src={m.avatar} size={32} person={m.userId} />
                  <span className="person__main">
                    <span>
                      {shown(m)}
                      {m.displayName && m.displayName !== m.name && <span className="muted"> ({m.name})</span>}
                    </span>
                    {m.uid && <span className="muted">UID {showUid(m.uid)}</span>}
                  </span>
                  <span className="role">{ROLE[m.role as Role]}</span>
                </label>
              ))}
          </div>
        </fieldset>
        {/* 보이는 제목: aria-label만 있으면 '관리자로 남기'가 누구 이야기인지 헷갈린다. 위 '누구에게 넘길까요'와 같은 모양 */}
        <fieldset className="stack-sm team-pick">
          <legend className="field__label">넘긴 뒤 나는</legend>
          <div className="choice-cards">
            {(Object.keys(NEXT_ROLE) as NextRole[]).map((r) => (
              <label key={r} className="choice-card">
                <input type="radio" name="next-role" checked={nextRole === r} onChange={() => setNextRole(r)} />
                <span className="choice-card__title">{NEXT_ROLE[r].title}</span>
                <span className="choice-card__help">{NEXT_ROLE[r].help}</span>
              </label>
            ))}
          </div>
        </fieldset>
        {transfer.error && <ErrorLine text={transfer.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            취소
          </button>
          <button type="submit" className="btn btn--danger" disabled={transfer.busy || !to}>
            {nextRole === 'LEAVE' ? '넘기고 나가기' : '대표 넘기기'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
