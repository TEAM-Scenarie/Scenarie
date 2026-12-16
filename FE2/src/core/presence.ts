// 슬랙식 접속 상태 (BE domains/messages/presence.*). 접속 신호 보내기·여러 사람 상태 읽기·내 상태 읽기, 그리고 순수 판정 함수(presence.test.ts).
// [신호]  앱이 열려 있는 동안 탭마다 1분에 한 번 POST /me/presence/ping { idle }. idle = 이 탭이 가려졌거나 10분 넘게 움직임이 없음.
//   서버는 보이고 움직이는 탭이 하나라도 있으면 '활동', 신호만 오면 '자리 비움', 신호가 끊기면 '오프라인'으로 본다.
// [읽기]  목록 화면은 보이는 사람들의 id로 usePresence(ids)를 한 번 부르고, 'presence'·'friend' 실시간 신호가 오면 다시 읽는다.
//   볼 수 없는 사람(친구·동료가 아님)은 결과에 없다 → 점을 그리지 않는다.
import { useCallback, useEffect, useState } from 'react';
import { api, signedInHint } from './api';
import { onRealtime } from './realtime';

import { isIdle, nextExpiry, PING_MS, type MyPresence, type PresenceView } from './presenceRules';
export * from './presenceRules';

// ---------- 접속 신호 ----------

let started = false;
/**
 * 로그인한 동안 1분마다 신호를 보낸다 (App이 한 번 부른다). 마지막 입력 시각을 기억해 idle을 계산한다.
 * 탭이 다시 보이면 바로 한 번 보낸다(자리 비움 → 활동이 1분을 기다리지 않게)
 */
export function startPresence(): () => void {
  if (started) return () => undefined;
  started = true;
  let lastInput = Date.now();
  const mark = () => (lastInput = Date.now());
  const send = () => {
    if (!signedInHint()) return;
    void api.post('/me/presence/ping', { idle: isIdle(document.hidden, lastInput, Date.now()) }).catch(() => undefined);
  };
  const onVisible = () => {
    if (!document.hidden) mark();
    send();
  };
  const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
  for (const e of events) addEventListener(e, mark, { passive: true });
  document.addEventListener('visibilitychange', onVisible);
  send();
  const timer = setInterval(send, PING_MS);
  return () => {
    started = false;
    clearInterval(timer);
    for (const e of events) removeEventListener(e, mark);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

// ---------- 읽기 ----------

/** 내 상태가 바뀌었다는 앱 안 신호 (상태 창에서 저장 → 사이드바 얼굴·벨이 다시 읽는다) */
export const MY_PRESENCE_EVENT = 'scenarie:my-presence';

/** 여러 사람의 상태. ids가 같으면 다시 묻지 않는다. 'presence' 신호의 사람이 ids에 있으면, 'friend' 신호면 언제나 다시 읽는다 */
export function usePresence(ids: string[]): Record<string, PresenceView> {
  const key = [...new Set(ids)].sort().join(',');
  const [map, setMap] = useState<Record<string, PresenceView>>({});
  const load = useCallback(() => {
    if (!key) return; // 볼 사람이 없으면 묻지 않는다 (남은 값은 그릴 사람이 없어 쓰이지 않는다)
    void api
      .post<Record<string, PresenceView>>('/me/presence/lookup', { userIds: key.split(',') })
      .then(setMap, () => undefined);
  }, [key]);
  useEffect(() => {
    load();
    const offP = onRealtime('presence', (d) => key.split(',').includes(d.userId) && load());
    const offF = onRealtime('friend', () => load());
    addEventListener(MY_PRESENCE_EVENT, load);
    // 상대가 창을 닫으면 서버 TTL만 끝나고 신호는 오지 않는다 (R8): 보이는 동안 1분마다, 돌아오면 바로 다시 묻는다
    const tick = () => !document.hidden && load();
    const t = setInterval(tick, PING_MS);
    document.addEventListener('visibilitychange', tick);
    return () => (offP(), offF(), removeEventListener(MY_PRESENCE_EVENT, load), clearInterval(t), document.removeEventListener('visibilitychange', tick));
  }, [key, load]);
  // 상태 글·알림 일시 중지가 끝나는 바로 그 시각에 한 번 더 묻는다 (R8). 받은 값이 바뀔 때마다 가장 가까운 시각으로 다시 건다.
  // +500ms: 서버 시계와 조금 어긋나도 끝난 뒤에 묻게. 너무 먼 시각(setTimeout 상한 약 24.8일)은 1분 주기가 메운다
  useEffect(() => {
    const ms = nextExpiry(map);
    if (ms === null || ms > 2 ** 31 - 1 - 500) return;
    const t = setTimeout(load, ms + 500);
    return () => clearTimeout(t);
  }, [map, load]);
  return map;
}

/** 내 상태와 설정 (사이드바 얼굴·상태 창·벨의 알림 일시 중지) */
export function useMyPresence() {
  const [me, setMe] = useState<MyPresence | null>(null);
  const reload = useCallback(() => void api.get<MyPresence>('/me/presence').then(setMe, () => undefined), []);
  useEffect(() => {
    reload();
    addEventListener(MY_PRESENCE_EVENT, reload);
    // 알림 일시 중지·상태 글은 시각이 지나면 저절로 끝난다 → 1분마다 다시 읽어 표시를 맞춘다
    const t = setInterval(reload, PING_MS);
    return () => (removeEventListener(MY_PRESENCE_EVENT, reload), clearInterval(t));
  }, [reload]);
  const save = async (body: Record<string, unknown>) => {
    const next = await api.patch<MyPresence>('/me/presence', body);
    setMe(next);
    window.dispatchEvent(new Event(MY_PRESENCE_EVENT));
  };
  return { me, reload, save };
}
