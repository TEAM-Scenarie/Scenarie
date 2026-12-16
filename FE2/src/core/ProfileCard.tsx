// 사람 카드 (디스코드의 프로필 팝업처럼). 화면 어디든 data-person="<userId>"가 붙은 이름·얼굴에
// 마우스를 올리거나(잠깐 머물면), 키보드로 오거나, 누르면 그 옆에 작은 카드가 뜬다.
// [왜 한 곳에서 위임으로] 이름·얼굴은 소식·기록·의견·쪽지·사람 목록 등 수십 군데에 있다. 곳곳에 카드 컴포넌트를 심으면
//   열고 닫는 규칙(머무는 시간, Esc, 스크롤)이 곳마다 어긋난다. 말풍선(core/tooltip.ts)처럼 document에 한 번만 귀를 달고,
//   카드 상자도 하나만 top layer(popover)에 띄운다 → 열린 dialog 위에도 뜨고 어떤 칸의 overflow에도 잘리지 않는다.
//   자리 계산도 말풍선과 같은 placeTip(tipPlace.ts)을 쓴다 (오른쪽 먼저, 모자라면 왼쪽·위·아래, 화면 밖으로 안 나감).
// [내용] BE GET /me/people/:userId/card (profile-card.service.ts). 볼 수 없는 사이면 404 → "프로필을 볼 수 없어요".
//   같은 사람을 다시 올릴 때 매번 묻지 않게 로그인 번호(session)별로 잠깐 기억한다 (친구 요청을 보내면 그 사람 것만 지운다)
// [관리자 화면] 관리자 앱은 이 층을 달지 않는다 (App.tsx에만 둔다)
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { api, session } from './api';
import { openDm } from './dm';
import { showUid } from './invite';
import { copyText } from './platform';
import { statusLine, type PresenceView } from './presenceRules';
import { Link } from './router';
import { placeTip } from './tipPlace';
import { uiZoom } from './uiScale';
import { Avatar, I, Icon, bandStyle } from './ui';

type Card = {
  userId: string;
  uid: string;
  name: string;
  title: string | null;
  bio: string | null;
  avatar: string | null;
  banner: string | null;
  bannerColor: string | null;
  presence: PresenceView | null;
  friend: 'self' | 'friends' | 'sent' | 'received' | 'none';
  shared: { workspaces: { id: string; name: string }[]; projects: { id: string; title: string }[]; more: number };
};

const OPEN_DELAY = 350; // 이름 위를 스쳐 지나갈 때마다 카드가 튀어나오지 않게 (말풍선보다 길게)
const CLOSE_DELAY = 200; // 이름에서 카드로 마우스를 옮기는 사이에 닫히지 않게
const WIDTH = 288;

const cache = new Map<string, Promise<Card | null>>();
let cachedFor = session;
const load = (id: string) => {
  // 다른 계정으로 로그인하면 앞 계정이 본 카드(사진·소개)를 비운다 (PersonName.tsx 팀원 캐시와 같은 까닭)
  if (cachedFor !== session) {
    cache.clear();
    cachedFor = session;
  }
  let p = cache.get(id);
  if (!p) {
    p = api.get<Card>(`/me/people/${encodeURIComponent(id)}/card`).catch(() => {
      cache.delete(id);
      return null;
    });
    cache.set(id, p);
  }
  return p;
};

const PRESENCE_LABEL = { active: '활동 중', away: '자리 비움', offline: '오프라인' } as const;

export default function ProfileCardLayer() {
  const box = useRef<HTMLDivElement>(null);
  const [owner, setOwner] = useState<HTMLElement | null>(null);
  const [card, setCard] = useState<Card | null | undefined>(undefined); // undefined = 받는 중, null = 볼 수 없음
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const timers = useRef<{ open?: number; close?: number }>({});
  const ownerRef = useRef<HTMLElement | null>(null);

  const close = useCallback((refocus = false) => {
    window.clearTimeout(timers.current.open);
    window.clearTimeout(timers.current.close);
    const was = ownerRef.current;
    ownerRef.current = null;
    setOwner(null);
    if (refocus && was?.isConnected) was.focus();
  }, []);

  const open = useCallback((el: HTMLElement) => {
    const id = el.dataset.person;
    if (!id) return;
    window.clearTimeout(timers.current.close);
    ownerRef.current = el;
    setOwner(el);
    setCopied(false);
    setCard(undefined);
    void load(id).then((c) => {
      if (ownerRef.current === el) setCard(c);
    });
  }, []);

  // 귀는 document에 한 번만 (tooltip.ts와 같은 위임)
  useEffect(() => {
    const trigger = (e: Event) => (e.target instanceof Element ? e.target.closest<HTMLElement>('[data-person]') : null);
    const inBox = (n: EventTarget | null) => n instanceof Node && !!box.current?.contains(n);
    const over = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return; // 터치는 누르기(click)로만 연다
      if (inBox(e.target)) return void window.clearTimeout(timers.current.close);
      const el = trigger(e);
      if (!el) return;
      window.clearTimeout(timers.current.close);
      if (el === ownerRef.current) return;
      window.clearTimeout(timers.current.open);
      timers.current.open = window.setTimeout(() => el.isConnected && open(el), OPEN_DELAY);
    };
    const out = (e: PointerEvent) => {
      const from = inBox(e.target) ? box.current : trigger(e);
      if (!from) return;
      if (inBox(e.relatedTarget) || (e.relatedTarget instanceof Node && from.contains(e.relatedTarget))) return;
      window.clearTimeout(timers.current.open);
      // 키보드로 카드 안에 들어가 있으면 마우스가 지나가도 닫지 않는다
      if (ownerRef.current && !inBox(document.activeElement))
        timers.current.close = window.setTimeout(() => close(), CLOSE_DELAY);
    };
    const click = (e: MouseEvent) => {
      const el = trigger(e);
      if (!el) return;
      // 줄 전체가 링크인 곳(홈 소식)에서 이름을 눌러 이동하지 않게
      e.preventDefault();
      e.stopPropagation();
      if (el === ownerRef.current) close();
      else open(el);
    };
    const focus = (e: FocusEvent) => {
      const el = trigger(e);
      if (el && el.matches(':focus-visible')) open(el);
    };
    const blur = (e: FocusEvent) => {
      if (!ownerRef.current) return;
      const next = e.relatedTarget;
      if (inBox(next) || next === ownerRef.current) return;
      if (inBox(e.target) || e.target === ownerRef.current) close();
    };
    const down = (e: PointerEvent) => {
      if (!ownerRef.current || inBox(e.target) || trigger(e)) return;
      close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ownerRef.current) {
        e.stopPropagation(); // 열린 dialog까지 닫히지 않게: Esc 한 번은 카드만
        close(true);
      }
    };
    // 스크롤하면 이름이 움직여 카드가 엉뚱한 곳에 남는다 (카드 안 스크롤은 그대로)
    const scroll = (e: Event) => ownerRef.current && !inBox(e.target) && close();
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerout', out);
    document.addEventListener('click', click, true);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', blur);
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', scroll, true);
    const resize = () => close();
    window.addEventListener('resize', resize);
    return () => {
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerout', out);
      document.removeEventListener('click', click, true);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', blur);
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', resize);
    };
  }, [open, close]);

  // 열고 내용이 바뀔 때마다 자리를 다시 잡는다 (받는 중 → 다 받음으로 높이가 바뀐다)
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (!owner) {
      if (el.matches(':popover-open')) el.hidePopover();
      return;
    }
    if (typeof el.showPopover === 'function') {
      if (el.matches(':popover-open')) el.hidePopover();
      el.showPopover(); // 뒤에 열린 dialog보다 위로
    }
    const r = owner.getBoundingClientRect();
    const z = uiZoom(); // 해상도 배율: 화면 좌표로 계산하고 CSS px로 적는다 (core/uiScale.ts)
    const { x, y } = placeTip(
      { left: r.left, top: r.top, width: r.width, height: r.height },
      { width: el.offsetWidth * z, height: el.offsetHeight * z },
      { width: document.documentElement.clientWidth, height: window.innerHeight },
      'right',
    );
    el.style.left = `${Math.round(x / z)}px`;
    el.style.top = `${Math.round(y / z)}px`;
  }, [owner, card]);

  const befriend = async () => {
    if (!card) return;
    setBusy(true);
    try {
      if (card.friend === 'received') await api.post(`/me/friends/${card.userId}/accept`, {});
      else await api.post('/me/friends', { uid: card.uid });
      cache.delete(card.userId);
      setCard({ ...card, friend: card.friend === 'received' ? 'friends' : 'sent' });
    } catch {
      /* 실패해도 카드는 그대로 둔다 (단추를 다시 누를 수 있다) */
    } finally {
      setBusy(false);
    }
  };

  const c = card;
  const status = c?.presence ? statusLine(c.presence.status) : '';
  return (
    <div
      ref={box}
      popover="manual"
      className="pcard"
      role="dialog"
      aria-label={c ? `${c.name} 프로필` : '프로필'}
      data-on={owner ? '' : undefined}
      style={{ width: WIDTH } as CSSProperties}
    >
      {owner &&
        (c === undefined ? (
          <p className="pcard__empty muted">불러오는 중…</p>
        ) : c === null ? (
          <p className="pcard__empty muted">프로필을 볼 수 없어요.</p>
        ) : (
          <>
            <div className="pcard__band" style={bandStyle(c.banner, c.bannerColor)} aria-hidden="true" />
            <div className="pcard__face">
              <Avatar name={c.name} src={c.avatar} size={64} presence={c.presence ? { state: c.presence.state, dnd: c.presence.dnd } : undefined} />
            </div>
            <div className="pcard__body">
              <section className="pcard__sec">
                <h2 className="pcard__name">{c.name}</h2>
                {c.title && <p className="pcard__title">{c.title}</p>}
                <p className="pcard__line">
                  {c.presence && <span className="muted">{PRESENCE_LABEL[c.presence.state]}{c.presence.dnd ? ' · 🔕' : ''}</span>}
                  <button
                    type="button"
                    className="pcard__uid"
                    data-tip="UID 복사"
                    aria-label={`UID ${showUid(c.uid)} 복사`}
                    onClick={() => void copyText(c.uid).then(() => setCopied(true))}
                  >
                    UID {showUid(c.uid)} <Icon d={copied ? I.check : I.copy} />
                  </button>
                </p>
                {status && <p className="pcard__status">{status}</p>}
              </section>
              {c.bio && (
                <section className="pcard__sec" aria-label="소개">
                  <p className="pcard__bio">{c.bio}</p>
                </section>
              )}
              {(c.shared.workspaces.length > 0 || c.shared.projects.length > 0) && (
                <section className="pcard__sec" aria-label="같이 있는 곳">
                  <h3 className="pcard__label">같이 있는 곳</h3>
                  <ul className="plain pcard__places">
                    {c.shared.workspaces.map((w) => (
                      <li key={w.id} className="chip chip--small">
                        <Icon d={I.home} /> {w.name}
                      </li>
                    ))}
                    {c.shared.projects.map((p) => (
                      <li key={p.id}>
                        <Link to={`/projects/${p.id}`} className="chip chip--small" onClick={() => close()}>
                          <Icon d={I.list} /> {p.title}
                        </Link>
                      </li>
                    ))}
                    {c.shared.more > 0 && <li className="muted">외 {c.shared.more}곳</li>}
                  </ul>
                </section>
              )}
              {c.friend !== 'self' && (
                <div className="pcard__actions">
                  <button
                    type="button"
                    className="btn btn--small"
                    onClick={() => {
                      close();
                      openDm({ userId: c.userId });
                    }}
                  >
                    <Icon d={I.message} /> 쪽지 보내기
                  </button>
                  {c.friend === 'friends' ? (
                    <span className="chip chip--small">친구</span>
                  ) : c.friend === 'sent' ? (
                    <span className="chip chip--small">요청 보냄</span>
                  ) : (
                    <button type="button" className="btn btn--quiet btn--small" disabled={busy} onClick={() => void befriend()}>
                      <Icon d={I.userPlus} /> {c.friend === 'received' ? '친구 수락' : '친구 추가'}
                    </button>
                  )}
                </div>
              )}
            </div>
          </>
        ))}
    </div>
  );
}
