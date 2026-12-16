// 작업실 대시보드 옆 칸과 날개가 함께 쓰는 '초대하기' 칸. 날개는 첫 화면 조각에 들어가므로 대시보드 파일에서 떼어 둔다
import { useEffect, useState } from 'react';
import { ApiError, api, errorText, type Project, type Ws } from '../../core/api';
import { Avatar, ErrorLine, I, IconButton, Tabs, useAction, useLoad } from '../../core/ui';
import { UID_RE, withWait, type UidPerson } from '../../core/invite';
import { teamProjects } from './teamProjects';

/** 광고주 탭의 프로젝트 고르기 목록. list가 없고 error가 있으면 받지 못한 것 (useLoad와 같은 뜻) */
type ProjectsState = { list?: Project[]; error?: string; reload: () => void };

/**
 * 작업실 홈 옆 칸의 '초대하기': 팀원 초대와 광고주 초대를 한곳에서 시작한다.
 * 팀원 초대는 작업실 설정 > 팀원의 초대 칸으로 바로 연다(관리자·대표만, BE도 MANAGER 이상).
 * 광고주는 프로젝트마다 초대하므로 먼저 프로젝트를 고르게 하고, 그 프로젝트의 사람 탭 > 광고주로 보낸다
 * (거기에 이메일·UID 초대 폼과 기다리는 초대가 있다). 팀원(MEMBER)에게 오는 목록은 이미 맡은 프로젝트뿐이라 그대로 쓴다.
 */
export function InviteBox({ ws, meUid, projects: given }: { ws: Ws; meUid: string; projects?: ProjectsState }) {
  const canTeam = ws.role === 'OWNER' || ws.role === 'MANAGER';
  const [to, setTo] = useState<'team' | 'client'>(canTeam ? 'team' : 'client');
  // 목록을 받지 못한 곳(날개 등)에서는 광고주 탭을 열 때 진행 중 프로젝트를 불러온다 (칸을 그릴 때마다 목록을 받지 않게).
  // null = 아직 부르지 않음. 실패를 빈 목록으로 두면 '진행 중인 프로젝트가 없어요'로 거짓말하므로 오류를 따로 들고 다시 부를 수 있게 한다
  //   wid를 함께 적어, 날개를 띄운 채 작업실을 바꾸면 앞 작업실 목록을 버리고 다시 부른다
  const [got, setOwn] = useState<{ wid: string; list?: Project[]; error?: string } | null>(null);
  const own = got?.wid === ws.id ? got : null;
  const loadOwn = () => {
    const wid = ws.id;
    setOwn({ wid });
    teamProjects(wid).then(
      (r) => setOwn((c) => (c?.wid === wid ? { wid, list: r.list.filter((p) => p.status !== 'CLOSED' && !p.archivedAt) } : c)),
      (e) => setOwn((c) => (c?.wid === wid ? { wid, error: errorText(e) } : c)),
    );
  };
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 광고주 탭을 열 때 아직 안 부른 목록을 부른다 (불러오는 중 표시)
    if (to === 'client' && !given && !own) loadOwn();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- loadOwn은 매 렌더 새 함수: 탭·작업실·목록 상태가 바뀔 때만 부른다
  }, [to, given, own, ws.id]);
  const state: ProjectsState = given ?? { list: own?.list, error: own?.error, reload: loadOwn };
  const projects = state.list;
  const failed = !projects && !!state.error;
  const [pid, setPid] = useState('');
  const [text, setText] = useState('');
  const [sent, setSent] = useState('');
  const act = useAction();
  // 한 칸에 UID나 이메일을 적는다: @가 있으면 이메일, 숫자만이면 UID ('123 456 789'·'123-456-789'처럼 붙여 넣어도 된다)
  const raw = text.trim();
  const digits = raw.replace(/[\s-]/g, '');
  const isUid = !raw.includes('@') && /^\d+$/.test(digits);
  const uidOk = isUid && UID_RE.test(digits);
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw);
  // 9자리가 다 차면 찾아서 '이 사람이 맞는지' 보여 준다. 한 자리만 틀려도 엉뚱한 사람에게 가므로 찾은 사람에게만 보낸다
  const found = useLoad(
    () =>
      uidOk
        ? api.get<UidPerson>(`/users/by-uid/${digits}`).catch((e) => {
            if (e instanceof ApiError && e.status === 404) return null;
            throw e;
          })
        : Promise.resolve(null),
    [uidOk ? digits : ''],
  );
  const person = !found.loading && found.data?.uid === digits ? found.data : null;
  const notFound = uidOk && !found.loading && !found.error && found.data === null;
  const uidBad = isUid && !uidOk && digits.length >= 9 ? 'UID는 0으로 시작하지 않는 9자리 숫자예요.' : '';
  // 내 UID를 넣으면 찾기는 되지만 보내면 서버가 거절하므로, 미리 '나예요'로 알리고 보내기를 막는다
  const isMe = !!person && person.uid === meUid;
  const ready = (isEmail || (!!person && !isMe)) && (to === 'team' || !!pid);
  const reset = () => (act.setError(''), setSent(''));
  const items = [
    ...(canTeam ? [{ key: 'team' as const, label: '팀원', icon: I.userPlus }] : []),
    { key: 'client' as const, label: '광고주', icon: I.mail },
  ];
  return (
    <section className="wing__box stack-sm" aria-labelledby="invite-box-title">
      <h2 data-en="Invite" id="invite-box-title" className="wing__title">
        초대하기
      </h2>
      {/* 팀원(MEMBER)은 광고주 초대만 할 수 있어 탭이 하나뿐이다. 고를 것이 없는 탭 줄은 그리지 않는다 */}
      {items.length > 1 && (
        <Tabs
          label="누구를 초대할까요"
          idPrefix="invite-box"
          panelId="invite-box-panel"
          items={items}
          value={to}
          onChange={(k) => {
            setTo(k);
            reset();
          }}
        />
      )}
      {/* 화면을 옮기지 않고 이 칸에서 바로 보낸다. 보낸 초대 목록·여러 명 한 번에는 팀원 설정과 프로젝트 사람 탭에 있다.
          탭이 없을 때는 tabpanel 역할·라벨도 빼서 없는 탭을 가리키지 않게 한다 */}
      <form
        id="invite-box-panel"
        role={items.length > 1 ? 'tabpanel' : undefined}
        aria-labelledby={items.length > 1 ? `invite-box-${to}` : undefined}
        className="stack-sm"
        onSubmit={(e) => {
          e.preventDefault();
          void act.run(async () => {
            const body = isEmail ? { email: raw } : { uid: digits };
            // 이메일 끝 글자의 받침에 따라 '로/으로'가 갈리므로, 받침과 상관없는 '주소로'를 붙인다
            const who = isEmail ? `${raw} 주소로` : `${person?.displayName ?? digits}님에게`;
            // 이미 팀원·광고주인 사람은 서버 원문(합쇼체) 대신 팀원 설정의 여러 명 초대 결과와 같은 말로 알린다
            const already = (e: unknown): never => {
              if (e instanceof ApiError && e.code === 'ALREADY_MEMBER') throw new ApiError(e.status, e.code, '이미 팀원이거나 이 작업실의 광고주예요', []);
              return withWait(e);
            };
            if (to === 'team') {
              await api.post(`/workspaces/${ws.id}/invitations`, { ...body, role: 'MEMBER' }).catch(already);
              setSent(`${who} 초대를 보냈어요. 7일 안에 수락하면 팀에 들어와요.`);
            } else {
              await api.post(`/projects/${pid}/clients/invitations`, body).catch(already);
              setSent(`${who} 초대를 보냈어요. 수락하면 이 프로젝트를 볼 수 있어요.`);
            }
            setText('');
          });
        }}
      >
        {to === 'client' && (
          <select className="input" aria-label="초대할 프로젝트" value={pid} onChange={(e) => (setPid(e.target.value), reset())} disabled={!projects || projects.length === 0}>
            <option value="">{failed ? '프로젝트를 불러오지 못했어요' : !projects ? '불러오는 중…' : projects.length === 0 ? '진행 중인 프로젝트가 없어요' : '프로젝트 고르기'}</option>
            {(projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.title} · {p.clientName}
              </option>
            ))}
          </select>
        )}
        {/* 팀원 탭에도 프로젝트 고르기 칸만큼 자리를 둔다: 탭을 바꿀 때마다 칸 높이가 달라져 페이지 스크롤이 조금씩 늘었다 줄었다 했다 */}
        {to === 'team' && <p className="muted invite-box__slot">작업실 전체를 함께 쓰는 팀원으로 초대해요.</p>}
        {/* 목록을 못 받았을 때: 공용 Loaded의 '이미 보던 내용이 있을 때' 오류 줄과 같은 모양 (칸 전체를 오류 상자로 바꾸면 팀원 탭까지 막힌다) */}
        {to === 'client' && failed && (
          <p className="error-line" role="alert">
            {state.error}{' '}
            <button type="button" className="text-btn" onClick={state.reload}>
              다시 불러오기
            </button>
          </p>
        )}
        <div className="invite-box__row">
          <input
            className="input"
            aria-label="UID 또는 이메일"
            placeholder="UID 9자리 또는 이메일"
            autoComplete="off"
            spellCheck={false}
            value={text}
            onChange={(e) => (setText(e.target.value), reset())}
            aria-invalid={!!uidBad || notFound}
          />
          <IconButton icon={I.send} label="초대 보내기" type="submit" disabled={act.busy || !ready} />
        </div>
        <div role="status" aria-live="polite">
          {uidOk && found.loading && <p className="muted">찾는 중…</p>}
          {person && (
            <p className="people-invitee">
              <Avatar name={person.displayName} src={person.avatar} size={24} person={person.userId} />
              <strong>{person.displayName}</strong>
              {isMe && <span className="muted">나예요</span>}
            </p>
          )}
          {notFound && <p className="error-line">찾을 수 없는 UID예요.</p>}
          {uidBad && <p className="error-line">{uidBad}</p>}
          {uidOk && found.error && <ErrorLine text={found.error} />}
          {sent && <p className="notice">{sent}</p>}
        </div>
        {act.error && <ErrorLine text={act.error} />}
      </form>
    </section>
  );
}
