// 친구 (디스코드처럼, BE friends.controller.ts): 쪽지 창(shell/Messages.tsx) 오른쪽에 뜨는 '친구' 화면.
// [전체 · 접속 중 · 받은 요청 · 보낸 요청 · 차단] 칸 + 위쪽 'UID로 친구 추가'(누구인지 미리 보고 보낸다).
// 줄: 사진(접속 상태 점) · 이름 · UID · 상태 글 + 쪽지 보내기 / ⋯(친구 삭제·차단). 받은 요청은 수락·거절, 보낸 요청은 취소, 차단은 차단 풀기.
// 친구끼리는 같이 일하지 않아도 쪽지가 '요청' 칸을 거치지 않는다 (BE message.service.ts sharesContext)
import { useEffect, useState } from 'react';
import { api, ApiError } from '../core/api';
import { uidOf } from '../core/dm';
import { showUid, type UidPerson } from '../core/invite';
import { presenceLabel, statusLine, usePresence } from '../core/presence';
import { onRealtime } from '../core/realtime';
import { Avatar, ErrorLine, I, Icon, IconButton, Menu, useAction, useLoad, type MenuItem } from '../core/ui';

type FriendPerson = { userId: string; uid: string; name: string; avatar: string | null; since: string };
type FriendList = { friends: FriendPerson[]; incoming: FriendPerson[]; outgoing: FriendPerson[] };
type Blocked = { userId: string; uid: string; name: string; avatar: string | null };
type Tab = 'all' | 'online' | 'incoming' | 'outgoing' | 'blocked';

/** 친구 목록 (쪽지 창 왼쪽 '친구' 줄의 받은 요청 수에도 쓴다). 'friend' 신호가 오면 다시 읽는다 */
export function useFriends() {
  const list = useLoad(() => api.get<FriendList>('/me/friends'), []);
  useEffect(() => onRealtime('friend', () => list.reload()), [list.reload]); // eslint-disable-line react-hooks/exhaustive-deps -- reload에만 묶는다
  return list;
}

export default function Friends({ onMessage }: { onMessage: (userId: string) => void }) {
  const list = useFriends();
  const blocks = useLoad(() => api.get<Blocked[]>('/me/messages/blocks'), []);
  const [tab, setTab] = useState<Tab>('all');
  const data = list.data ?? { friends: [], incoming: [], outgoing: [] };
  const presence = usePresence(data.friends.map((f) => f.userId));
  const act = useAction();
  const reload = () => (list.reload(), blocks.reload());
  const call = (fn: () => Promise<unknown>) => void act.run(fn).then((ok) => ok && reload());

  const online = data.friends.filter((f) => presence[f.userId] && presence[f.userId].state !== 'offline');
  const tabs: [Tab, string, number | null][] = [
    ['all', '전체', data.friends.length],
    ['online', '접속 중', online.length],
    ['incoming', '받은 요청', data.incoming.length],
    ['outgoing', '보낸 요청', data.outgoing.length],
    ['blocked', '차단', blocks.data?.length ?? null],
  ];
  const rows = tab === 'all' ? data.friends : tab === 'online' ? online : tab === 'incoming' ? data.incoming : tab === 'outgoing' ? data.outgoing : [];
  const empty: Record<Tab, string> = {
    all: '아직 친구가 없어요. 위에서 UID로 친구를 추가해 보세요.',
    online: '지금 접속한 친구가 없어요.',
    incoming: '받은 친구 요청이 없어요.',
    outgoing: '보낸 친구 요청이 없어요.',
    blocked: '차단한 사람이 없어요.',
  };

  return (
    <div className="friends">
      <header className="dm__head">
        <span className="dm__ops" aria-hidden="true">
          <Icon d={I.users} />
        </span>
        <span className="dm__who">
          <b>친구</b>
          <span className="muted">친구끼리는 쪽지 요청 없이 바로 이야기하고, 서로 접속 상태가 보여요.</span>
        </span>
      </header>
      <AddFriend onDone={reload} />
      {/* 내용만 거르는 단추 묶음이라 tab 역할 대신 눌림(aria-pressed) 토글로 알린다: tab이라 해 놓고 방향키·패널 연결이 없으면 화면 읽기 사용자가 헤맨다 */}
      <div className="friends__tabs" role="group" aria-label="친구 칸">
        {tabs.map(([k, label, n]) => (
          <button key={k} type="button" aria-pressed={tab === k} className="dm__folder" onClick={() => setTab(k)}>
            {label}
            {n !== null && n > 0 && <span className={k === 'incoming' ? 'count-badge' : 'friends__n'}>{n}</span>}
          </button>
        ))}
      </div>
      {act.error && <ErrorLine text={act.error} />}
      {(list.error || blocks.error) && <ErrorLine text={list.error || blocks.error || ''} />}
      <ul className="dm__threads friends__list" role="list">
        {tab === 'blocked'
          ? (blocks.data ?? []).map((b) => (
              <li key={b.userId} className="friend">
                <Avatar name={b.name} src={b.avatar} size={36} person={b.userId} />
                <span className="dm__tmain">
                  <b>{b.name}</b>
                  <span className="muted">UID {showUid(b.uid)}</span>
                </span>
                <button type="button" className="btn btn--quiet btn--small" disabled={act.busy} onClick={() => call(() => api.del(`/me/messages/blocks/${b.userId}`))}>
                  차단 풀기
                </button>
              </li>
            ))
          : rows.map((f) => {
              const p = presence[f.userId];
              const line = statusLine(p?.status ?? null);
              const menu: MenuItem[] = [
                { label: '친구 삭제', icon: I.close, onSelect: () => call(() => api.del(`/me/friends/${f.userId}`)) },
                {
                  label: '차단',
                  icon: I.close,
                  danger: true,
                  onSelect: () => call(() => api.post('/me/messages/blocks', { userId: f.userId })),
                },
              ];
              return (
                <li key={f.userId} className="friend">
                  <Avatar name={f.name} src={f.avatar} size={36} person={f.userId} presence={tab === 'all' || tab === 'online' ? p : undefined} />
                  <span className="dm__tmain">
                    <b>{f.name}</b>
                    <span className="muted">
                      {line || (tab === 'all' || tab === 'online' ? presenceLabel(p) || `UID ${showUid(f.uid)}` : `UID ${showUid(f.uid)}`)}
                    </span>
                  </span>
                  {tab === 'incoming' ? (
                    <span className="friend__acts">
                      <button type="button" className="btn btn--small" disabled={act.busy} onClick={() => call(() => api.post(`/me/friends/${f.userId}/accept`))}>
                        <Icon d={I.check} />
                        수락
                      </button>
                      <button type="button" className="btn btn--quiet btn--small" disabled={act.busy} onClick={() => call(() => api.del(`/me/friends/${f.userId}`))}>
                        거절
                      </button>
                    </span>
                  ) : tab === 'outgoing' ? (
                    <button type="button" className="btn btn--quiet btn--small" disabled={act.busy} onClick={() => call(() => api.del(`/me/friends/${f.userId}`))}>
                      요청 취소
                    </button>
                  ) : (
                    <span className="friend__acts">
                      <IconButton icon={I.message} label={`${f.name}에게 쪽지`} onClick={() => onMessage(f.userId)} />
                      <Menu label={`${f.name} 메뉴`} items={menu} />
                    </span>
                  )}
                </li>
              );
            })}
        {(tab === 'blocked' ? blocks.data && blocks.data.length === 0 : list.data && rows.length === 0) && (
          <li className="muted dm__listempty">{empty[tab]}</li>
        )}
      </ul>
    </div>
  );
}

/** UID로 친구 추가: 9자리를 다 적으면 누구인지 먼저 보여 주고, 그 사람에게만 요청을 보낸다 (한 자리만 틀려도 엉뚱한 사람이므로) */
function AddFriend({ onDone }: { onDone: () => void }) {
  const [text, setText] = useState('');
  const [sent, setSent] = useState('');
  const uid = uidOf(text);
  const act = useAction();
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
  const send = () =>
    person &&
    void act.run(async () => {
      const r = await api.post<{ status: 'friends' | 'pending' }>('/me/friends', { uid: person.uid });
      setSent(r.status === 'friends' ? `${person.displayName}님과 친구가 됐어요.` : `${person.displayName}님에게 친구 요청을 보냈어요.`);
      setText('');
      onDone();
    });
  return (
    <div className="friends__add">
      <label className="dm__to">
        <span className="dm__tolabel">친구 추가</span>
        <input
          className="input"
          inputMode="numeric"
          placeholder="UID 9자리"
          aria-label="친구 추가할 UID"
          value={text}
          onChange={(e) => (setText(e.target.value), setSent(''))}
        />
      </label>
      {uid && (
        <div className="dm__preview" aria-live="polite">
          {found.loading ? (
            <span className="muted">찾는 중…</span>
          ) : person ? (
            <>
              <Avatar name={person.displayName} src={person.avatar} size={40} person={person.userId} />
              <span className="dm__tmain">
                <b>{person.displayName}</b>
                <span className="muted">UID {showUid(person.uid)}</span>
              </span>
              <button type="button" className="btn btn--small" disabled={act.busy} onClick={send}>
                <Icon d={I.plus} />
                친구 요청
              </button>
            </>
          ) : (
            <span className="muted">이 UID의 사람을 찾을 수 없어요. 숫자를 다시 확인해 주세요.</span>
          )}
        </div>
      )}
      {sent && (
        <p className="friends__sent" role="status">
          {sent}
        </p>
      )}
      {act.error && <ErrorLine text={act.error} />}
    </div>
  );
}
