// 쪽지 (사용자 사이, BE domains/messages): 사이드바 벨 옆 쪽지 아이콘 → 넓은 떠 있는 창 하나에서 디스코드·슬랙 DM처럼.
// 왼쪽: '새 쪽지' + 대화 찾기 + [쪽지 | 요청 N] + 대화 줄(사진·이름·마지막 쪽지·시각·안 읽은 수). 오른쪽: 머리(사진·이름·UID·⋯) +
// 날짜 구분선·'새 쪽지' 구분선·사람별 묶음(첫 쪽지에만 사진·이름·시각) + 아래 붙은 입력칸. 화면을 옮기지 않는다 (앱 규칙: 이동 대신 떠 있는 창, 한눈에).
// - UID(9자리)만 알면 누구에게나 쪽지를 열 수 있다. 같이 일하지 않는 사이면 '쪽지 요청'이 되어, 받는 사람이 수락하기 전에는 1개만 보낼 수 있다
//   (BE message.service.ts [쪽지 요청]). 받는 사람은 '요청' 칸에서 수락·거절·막기·신고
// - 운영팀 쪽지(관리자 → 나, 알림 'admin.message')는 '운영팀' 대화로 읽기만
// - 받은 쪽지 ⋯ → 신고(사유·메모, 막기도 함께) / 내 쪽지 ⋯ → 지우기
// 다른 화면(팀·프로젝트 사람)의 '쪽지 보내기'는 core/dm.ts openDm 신호로 이 창을 연다. 바깥 링크는 없어 Electron에서도 그대로 동작한다
// - 왼쪽 맨 위 '친구' 줄 → 오른쪽에 친구 화면(shell/Friends.tsx). 사진에는 슬랙처럼 접속 상태 점, 이름 옆에는 상태 글 이모지
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api, ApiError } from '../core/api';
import { DM_MAX, afterSendDraft, mergeMessages, dayKey, dmLength, isSendEnter, layoutMessages, mergeThreadPages, OPEN_DM_EVENT, REPORT_REASONS, uidOf, type OpenDm, type ReportReason } from '../core/dm';
import { showUid, type UidPerson } from '../core/invite';
import { onRealtime } from '../core/realtime';
import { statusLine, usePresence, type PresenceView } from '../core/presence';
import Friends, { useFriends } from './Friends';
import { useShortcut } from './Shortcuts';
import { ariaKeys } from '../core/shortcuts';
import { Avatar, Dialog, ErrorLine, I, Icon, IconButton, Menu, useAction, useLoad, type MenuItem } from '../core/ui';

type Person = { userId: string; uid: string; name: string; avatar: string | null; where: string[]; withdrawn?: boolean };
type Request = 'incoming' | 'outgoing' | null;
type Thread = { id: string; with: Person; last: { text: string | null; mine: boolean; at: string } | null; unread: number; lastAt: string; request: Request };
type Threads = { items: Thread[]; nextCursor: string | null; unreadThreads: number; requests: number };
type Msg = { id: string; mine: boolean; text: string | null; state: 'ok' | 'deleted' | 'hidden'; at: string };
type AdminNote = { id: string; payload: { title?: string; body?: string } | null; createdAt: string; readAt: string | null };

const ADMIN = 'admin'; // '운영팀' 대화의 고른 값
const NEW = 'new'; // '새 쪽지' 화면의 고른 값
const FRIENDS = 'friends'; // '친구' 화면의 고른 값
const SHOWS = [['all', '전체'], ['unread', '안 읽음'], ['friends', '친구'], ['req', '요청']] as const;

// 목록 줄의 시각: 오늘이면 '오후 3:04', 아니면 '11. 19.' (한국 시간)
const shortTime = (iso: string) =>
  dayKey(iso) === dayKey(new Date().toISOString())
    ? new Date(iso).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Seoul' })
    : new Date(iso).toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric', timeZone: 'Asia/Seoul' });
const clock = (iso: string) => new Date(iso).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Seoul' });
const dayLabel = (key: string) => new Date(`${key}T12:00:00+09:00`).toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short', timeZone: 'Asia/Seoul' });

/** 쪽지 아이콘 + 안 읽은 대화 수 + 창. SideNav가 벨 옆에 하나만 둔다 */
export default function Messages({ up = false }: { up?: boolean }) {
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState<string | null>(null); // 고른 대화 id (ADMIN = 운영팀, NEW = 새 쪽지)
  const [folder, setFolder] = useState<'dm' | 'req'>('dm');
  const [q, setQ] = useState('');
  // 대화 거르기 (찾기 칸 옆 작은 단추, 프로젝트 목록 거르기와 같은 모양): 줄이 많아지면 안 읽은 것·친구·요청만 골라 본다
  const [show, setShow] = useState<'all' | 'unread' | 'friends' | 'req'>('all');
  const [unread, setUnread] = useState(0);
  const threads = useLoad(() => api.get<Threads>('/me/messages/threads').then((r) => (setUnread(r.unreadThreads), r)), []);
  const [openError, setOpenError] = useState('');
  const alertLater = (err: unknown) => setOpenError(err instanceof Error ? err.message : '쪽지를 열지 못했어요.');
  // 다른 화면의 '쪽지 보내기' → 그 사람과의 대화를 열고 창을 띄운다
  useEffect(() => {
    const on = (e: Event) => {
      const t = (e as CustomEvent<OpenDm>).detail ?? {};
      setOpen(true);
      setFolder('dm');
      if (t.friends) setPick(FRIENDS);
      else if (t.threadId) setPick(t.threadId);
      else if (t.userId)
        void api.post<{ threadId: string }>('/me/messages/threads', { userId: t.userId }).then(
          (r) => (setPick(r.threadId), threads.reload()),
          (err: unknown) => alertLater(err),
        );
    };
    addEventListener(OPEN_DM_EVENT, on);
    return () => removeEventListener(OPEN_DM_EVENT, on);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- threads는 매 렌더 새 객체라 처음 한 번만 건다
  }, []);
  // 새 쪽지 신호: 숫자를 바로 맞추고 목록을 다시 읽는다 (대화는 Conversation이 따로 듣는다)
  useEffect(
    () =>
      onRealtime('dm', (d) => {
        if (typeof d.unreadThreads === 'number') setUnread(d.unreadThreads);
        threads.reload();
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload 함수에만 묶는다
    [threads.reload],
  );

  // 무한 스크롤: 첫 페이지는 위 threads(신호·창 열기마다 다시 읽음), 그 아래는 목록 끝이 보일 때 nextCursor로 이어 받아 둔다.
  // 첫 페이지가 끝까지 다 담으면(nextCursor 없음) 받아 둔 아래 페이지는 쓰지 않는다. 겹친 묶음은 첫 페이지 것이 이긴다 (core/dm.ts)
  const [more, setMore] = useState<{ items: Thread[]; cursor: string | null } | null>(null);
  const firstPage = threads.data;
  const pages = firstPage?.nextCursor ? more : null;
  const nextCursor = pages ? pages.cursor : (firstPage?.nextCursor ?? null);
  const sentinel = useRef<HTMLLIElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!open || !el || !nextCursor) return;
    // 창을 닫거나 다음 표로 바뀌면 받던 요청을 끊는다 (core/api.ts signal, O7: 같이 기다리는 쪽이 없을 때만 실제 요청도 끊긴다)
    const ctrl = new AbortController();
    let busy = false;
    const io = new IntersectionObserver(([e]) => {
      if (!e?.isIntersecting || busy) return;
      busy = true;
      api.get<Threads>(`/me/messages/threads?cursor=${encodeURIComponent(nextCursor)}`, { signal: ctrl.signal }).then(
        // 받은 뒤 nextCursor가 바뀌면 이 효과가 다시 걸린다. 거르기·찾기로 보이는 줄이 적어 끝이 여전히 보이면 새 관찰이 바로 다음 페이지를 받는다
        (r) => setMore((m) => ({ items: [...(m && pages ? m.items : []), ...r.items], cursor: r.nextCursor })),
        // shortcut: 실패(끊김 포함)는 조용히 두고 끝 줄이 다시 보일 때 재시도한다. 오류 문장이 필요해지면 여기서 보인다
        () => (busy = false),
      );
    });
    io.observe(el);
    return () => (io.disconnect(), ctrl.abort());
  // eslint-disable-next-line react-hooks/exhaustive-deps -- pages는 nextCursor와 같이 바뀐다
  }, [open, nextCursor]);

  const friends = useFriends();
  const friendIds = new Set(friends.data?.friends.map((f) => f.userId));
  const all = mergeThreadPages(firstPage?.items ?? [], pages?.items ?? []);
  const requests = threads.data?.requests ?? 0;
  const needle = q.trim().toLowerCase();
  // 받은 요청은 '요청' 칸에만, 나머지(보낸 요청 포함)는 '쪽지' 칸에
  const list = all.filter(
    (t) =>
      (folder === 'req' ? t.request === 'incoming' : t.request !== 'incoming') &&
      (show === 'all' || (show === 'unread' ? t.unread > 0 : show === 'friends' ? friendIds.has(t.with.userId) : t.request !== null)) &&
      (!needle || `${t.with.name} ${t.with.uid}`.toLowerCase().includes(needle)),
  );
  const ids = [...(folder === 'dm' ? [ADMIN] : []), ...list.map((t) => t.id)];
  // ↑/↓로 대화 옮기기 (목록에 초점이 있을 때). 고른 대화의 단추로 초점도 옮긴다
  const onListKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const i = Math.max(0, ids.indexOf(pick ?? ''));
    const next = ids[Math.min(ids.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (!next) return;
    setPick(next);
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-id="${next}"]`)?.focus();
  };
  // 쪽지 창이 떠 있을 때 Alt+↑/↓: 입력칸에 커서가 있어도 대화를 오간다 (디스코드·슬랙처럼). 목록의 ↑/↓(onListKey)와 같은 순서
  const stepThread = (step: 1 | -1) => {
    const i = ids.indexOf(pick ?? '');
    const next = ids[i < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, i + step))];
    if (next) setPick(next);
  };
  useShortcut('dm.prev', () => stepThread(-1));
  useShortcut('dm.next', () => stepThread(1));
  const current = all.find((t) => t.id === pick);
  // 목록에 보이는 사람들의 접속 상태를 한 번에 (볼 수 없는 사람은 결과에 없어 점이 없다)
  const presence = usePresence(open ? all.map((t) => t.with.userId).filter(Boolean) : []);
  const friendReqs = friends.data?.incoming.length ?? 0;
  // 친구 화면의 '쪽지': 그 사람과의 묶음을 열고(친구라 요청 칸을 거치지 않는다) 대화로 옮긴다
  const messageFriend = (userId: string) =>
    void api.post<{ threadId: string }>('/me/messages/threads', { userId }).then(
      (r) => (setFolder('dm'), setPick(r.threadId), threads.reload()),
      (err: unknown) => alertLater(err),
    );

  return (
    <>
      <button
        type="button"
        className={`icon-btn${up ? ' dm-btn--up' : ''}`}
        aria-label={`쪽지${unread ? `, 안 읽은 쪽지 ${unread}곳` : ''}${requests ? `, 쪽지 요청 ${requests}` : ''}`}
        title={unread + requests > 0 ? `안 읽은 쪽지 ${unread}곳 · 요청 ${requests}` : undefined}
        data-tip="쪽지"
        aria-keyshortcuts={ariaKeys('dm')}
        onClick={() => (setOpen(true), threads.reload())}
      >
        <Icon d={I.message} />
        {/* 숫자 대신 빨간 점 하나: 아이콘 줄이 숫자로 시끄러웠다. 몇 곳인지는 aria-label·title로 남긴다 */}
        {unread + requests > 0 && <span className="unread-dot shell-dot" aria-hidden="true" />}
      </button>
      <Dialog open={open} title="쪽지" onClose={() => (setOpen(false), setOpenError(''))}>
        <div className={`dm${pick ? ' has-pick' : ''}`}>
          <aside className="dm__side" aria-label="쪽지 목록">
            <div className="dm__side-title"><b>대화 목록</b><button type="button" className="dm__compose-new" onClick={() => setPick(NEW)}><Icon d={I.edit} />새 쪽지</button></div>
            <div className="dm__sidehead">
              <label className="dm__search"><Icon d={I.search} /><input className="input" type="search" placeholder="이름이나 UID로 찾기" aria-label="대화 찾기" value={q} onChange={(e) => setQ(e.target.value)} /></label>
              <Menu
                label="대화 거르기"
                className={show !== 'all' ? 'icon-btn team-filter is-on' : 'icon-btn team-filter'}
                trigger={
                  <>
                    <Icon d={I.filter} />
                    <span className="visually-hidden">대화 거르기</span>
                  </>
                }
                items={SHOWS.map(([k, label]) => ({ label, checked: show === k, onSelect: () => setShow(k) }))}
              />
            </div>
            {/* 디스코드처럼 목록 맨 위에 '친구' 줄: 누르면 오른쪽이 친구 화면이 된다. 받은 친구 요청 수를 붙인다 */}
            <button type="button" aria-pressed={pick === FRIENDS} className={`dm__thread dm__friends${pick === FRIENDS ? ' is-on' : ''}`} onClick={() => setPick(FRIENDS)}>
              <span className="dm__ops" aria-hidden="true">
                <Icon d={I.users} />
              </span>
              <span className="dm__tmain">
                <b>친구</b>
              </span>
              {friendReqs > 0 && <span className="count-badge" aria-label={`받은 친구 요청 ${friendReqs}`}>{friendReqs}</span>}
            </button>
            <div className="dm__folders" role="group" aria-label="쪽지 칸">
              <button type="button" aria-pressed={folder === 'dm'} className="dm__folder" onClick={() => setFolder('dm')}>
                쪽지
                {unread > 0 && <span className="count-badge">{unread}</span>}
              </button>
              <button type="button" aria-pressed={folder === 'req'} className="dm__folder" onClick={() => setFolder('req')}>
                요청
                {requests > 0 && <span className="count-badge">{requests}</span>}
              </button>
            </div>
            <ul className="dm__threads" role="list" onKeyDown={onListKey}>
              {/* 대화마다 또렷이 갈리게(디스코드·슬랙): 운영팀 안내는 맨 위 자기 칸에 따로, 사람 대화는 그 아래 '대화' 칸 */}
              {folder === 'dm' && <li className="dm__section dm__listlabel" aria-hidden="true">운영팀 안내</li>}
              {folder === 'dm' && (
                <li>
                  <button type="button" data-id={ADMIN} aria-pressed={pick === ADMIN} className={`dm__thread${pick === ADMIN ? ' is-on' : ''}`} onClick={() => setPick(ADMIN)}>
                    <span className="dm__ops" aria-hidden="true">
                      <Icon d={I.shield} />
                    </span>
                    <span className="dm__tmain">
                      <span className="dm__trow">
                        <b>운영팀</b>
                      </span>
                      <span className="muted">Scenarié 안내</span>
                    </span>
                  </button>
                </li>
              )}
              {folder === 'dm' && list.length > 0 && <li className="dm__section dm__listlabel" aria-hidden="true">대화</li>}
              {list.map((t) => (
                <li key={t.id}>
                  <button type="button" data-id={t.id} aria-pressed={pick === t.id} className={`dm__thread${pick === t.id ? ' is-on' : ''}${t.unread ? ' is-unread' : ''}`} onClick={() => setPick(t.id)}>
                    <Avatar name={t.with.name} src={t.with.avatar} size={36} presence={presence[t.with.userId]} person={t.with.userId} />
                    <span className="dm__tmain">
                      <span className="dm__trow">
                        <b>{t.with.name}</b>
                        {presence[t.with.userId]?.status?.emoji && <span className="dm__temoji" title={statusLine(presence[t.with.userId].status)}>{presence[t.with.userId].status?.emoji}</span>}
                        {t.last && <time className="dm__ttime">{shortTime(t.last.at)}</time>}
                      </span>
                      <span className="muted">
                        {t.request === 'outgoing' && <span className="dm__tag">요청 보냄</span>}
                        {t.last ? (t.last.text === null ? '삭제된 쪽지' : `${t.last.mine ? '나: ' : ''}${t.last.text}`) : '아직 쪽지가 없어요'}
                      </span>
                    </span>
                    {/* 안 읽은 줄은 빨간 점 (수는 말풍선·읽기 프로그램용 글로) */}
                    {t.unread > 0 && t.request !== 'incoming' && <span className="unread-dot" role="img" aria-label={`안 읽은 쪽지 ${t.unread}`} title={`안 읽은 쪽지 ${t.unread}`} />}
                    {t.request === 'incoming' && <span className="dm__dot" aria-label="새 요청" />}
                  </button>
                </li>
              ))}
              {/* 목록 끝 표시: 보이면 다음 페이지를 받는다 (위 IntersectionObserver). 거르기·찾기와 상관없이 늘 맨 아래 */}
              {nextCursor && <li ref={sentinel} className="muted dm__listempty" aria-hidden="true">…</li>}
              {threads.data && list.length === 0 && !nextCursor && (
                <li className="muted dm__listempty">{folder === 'req' ? '받은 쪽지 요청이 없어요.' : needle ? '찾는 대화가 없어요.' : '아직 대화가 없어요.'}</li>
              )}
            </ul>
            {threads.error && <ErrorLine text={threads.error} />}
          </aside>
          <section className="dm__main" aria-label="대화">
            {/* 좁은 화면은 목록과 대화를 번갈아 보여 준다: 대화에서 목록으로 돌아가는 단추 */}
            {pick && (
              <button type="button" className="text-btn dm__back" onClick={() => setPick(null)}>
                <Icon d={I.chevronLeft} />
                목록
              </button>
            )}
            {openError && <ErrorLine text={openError} />}
            {pick === FRIENDS ? (
              <Friends onMessage={messageFriend} />
            ) : pick === ADMIN ? (
              <OpsThread />
            ) : pick === NEW ? (
              <NewMessage onOpen={(id) => (setFolder('dm'), setPick(id), threads.reload())} />
            ) : pick ? (
              <Conversation key={pick} id={pick} thread={current} presence={current ? presence[current.with.userId] : undefined} onChange={threads.reload} onUnread={setUnread} onLeave={() => setPick(null)} />
            ) : (
              <div className="dm__welcome">
                <span className="dm__welcomeicon" aria-hidden="true">
                  <Icon d={I.message} />
                </span>
                <h2>어떤 이야기를 나눌까요?</h2>
                <p className="muted">함께 일하는 사람과 편하게 이야기해요. 왼쪽에서 대화를 고르거나 '새 쪽지'로 UID에 보내 보세요.</p>
              </div>
            )}
          </section>
        </div>
      </Dialog>
    </>
  );
}

/** '새 쪽지': UID를 적으면 그 사람을 미리 보여 주고(이 사람이 맞는지), 아래에는 함께 일하는 사람을 바로 고르게 */
function NewMessage({ onOpen }: { onOpen: (threadId: string) => void }) {
  const [text, setText] = useState('');
  const uid = uidOf(text);
  const act = useAction();
  // 9자리가 다 차면 찾는다 (BE GET /users/by-uid: 이름·사진만, 이메일 없음). 한 자리만 틀려도 엉뚱한 사람이므로 찾은 사람에게만 연다
  const found = useLoad(
    () =>
      uid
        ? api.get<UidPerson>(`/users/by-uid/${uid}`).catch((e) => {
            if (e instanceof ApiError && e.status === 404) return null;
            throw e;
          })
        : Promise.resolve(null),
    [uid ?? ''],
  );
  const person = uid && !found.loading && found.data?.uid === uid ? found.data : null;
  const contacts = useLoad(() => api.get<Person[]>('/me/messages/contacts'), []);
  const needle = !uid ? text.trim().toLowerCase() : '';
  const mates = (contacts.data ?? []).filter((p) => !needle || `${p.name} ${p.where.join(' ')}`.toLowerCase().includes(needle));
  // act.run은 성공 여부만 돌려준다: 받은 값은 안에서 바로 쓴다
  const start = (body: { uid?: string; userId?: string }) =>
    void act.run(async () => {
      const r = await api.post<{ threadId: string }>('/me/messages/threads', body);
      onOpen(r.threadId);
    });
  return (
    <div className="dm__new">
      <header className="dm__head">
        <b>새 쪽지</b>
      </header>
      <label className="dm__to">
        <span className="dm__tolabel">받는 사람</span>
        <input className="input" autoFocus inputMode="numeric" placeholder="UID 9자리 또는 이름" aria-label="받는 사람 UID 또는 이름" value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      {uid && (
        <div className="dm__preview" aria-live="polite">
          {found.loading ? (
            <span className="muted">찾는 중…</span>
          ) : person ? (
            <>
              <Avatar name={person.displayName} src={person.avatar} size={44} person={person.userId} />
              <span className="dm__tmain">
                <b>{person.displayName}</b>
                <span className="muted">UID {showUid(person.uid)}</span>
              </span>
              <button type="button" className="btn btn--small" disabled={act.busy} onClick={() => start({ uid: person.uid })}>
                <Icon d={I.message} />
                쪽지 쓰기
              </button>
            </>
          ) : (
            <span className="muted">이 UID의 사람을 찾을 수 없어요. 숫자를 다시 확인해 주세요.</span>
          )}
        </div>
      )}
      {act.error && <ErrorLine text={act.error} />}
      {!uid && (
        <>
          <p className="dm__section">함께 일하는 사람</p>
          <ul className="dm__threads" role="list">
            {mates.map((p) => (
              <li key={p.userId}>
                <button type="button" className="dm__thread" disabled={act.busy} onClick={() => start({ userId: p.userId })}>
                  <Avatar name={p.name} src={p.avatar} size={32} person={p.userId} />
                  <span className="dm__tmain">
                    <b>{p.name}</b>
                    <span className="muted">{p.where.join(' · ')}</span>
                  </span>
                </button>
              </li>
            ))}
            {contacts.data && mates.length === 0 && <li className="muted dm__listempty">{needle ? '찾는 사람이 없어요. UID로 찾아보세요.' : '같은 작업실·프로젝트 사람이 없어요. UID로 보내 보세요.'}</li>}
          </ul>
        </>
      )}
    </div>
  );
}

/** 운영팀 쪽지 (관리자 → 나). 알림 'admin.message'를 모아 읽기만 */
function OpsThread() {
  const notes = useLoad(() => api.list<AdminNote>('/me/notifications?page=1&size=50&type=admin.message'), []);
  useEffect(() => {
    const ids = (notes.data?.data ?? []).filter((n) => !n.readAt).map((n) => n.id);
    if (ids.length) void api.post('/me/notifications/read', { ids }).catch(() => undefined);
  }, [notes.data]);
  return (
    <>
      <header className="dm__head">
        <span className="dm__ops" aria-hidden="true">
          <Icon d={I.shield} />
        </span>
        <span className="dm__who">
          <b>운영팀</b>
          <span className="muted">답장할 수 없는 안내예요. 문의는 도움말의 연락처로 보내 주세요.</span>
        </span>
      </header>
      <ol className="dm__msgs">
        {(notes.data?.data ?? []).slice().reverse().map((n) => (
          <li key={n.id} className="dm__msg is-head">
            <span className="dm__ops dm__msgavatar" aria-hidden="true">
              <Icon d={I.shield} />
            </span>
            <div className="dm__body">
              <div className="dm__meta">
                <b>운영팀</b>
                <time>{`${dayLabel(dayKey(n.createdAt))} ${clock(n.createdAt)}`}</time>
              </div>
              {n.payload?.title && <b>{n.payload.title}</b>}
              <p className="dm__text">{n.payload?.body}</p>
            </div>
          </li>
        ))}
        {notes.data && notes.data.data.length === 0 && <li className="muted dm__listempty">운영팀 쪽지가 없어요.</li>}
      </ol>
    </>
  );
}

/** 한 사람과의 대화 */
function Conversation({ id, thread, presence, onChange, onUnread, onLeave }: { id: string; thread?: Thread; presence?: PresenceView; onChange: () => void; onUnread: (n: number) => void; onLeave: () => void }) {
  const [items, setItems] = useState<Msg[]>([]);
  const [more, setMore] = useState(false);
  const [text, setText] = useState('');
  const [report, setReport] = useState<Msg | null>(null);
  // 처음 열 때 안 읽은 첫 쪽지 (그 앞에 '새 쪽지' 구분선). 읽음 처리 뒤에도 이번에 보는 동안은 구분선을 남긴다
  const [firstUnread, setFirstUnread] = useState<string | null>(null);
  const act = useAction();
  const end = useRef<HTMLLIElement>(null);
  const unreadAtOpen = useRef(thread?.unread ?? 0);
  const historyLoaded = useRef(false);
  const history = useAction();
  const load = (before?: string) =>
    api.get<{ items: Msg[]; more: boolean }>(`/me/messages/threads/${id}${before ? `?before=${before}` : ''}`).then((r) => {
      setItems((old) => mergeMessages(old, r.items));
      if (before) historyLoaded.current = true;
      if (before || !historyLoaded.current) setMore(r.more);
      if (!before) {
        const theirs = r.items.filter((m) => !m.mine);
        const n = unreadAtOpen.current;
        if (n > 0 && theirs.length >= n) setFirstUnread((cur) => cur ?? theirs[theirs.length - n].id);
        unreadAtOpen.current = 0;
        requestAnimationFrame(() => end.current?.scrollIntoView({ block: 'end' }));
        void api.post<{ unreadThreads: number }>(`/me/messages/threads/${id}/read`).then((x) => (onUnread(x.unreadThreads), onChange()), () => undefined);
      }
    });
  useEffect(() => {
    void load().catch((e: unknown) => act.setError(e instanceof Error ? e.message : '쪽지를 불러오지 못했어요.'));
    // 이 대화에 새 쪽지·지움 신호가 오면 다시 읽는다
    return onRealtime('dm', (d) => d.threadId === id && void load().catch(() => undefined));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 대화(id)가 바뀔 때만 (Conversation은 key={id}로 새로 그려진다)
  }, [id]);
  const length = dmLength(text);
  const tooLong = length > DM_MAX;
  const send = () => {
    const sent = text;
    const t = sent.trim();
    if (!t || tooLong || act.busy) return;
    void act.run(async () => {
      const m = await api.post<Msg>(`/me/messages/threads/${id}`, { text: t });
      setItems((old) => mergeMessages(old, [m]));
      setText((current) => afterSendDraft(current, sent));
      onChange();
      requestAnimationFrame(() => end.current?.scrollIntoView({ block: 'end' }));
    });
  };
  const remove = (m: Msg) =>
    void act.run(() => api.del(`/me/messages/${m.id}`)).then((ok) => ok && setItems((old) => old.map((x) => (x.id === m.id ? { ...x, text: null, state: 'deleted' } : x))));
  const block = () =>
    thread &&
    void act.run(() => api.post('/me/messages/blocks', { userId: thread.with.userId })).then((ok) => ok && (onChange(), onLeave()));
  const accept = () => void act.run(() => api.post(`/me/messages/threads/${id}/accept`)).then((ok) => ok && onChange());
  const decline = () => void act.run(() => api.post(`/me/messages/threads/${id}/decline`)).then((ok) => ok && (onChange(), onLeave()));
  const who = thread?.with;
  const request = thread?.request ?? null;
  // 보낸 요청은 받아 주기 전에 1개만 (서버가 다시 막는다). 이미 보냈으면 입력칸 대신 안내
  const waiting = request === 'outgoing' && items.some((m) => m.mine);
  const firstTheirs = items.find((m) => !m.mine && m.state === 'ok');
  const headMenu: MenuItem[] = who && !who.withdrawn ? [{ label: '차단', icon: I.close, danger: true, onSelect: block }] : [];
  return (
    <>
      <header className="dm__head">
        {who && <Avatar name={who.name} src={who.avatar} size={40} presence={presence} person={who.userId} />}
        <span className="dm__who">
          <b>{who?.name ?? '대화'}</b>
          {/* 슬랙처럼 이름 아래 상태 글 (있을 때만) */}
          {presence?.status && <span className="dm__status">{statusLine(presence.status)}</span>}
          <span className="muted">
            {who?.uid && `UID ${showUid(who.uid)}`}
            {who?.where.length ? ` · ${who.where.join(' · ')}` : ''}
          </span>
        </span>
        {headMenu.length > 0 && <Menu label="대화 메뉴" items={headMenu} />}
      </header>
      {request === 'incoming' && (
        <div className="dm__request" role="region" aria-label="쪽지 요청">
          <p>
            <b>{who?.name}</b>님이 쪽지 요청을 보냈어요. 함께 일하는 사이가 아니에요. 수락하면 서로 쪽지를 주고받을 수 있어요.
          </p>
          <div className="actions actions--start">
            <button type="button" className="btn btn--small" disabled={act.busy} onClick={accept}>
              <Icon d={I.check} />
              수락
            </button>
            <button type="button" className="btn btn--quiet btn--small" disabled={act.busy} onClick={decline}>
              거절
            </button>
            <button type="button" className="btn btn--quiet btn--small" disabled={act.busy} onClick={block}>
              차단
            </button>
            {firstTheirs && (
              <button type="button" className="btn btn--quiet btn--small" disabled={act.busy} onClick={() => setReport(firstTheirs)}>
                <Icon d={I.flag} />
                신고
              </button>
            )}
          </div>
        </div>
      )}
      <ol className="dm__msgs" aria-live="polite">
        {more && (
          <li className="dm__more">
            <button type="button" className="text-btn" disabled={history.busy} onClick={() => void history.run(() => load(items[0]?.id))}>
              이전 쪽지 더 보기
            </button>
          </li>
        )}
        {items.length === 0 && who && (
          <li className="dm__start">
            <Avatar name={who.name} src={who.avatar} size={56} person={who.userId} />
            <b>{who.name}</b>
            <span className="muted">{request === 'outgoing' ? '쪽지 요청으로 가요. 상대가 받아 주면 계속 이야기할 수 있어요.' : '첫 쪽지를 보내 보세요.'}</span>
          </li>
        )}
        {layoutMessages(items, firstUnread).map((row, i) => {
          if (row.kind === 'day')
            return (
              <li key={`d${row.key}`} className="dm__sep" role="separator">
                <span>{dayLabel(row.key)}</span>
              </li>
            );
          if (row.kind === 'new')
            return (
              <li key={`n${i}`} className="dm__sep dm__sep--new" role="separator">
                <span>새 쪽지</span>
              </li>
            );
          const m = row.msg;
          const sender = m.mine ? '나' : (who?.name ?? '상대');
          const menu: MenuItem[] =
            m.state !== 'ok'
              ? []
              : m.mine
                ? [{ label: '지우기', icon: I.trash, danger: true, onSelect: () => remove(m) }]
                : [{ label: '신고', icon: I.flag, danger: true, onSelect: () => setReport(m) }];
          return (
            <li key={m.id} className={`dm__msg${row.head ? ' is-head' : ''}${m.mine ? ' is-mine' : ''}`}>
              {row.head ? (
                m.mine ? (
                  <span className="dm__msgavatar dm__me" aria-hidden="true">
                    나
                  </span>
                ) : (
                  <Avatar name={sender} src={who?.avatar} size={40} person={who?.userId} />
                )
              ) : (
                <time className="dm__hovertime" aria-hidden="true">
                  {clock(m.at)}
                </time>
              )}
              <div className="dm__body">
                {row.head && (
                  <div className="dm__meta">
                    <b>{sender}</b>
                    <time>{clock(m.at)}</time>
                  </div>
                )}
                <p className={`dm__text${m.state !== 'ok' ? ' is-gone' : ''}`}>
                  {m.state === 'deleted' ? '삭제된 쪽지예요' : m.state === 'hidden' ? '운영팀이 숨긴 쪽지예요' : m.text}
                </p>
              </div>
              {menu.length > 0 && (
                <span className="dm__acts">
                  <Menu label="쪽지 메뉴" tip={false} items={menu} />
                </span>
              )}
            </li>
          );
        })}
        <li ref={end} aria-hidden="true" />
      </ol>
      {act.error && <ErrorLine text={act.error} />}
      {history.error && <ErrorLine text={history.error} />}
      {who?.withdrawn ? (
        <p className="muted dm__foot">탈퇴한 사람에게는 쪽지를 보낼 수 없어요.</p>
      ) : waiting ? (
        <p className="muted dm__foot">쪽지 요청을 보냈어요. 상대가 받아 주면 더 보낼 수 있어요.</p>
      ) : (
        <div className="dm__composer">
          <textarea
            className="input"
            rows={1}
            maxLength={DM_MAX * 2}
            placeholder={who ? `${who.name}님에게 쪽지 보내기` : '쪽지 쓰기'}
            aria-label="쪽지 쓰기"
            aria-describedby="dm-hint"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (isSendEnter(e.key, e.shiftKey, e.nativeEvent.isComposing)) {
                e.preventDefault();
                send();
              }
            }}
          />
          <IconButton icon={I.send} label="보내기" disabled={!text.trim() || tooLong || act.busy} onClick={send} />
          <span id="dm-hint" className="dm__hint">
            Enter로 보내기 · Shift+Enter로 줄바꿈
            {/* 글자 수는 한도에 가까워질 때만 (늘 보이면 시끄럽다) */}
            {length > DM_MAX * 0.9 && <span className={tooLong ? 'dm__count is-over' : 'dm__count'}>{`${length.toLocaleString('ko-KR')} / ${DM_MAX.toLocaleString('ko-KR')}자`}</span>}
          </span>
        </div>
      )}
      <ReportDialog msg={report} onClose={() => setReport(null)} onDone={onChange} />
    </>
  );
}

/** 받은 쪽지 신고: 사유 고르기 + 메모 + (선택) 막기 */
function ReportDialog({ msg, onClose, onDone }: { msg: Msg | null; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState<ReportReason>('SPAM');
  const [memo, setMemo] = useState('');
  const [block, setBlock] = useState(true);
  const [done, setDone] = useState(false);
  const act = useAction();
  const close = () => (setDone(false), setMemo(''), onClose());
  return (
    <Dialog open={!!msg} title="쪽지 신고" onClose={close}>
      {done ? (
        <div className="stack-sm">
          <p>신고했어요. 운영팀이 확인할게요.</p>
          {block && <p className="muted">이 사람을 차단했어요. 이제 서로 쪽지를 보낼 수 없어요.</p>}
        </div>
      ) : (
        <form
          className="stack-sm"
          onSubmit={(e) => {
            e.preventDefault();
            if (!msg) return;
            void act
              .run(() => api.post(`/me/messages/${msg.id}/report`, { reason, memo: memo.trim() || undefined, block }))
              .then((ok) => ok && (setDone(true), onDone()));
          }}
        >
          {msg?.text && <blockquote className="dm__quote">{msg.text}</blockquote>}
          <div className="dm__reasons" role="radiogroup" aria-label="신고 사유">
            {REPORT_REASONS.map(([k, label]) => (
              <label key={k} className={`dm__reason${reason === k ? ' is-on' : ''}`}>
                <input type="radio" name="dm-reason" className="visually-hidden" checked={reason === k} onChange={() => setReason(k)} />
                {label}
              </label>
            ))}
          </div>
          <textarea className="input" rows={3} maxLength={500} placeholder="더 알려 줄 내용 (선택)" aria-label="신고 메모" value={memo} onChange={(e) => setMemo(e.target.value)} />
          <label className="check">
            <input type="checkbox" checked={block} onChange={(e) => setBlock(e.target.checked)} />이 사람 차단
          </label>
          {act.error && <ErrorLine text={act.error} />}
          <div className="actions">
            <button type="submit" className="btn btn--danger" disabled={act.busy}>
              <Icon d={I.flag} />
              신고하기
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
