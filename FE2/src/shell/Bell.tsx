// 알림 벨: 나와 관계된 소식(시안 승인·의견·납품 등)을 앱 안에서 모아 본다 (API 문서 "앱 안 알림·실시간 신호").
// 사이드바 아래 도구 줄(좁은 화면은 위 얇은 막대)에 하나씩만 둔다: 화면마다 입구는 한 곳.
import { dndOn, useMyPresence } from '../core/presence';
import { useEffect, useRef, useState } from 'react';
import { api, type Me, type Meta } from '../core/api';
import { day } from '../core/labels';
import { openDm } from '../core/dm';
import { splitPlace, tabOfNotification } from '../core/notifyTabs';
import { onRealtime } from '../core/realtime';
import { go, settingsUrl } from '../core/router';
import { Avatar, ErrorLine, I, Icon, IconButton, useAction, useLoad } from '../core/ui';
import { sentence } from '../domains/projects/logSay';
import { useShortcut } from './Shortcuts';
import { ariaKeys } from '../core/shortcuts';

type Note = {
  id: string;
  type: string;
  actor: { userId: string; name: string; avatar: string | null } | null;
  project: { id: string; title: string } | null;
  workspace: { id: string; name: string } | null;
  payload: Record<string, unknown> | null;
  readAt: string | null;
  createdAt: string;
};

/** "방금", "5분 전", "3시간 전", "2일 전", 그보다 오래면 날짜 */
function ago(iso: string) {
  const min = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  if (min < 24 * 60) return `${Math.floor(min / 60)}시간 전`;
  if (min < 7 * 24 * 60) return `${Math.floor(min / 1440)}일 전`;
  return day(iso);
}

/**
 * 알림을 누르면 갈 곳. 프로젝트 소식은 그 일이 일어난 탭(시안·납품·브리프·사람·자료·견적)으로.
 * 초대 알림은 "내가 받은 초대"와 "팀이 보낸 초대"를 가른다. 받는 사람(BE notification.service.ts invitee)은 아직 참여자가 아니라
 * 프로젝트를 열면 403·404만 보므로 받은 초대 칸으로, 팀원은 프로젝트 사람 탭이나 작업실 멤버 칸(보낸 초대가 있는 곳)으로 보낸다.
 * 받는 사람인지는 활동 기록의 받는 사람 칸(BE invitation.model.ts inviteePayload: uid 또는 email)이 나인지로 안다.
 */
function target(n: Note, me: Me): string | null {
  const p = n.payload ?? {};
  const t = n.type;
  const toMe = t === 'invitation.created' && (p.uid === me.uid || (typeof p.email === 'string' && p.email.toLowerCase() === me.email.toLowerCase()));
  if (toMe) return settingsUrl('inbox');
  // 요금제·결제 안내는 작업실 설정 '요금제와 결제'로 (같은 shortcut: 지금 고른 작업실의 설정창이 열린다)
  if (t.startsWith('billing.')) return settingsUrl('billing');
  // 프로젝트 없는 작업실 소식(작업실 초대, 내 역할 바뀜·대표 넘김)은 멤버 칸으로: 역할과 보낸 초대가 거기 보인다.
  // shortcut: 설정창은 지금 고른 작업실을 보인다. 알림의 작업실이 다르면 그 작업실로 바꿔 주지 않는다 (Bell에 작업실 고르기가 없다). 여러 작업실을 오가는 사람이 늘면 onPick을 넘긴다
  if (!n.project) return n.workspace ? settingsUrl('members') : null;
  // 어느 탭(설정 탭이면 어느 칸)인지는 사이드바 빨간 표시와 같은 규칙 하나로 정한다 (core/notifyTabs.ts)
  const place = tabOfNotification(t);
  const { tab, section } = place ? splitPlace(place) : { tab: null, section: null };
  const q = new URLSearchParams();
  if (tab) q.set('tab', tab);
  if (section) q.set('section', section);
  if (tab === 'drafts' && typeof p.draftId === 'string') q.set('draft', p.draftId);
  if (tab === 'deliveries' && typeof p.deliveryId === 'string') q.set('delivery', p.deliveryId);
  const s = q.toString();
  return `/projects/${n.project.id}${s ? `?${s}` : ''}`;
}

/**
 * 알림 목록·안 읽은 수와 실시간 신호. SideNav가 한 번만 부르고 벨에 넘긴다.
 * 왜 벨 밖에: 창 너비가 60rem을 넘나들면 벨이 다른 자리(위 막대 ↔ 아래 도구 줄)에 새로 그려진다. 벨 안에 두면 그때마다 처음부터 다시 받았다.
 * 주소는 홈의 '내 차례'·'최근 알림'과 같은 크기(NOTE_SIZE)로 맞춘다: 홈을 여는 순간 둘이 함께 부르면 api.ts가 한 요청으로 합친다
 */
/** 홈 '최근 알림'과 벨이 같은 주소(크기)로 불러 api.ts가 한 요청으로 합치게 한다 */
export const NOTE_SIZE = 50;

export function useBell() {
  const [unread, setRawUnread] = useState(0);
  // 숫자를 마지막으로 정한 때(번호). '모두 읽음' 응답·실시간 신호가 숫자를 정하면 올린다.
  // 그보다 먼저 보낸 목록 요청의 응답이 늦게 와도 숫자를 되돌리지 않게 한다 (#9-1 — 모두 읽음 뒤 배지가 5로 되살아났다)
  const stamp = useRef(0);
  const setUnread = (n: number) => {
    stamp.current++;
    setRawUnread(n);
  };
  // 벨을 한 번도 열지 않았으면 안 읽은 수(meta.unread)만 받는다: size=1 (#6-2). 앱을 켤 때마다 작성자 그림까지 든 알림 50건을
  // 받았지만, 닫힌 벨에 필요한 건 숫자뿐이었다. 처음 열 때(open effect의 reload) 목록 전체를 받는다
  // full이 바뀌면 useLoad가 대상이 바뀐 것으로 보아, 1건짜리 목록을 잠깐 보이지 않고 불러오는 중으로 그린다
  const [full, setFull] = useState(false);
  const list = useLoad(() => {
    const asked = stamp.current;
    return api.list<Note>(`/me/notifications?page=1&size=${full ? NOTE_SIZE : 1}`).then((r) => {
      if (asked === stamp.current) setRawUnread((r.meta as Meta & { unread?: number })?.unread ?? 0);
      return r.data;
    });
  }, [full]);
  // 새 알림: 숫자는 신호에 실린 값으로 바로, 목록은 열려 있을 때만 다시 읽는다(벨의 open 참고). 연결 직후(ready)에도 숫자를 맞춘다 (끊긴 사이 온 알림)
  const openRef = useRef(false);
  useEffect(() => {
    const offs = [
      onRealtime('ready', (d) => setUnread(d.unread)),
      onRealtime('notification', (d) => {
        setUnread(d.unread);
        if (openRef.current) list.reload();
      }),
    ];
    return () => offs.forEach((off) => off());
  // eslint-disable-next-line react-hooks/exhaustive-deps -- list는 매 렌더 새 객체라 reload 함수에만 묶는다
  }, [list.reload]);
  return { list, unread, setUnread, openRef, full, setFull };
}

function Bell({ me, bell, up = false }: { me: Me; bell: ReturnType<typeof useBell>; up?: boolean }) {
  const { list, unread, setUnread, openRef, full, setFull } = bell;
  const dnd = dndOn(useMyPresence().me?.dndUntil ?? null);
  const [open, setOpen] = useState(false);
  useShortcut('notifications', () => setOpen(true)); // Ctrl+Shift+N · g n (core/shortcuts.ts)
  // 닫힌 동안에는 목록을 다시 받지 않는다: 열 때마다 새로 읽으니(아래 open effect) 신호·읽음마다 받으면 보이지도 않는 목록을 헛받는다
  // eslint-disable-next-line react-hooks/refs -- 신호 처리기가 지금 열렸는지 읽게 렌더마다 적어 둔다
  openRef.current = open;
  // 열린 채로 폭이 바뀌어 이 벨이 사라지면 openRef가 true로 남아, 닫힌 새 벨에서도 신호마다 목록을 헛받는다. 사라질 때 닫힘으로 돌린다
  useEffect(() => () => void (openRef.current = false), [openRef]);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const act = useAction();
  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    // 처음 열면 목록 전체로 바꾼다(대상이 바뀌어 useLoad가 새로 받는다). 그 뒤로는 열 때마다 최신으로 (신호를 놓쳤을 수 있다)
    if (!full) setFull(true);
    else list.reload();
    // 꺼진 단추(안 읽은 게 없을 때의 '모두 읽음')는 focus()가 먹지 않아, 켜진 첫 단추로 (없으면 패널 자체로)
    const q = (s: string) => wrap.current?.querySelector<HTMLElement>(s);
    (q('.bell__panel button:not(:disabled)') ?? q('.bell__panel'))?.focus();
    const onDown = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    addEventListener('pointerdown', onDown);
    return () => removeEventListener('pointerdown', onDown);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 열 때만 목록을 다시 읽고 포커스를 옮긴다 (list는 매 렌더 새 객체)
  }, [open]);

  const read = (ids?: string[]) =>
    act.run(async () => {
      const r = await api.post<{ unread: number }>('/me/notifications/read', ids ? { ids } : {});
      setUnread(r.unread);
      if (openRef.current) list.reload();
    });
  // 지우기: 하나(줄 오른쪽 X) 또는 읽은 것 모두. 남은 안 읽은 수는 응답 값으로 바로 맞춘다 (다른 탭은 서버 신호로)
  const remove = (id?: string) =>
    act.run(async () => {
      const r = id
        ? ((await api.del(`/me/notifications/${id}`)) as unknown as { unread: number }) // api.del은 본문 타입을 받지 않는다 (응답은 { unread, deleted })
        : await api.post<{ unread: number }>('/me/notifications/clear-read');
      setUnread(r.unread);
      list.reload();
    });
  const pick = (n: Note) => {
    if (!n.readAt) void read([n.id]);
    // 쪽지 알림은 화면을 옮기지 않고 쪽지 창에서 그 대화를 연다
    if (n.type === 'dm.received' && typeof n.payload?.threadId === 'string') {
      close(false);
      openDm({ threadId: n.payload.threadId });
      return;
    }
    const to = target(n, me);
    close(!to);
    if (to) go(to);
  };

  const notes = list.data ?? [];
  const label = `알림${unread ? `, 안 읽은 알림 ${unread}개` : ''}`;
  return (
    <div
      className={`bell${up ? ' bell--up' : ''}`}
      ref={wrap}
      // Esc는 벨 단추와 패널 모두에서 받는다: 패널에만 두면 초점이 단추에 남았을 때 닫히지 않는다
      onKeyDown={(e) => {
        if (!open || e.key !== 'Escape') return;
        e.stopPropagation(); // 서랍·설정창까지 닫지 않게
        close();
      }}
    >
      <button ref={btn} type="button" className="icon-btn bell__btn" aria-label={label} data-tip="알림" aria-keyshortcuts={ariaKeys('notifications')} aria-expanded={open} aria-controls="bell-panel" onClick={() => (open ? close() : setOpen(true))}>
        <Icon d={I.bell} />
        {/* 알림 일시 중지(슬랙 DND) 중에는 숫자 대신 🔕만: 알림은 그대로 쌓이고, 벨을 열면 보인다 */}
        {dnd ? (
          <span className="bell__dnd" aria-hidden="true">
            🔕
          </span>
        ) : (
          unread > 0 && (
            <span className="count-badge shell-count" aria-hidden="true">
              {unread > 99 ? '99+' : unread}
            </span>
          )
        )}
      </button>
      {open && (
        <section id="bell-panel" className="bell__panel" aria-label="알림" tabIndex={-1}>
          <div className="bell__head">
            <h2 className="bell__title">알림</h2>
            <span className="bell__actions">
              {/* 패널 머리가 좁아 글자를 짧게: '읽기' = 모두 읽음, '지우기' = 읽은 알림 지우기 (title로 전체 뜻을 보인다) */}
              <button type="button" className="btn btn--quiet btn--small" title="모두 읽음으로 표시" aria-label="모두 읽음으로 표시" disabled={!unread || act.busy} onClick={() => void read()}>
                <Icon d={I.check} />
                <span className="bell__btn-text">읽기</span>
              </button>
              <button type="button" className="btn btn--quiet btn--small" title="읽은 알림 지우기" aria-label="읽은 알림 지우기" disabled={act.busy || !notes.some((n) => n.readAt)} onClick={() => void remove()}>
                <Icon d={I.trash} />
                <span className="bell__btn-text">지우기</span>
              </button>
            </span>
          </div>
          {act.error && <ErrorLine text={act.error} />}
          {list.error && !list.data ? (
            <div className="notice notice--error" role="alert">
              <p>{list.error}</p>
              <button type="button" className="btn btn--quiet" onClick={list.reload}>
                <Icon d={I.refresh} />
                다시 불러오기
              </button>
            </div>
          ) : !list.data ? (
            <p className="muted bell__empty">불러오는 중…</p>
          ) : notes.length === 0 ? (
            <p className="muted bell__empty">아직 알림이 없어요.</p>
          ) : (
            <ul className="bell__list">
              {notes.map((n) => (
                <li key={n.id} className="bell__row">
                  <button type="button" className={`bell__item${n.readAt ? '' : ' is-unread'}`} onClick={() => pick(n)}>
                    <Avatar name={n.actor?.name ?? 'Scenarié'} src={n.actor?.avatar} size={28} person={n.actor?.userId} />
                    <span className="bell__text">
                      <span className="bell__say">{sentence({ id: n.id, action: n.type, actor: n.actor, payload: n.payload, createdAt: n.createdAt })}</span>
                      <span className="bell__meta">
                        {[n.project?.title ?? n.workspace?.name, ago(n.createdAt)].filter(Boolean).join(' · ')}
                        {!n.readAt && <span className="visually-hidden">, 안 읽음</span>}
                      </span>
                    </span>
                    {!n.readAt && <span className="bell__dot" aria-hidden="true" />}
                  </button>
                  {/* 알림 지우기: 줄에 마우스를 올리거나 초점이 오면 보인다 (터치 화면은 늘 보인다, app.css bell__del) */}
                  <IconButton icon={I.close} label="이 알림 지우기" className="bell__del" disabled={act.busy} onClick={() => void remove(n.id)} />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

export default Bell;
