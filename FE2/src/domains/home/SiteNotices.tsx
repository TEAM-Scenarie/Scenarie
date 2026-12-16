// 사이트 공지 (홈): 관리자가 관리자 화면 '사이트 공지'에서 쓴 것 (BE GET /me/site-notices, domains/site-notices).
//   띠(BANNER·BOTH): 홈 머리 아래 작은 줄. 제목 + 본문 앞부분. 그림·영상·링크가 있으면 '자세히'로 창을 열어 본다.
//   창(POPUP·BOTH): 홈에 들어오면 하나씩 띄운다 (여러 개면 차례로).
//     '다시 보지 않기' = 서버에 남겨 다른 기기에서도 안 뜬다 (닫을 수 있게 만든 공지만).
//     '오늘 하루 보지 않기' = 이 기기에서 24시간 안 띄운다 (localStorage). 닫기만으로는 로그인할 때마다 다시 떠서 시연·QA 때 번거로웠다
//     '닫기' = 이번 접속(탭)에서만 다시 안 띄운다 (sessionStorage. 못 쓰는 환경이면 그냥 다음에 다시 뜬다)
import { useEffect, useState } from 'react';
import { API, api } from '../../core/api';
import { NoticeContent, type NoticeBody } from '../../core/NoticeContent';
import { Dialog, I, Icon, IconButton, useLoad } from '../../core/ui';

type SiteNotice = NoticeBody & { id: string; title: string; display: 'BANNER' | 'POPUP' | 'BOTH'; dismissible: boolean };

const imageUrl = (id: string) => `${API}/site-notice-images/${id}`;
const SEEN_KEY = 'scenarie.noticePopupSeen';

/** 이번 탭에서 이미 닫은 창 공지 id들 (저장 공간을 못 쓰면 빈 목록) */
function seenPopups(): string[] {
  try {
    return JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}
function markSeen(id: string) {
  try {
    sessionStorage.setItem(SEEN_KEY, JSON.stringify([...seenPopups(), id]));
  } catch {
    // 저장을 못 하면 다음 접속에 다시 뜰 뿐이라 그대로 둔다
  }
}

const SNOOZE_KEY = 'scenarie.noticePopupSnooze';
const DAY_MS = 24 * 60 * 60 * 1000;

/** 하루 보지 않기로 미뤄 둔 창 공지: id → 다시 띄울 시각(ms). 저장 공간을 못 쓰면 빈 표 */
function snoozes(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(SNOOZE_KEY) ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
}
function snooze(id: string, now = Date.now()) {
  try {
    // 지난 것은 지우며 쓴다 (공지가 쌓여도 표가 커지지 않게)
    const live = Object.fromEntries(Object.entries(snoozes()).filter(([, until]) => until > now));
    localStorage.setItem(SNOOZE_KEY, JSON.stringify({ ...live, [id]: now + DAY_MS }));
  } catch {
    // 저장을 못 하면 다음 접속에 다시 뜰 뿐이라 그대로 둔다
  }
}

export function SiteNotices() {
  // 공지를 못 읽어도 홈은 그대로 보여야 한다: 오류는 조용히 빈 목록으로
  const d = useLoad(() => api.get<SiteNotice[]>('/me/site-notices').catch(() => [] as SiteNotice[]), []);
  const [gone, setGone] = useState<string[]>([]); // 이번 화면에서 닫은 것 (서버 응답을 다시 읽지 않고 바로 숨긴다)
  const [open, setOpen] = useState<SiteNotice | null>(null); // 띠의 '자세히'
  // 이번 탭에서 닫은 것 + 하루 보지 않기로 아직 미뤄 둔 것
  const [seen, setSeen] = useState(() => {
    const now = Date.now();
    return [...seenPopups(), ...Object.entries(snoozes()).filter(([, until]) => until > now).map(([id]) => id)];
  });
  const list = (d.data ?? []).filter((n) => !gone.includes(n.id));

  const dismiss = (n: SiteNotice) => {
    setGone((g) => [...g, n.id]);
    void api.post(`/me/site-notices/${n.id}/dismiss`).catch(() => undefined);
  };
  const closePopup = (n: SiteNotice) => {
    markSeen(n.id);
    setSeen((s) => [...s, n.id]);
  };

  const banners = list.filter((n) => n.display !== 'POPUP');
  const [at, setAt] = useState(0); // 지금 띠에 보이는 공지 번호
  const [hold, setHold] = useState(false); // 마우스를 올려 읽는 동안은 넘기지 않는다
  useEffect(() => {
    if (banners.length < 2 || hold || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const t = setInterval(() => setAt((i) => i + 1), 7000);
    return () => clearInterval(t);
  }, [banners.length, hold]);
  const popup = list.find((n) => n.display !== 'BANNER' && !seen.includes(n.id));

  return (
    <>
      {banners.length > 0 && (() => {
        // 띠는 한 장씩 한 줄로 돌린다: 여러 장을 쌓으면 홈 첫 화면의 1/3을 공지가 차지해 할 일이 접힘선 아래로 밀린다
        const n = banners[at % banners.length];
        return (
          <div className="site-notice site-notice--line" aria-label="공지" aria-live="polite" onMouseEnter={() => setHold(true)} onMouseLeave={() => setHold(false)}>
            <Icon d={I.bell} />
            <div className="site-notice__text">
              <b>{n.title}</b>
              <NoticeContent notice={{ ...n, cta: null }} imageUrl={imageUrl} compact />
            </div>
            <div className="site-notice__actions">
              {(n.embeds.length > 0 || n.cta) && (
                <button type="button" className="text-btn" onClick={() => setOpen(n)}>
                  자세히
                </button>
              )}
              {banners.length > 1 && (
                <>
                  <IconButton icon={I.chevronLeft} label="이전 공지" onClick={() => setAt((i) => (i + banners.length - 1) % banners.length)} />
                  <span className="site-notice__count">{(at % banners.length) + 1}/{banners.length}</span>
                  <IconButton icon={I.chevronRight} label="다음 공지" onClick={() => setAt((i) => (i + 1) % banners.length)} />
                </>
              )}
              {n.dismissible && <IconButton icon={I.close} label="이 공지 다시 보지 않기" onClick={() => dismiss(n)} />}
            </div>
          </div>
        );
      })()}

      {/* 띠의 '자세히' 창 */}
      {open && (
        <Dialog open title={open.title} onClose={() => setOpen(null)}>
          <NoticeContent notice={open} imageUrl={imageUrl} />
        </Dialog>
      )}

      {/* 창 공지: 띠 '자세히'를 열고 있을 때는 겹치지 않게 기다린다 */}
      {!open && popup && (
        <Dialog open title={popup.title} onClose={() => closePopup(popup)}>
          <div className="stack">
            <NoticeContent notice={popup} imageUrl={imageUrl} />
            <div className="actions">
              {popup.dismissible && (
                <button
                  type="button"
                  className="btn btn--quiet"
                  onClick={() => {
                    closePopup(popup);
                    dismiss(popup);
                  }}
                >
                  다시 보지 않기
                </button>
              )}
              <button
                type="button"
                className="btn btn--quiet"
                onClick={() => {
                  snooze(popup.id);
                  closePopup(popup);
                }}
              >
                오늘 하루 보지 않기
              </button>
              <button type="button" className="btn" onClick={() => closePopup(popup)}>
                닫기
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
