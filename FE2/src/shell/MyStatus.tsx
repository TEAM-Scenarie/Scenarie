// 내 상태 (슬랙처럼): 사이드바 아래 내 얼굴(접속 상태 점)을 누르면 뜨는 창. 화면을 옮기지 않고 그 자리에서 고친다.
// [상태 글] 이모지 + 글 + 언제 지울지 (자주 쓰는 것은 한 번에 채운다)
// [자리 비움] 직접 켜면 움직여도 '자리 비움'으로 보인다
// [알림 일시 중지] 30분·1시간·2시간·내일 9시까지: 벨 숫자 대신 🔕, 남에게는 점에 🔕
// [숨기기] 남에게는 언제나 오프라인 (나는 그대로 쓴다)
// 저장은 BE PATCH /me/presence (presence.service.ts), 바뀌면 친구·동료 화면에 'presence' 실시간 신호
import { useState } from 'react';
import { DND_FOR, dndOn, STATUS_CLEAR, STATUS_PRESETS, statusLine, useMyPresence, type StatusClear } from '../core/presence';
import { Avatar, Dialog, ErrorLine, useAction } from '../core/ui';

export default function MyStatus({ name, avatar }: { name: string; avatar: string | null }) {
  const { me, save } = useMyPresence();
  const [open, setOpen] = useState(false);
  const [emoji, setEmoji] = useState('');
  const [text, setText] = useState('');
  const [clear, setClear] = useState<StatusClear>('today');
  const act = useAction();
  const dnd = dndOn(me?.dndUntil ?? null);
  const run = (body: Record<string, unknown>) => void act.run(() => save(body));
  const show = () => {
    setEmoji(me?.status?.emoji ?? '');
    setText(me?.status?.text ?? '');
    setOpen(true);
  };
  const view = me ? { state: me.state, status: me.status, dnd } : undefined;
  const until = me?.dndUntil ? new Date(me.dndUntil).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  return (
    <>
      <button type="button" className="mystatus__btn" aria-label={`내 상태: ${statusLine(me?.status ?? null) || '설정'}`} data-tip="내 상태" onClick={show}>
        <Avatar name={name} src={avatar} presence={view} />
      </button>
      <Dialog open={open} title="내 상태" onClose={() => setOpen(false)}>
        {/* 카드 네 장으로 나눈다 (상태 글 · 자리 비움 · 알림 일시 중지 · 숨기기): 한 줄로 쌓으면 어디까지가 한 묶음인지 안 보였다.
            켜고 끄는 것은 체크칸 대신 스위치(설정 화면과 같은 .switch) */}
        <div className="mystatus">
          <section className="mystatus__card" aria-label="상태 글">
            <h3 className="mystatus__title">상태 글</h3>
            <div className="mystatus__row">
              <input className="input mystatus__emoji" aria-label="이모지" placeholder="🙂" value={emoji} onChange={(e) => setEmoji(e.target.value)} />
              <input className="input" aria-label="상태 글" placeholder="지금 무엇을 하고 있나요?" maxLength={60} value={text} onChange={(e) => setText(e.target.value)} />
            </div>
            <div className="mystatus__chips">
              {STATUS_PRESETS.map((p) => (
                <button key={p.text} type="button" className="btn btn--quiet btn--small" onClick={() => (setEmoji(p.emoji), setText(p.text), setClear(p.clear))}>
                  {p.emoji} {p.text}
                </button>
              ))}
            </div>
            <div className="mystatus__row mystatus__foot">
              <label className="mystatus__row">
                <span className="muted">지우기</span>
                <select className="input" value={clear} onChange={(e) => setClear(e.target.value as StatusClear)}>
                  {STATUS_CLEAR.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </select>
              </label>
              {me?.status && (
                <button type="button" className="btn btn--quiet btn--small" disabled={act.busy} onClick={() => (setEmoji(''), setText(''), run({ status: null }))}>
                  상태 지우기
                </button>
              )}
              <button type="button" className="btn btn--small" disabled={act.busy || !(emoji || text)} onClick={() => run({ status: { emoji: emoji || null, text: text || null, clear } })}>
                저장
              </button>
            </div>
          </section>
          <section className="mystatus__card">
            <label className="switch">
              <input type="checkbox" checked={!!me?.away} disabled={act.busy} onChange={(e) => run({ away: e.target.checked })} />
              <span className="switch__track" aria-hidden="true" />
              <span>
                <b>자리 비움으로 표시</b>
                <span className="muted mystatus__sub">설정하면 활동 중에도 다른 사람에게 자리 비움으로 표시돼요.</span>
              </span>
            </label>
          </section>
          <section className="mystatus__card" aria-label="알림 일시 중지">
            <h3 className="mystatus__title">
              알림 일시 중지 {dnd && <span className="chip chip--small">🔕 {until}까지</span>}
            </h3>
            <div className="mystatus__chips">
              {DND_FOR.map(([k, l]) => (
                <button key={k} type="button" className="btn btn--quiet btn--small" disabled={act.busy} onClick={() => run({ dnd: { for: k } })}>
                  {l}
                </button>
              ))}
              {dnd && (
                <button type="button" className="btn btn--small" disabled={act.busy} onClick={() => run({ dnd: { for: 'off' } })}>
                  지금 새로고침
                </button>
              )}
            </div>
          </section>
          <section className="mystatus__card">
            <label className="switch">
              <input type="checkbox" checked={!!me?.hidden} disabled={act.busy} onChange={(e) => run({ hidden: e.target.checked })} />
              <span className="switch__track" aria-hidden="true" />
              <span>
                <b>내 접속 상태 숨기기</b>
                <span className="muted mystatus__sub">남에게는 늘 오프라인으로 보여요. 나는 그대로 써요.</span>
              </span>
            </label>
          </section>
          {act.error && <ErrorLine text={act.error} />}
        </div>
      </Dialog>
    </>
  );
}
