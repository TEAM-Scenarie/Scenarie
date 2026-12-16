// 개인화 설정. 계정에 저장한다(BE GET·PATCH /me/preferences, 모양은 BE domains/users/preferences.ts):
// 웹·폰 어디서 들어와도 같은 설정이 된다. 이 기기에도 복사해 두어(localStorage) 로그인 확인 전 첫 그림부터 쓴다.
// 화면에 거는 값은 <html data-*>로 붙이고 CSS가 읽는다 (app.css "개인화"). 테마·글자 크기는 index.html이 첫 그림 전에 같은 값을 건다.
import { useEffect, useState } from 'react';
import { api } from './api';

export type Prefs = {
  theme: 'system' | 'light' | 'dark'; // system = 기기 설정을 따른다
  text: 'sm' | 'md' | 'lg' | 'xl'; // 글자 크기 (html font-size: 16·18·20·22px)
  motion: 'system' | 'reduce'; // reduce = 기기 설정과 상관없이 움직임을 줄인다
  underline: boolean; // 링크에 늘 밑줄
  clock: '24' | '12'; // 시간 표시: 15:05 / 오후 3:05
  weekStart: 'mon' | 'sun'; // 달력이 시작하는 요일
  start: 'home' | 'projects'; // 앱을 열면 처음 보일 화면
  wing: boolean; // 넓은 화면 오른쪽 정보 칸(한눈에 보기·마감·최근 소식)
  emailReviewRequests: boolean; // 메일: 새 시안 검토 요청·승인 취소 (광고주)
  emailDeliveryDecisions: boolean; // 메일: 광고주의 수령 확인·수정 요청 (제작팀)
  emailDeliveryReminders: boolean; // 메일: 수령 확인 리마인더 (광고주)
  emailPlanReminders: boolean; // 메일: 라이선스가 곧 끝나요·끝났어요 (대표). 결제·구독 메일은 끌 수 없다
};

export const DEFAULT_PREFS: Prefs = {
  theme: 'system',
  text: 'md',
  motion: 'system',
  underline: false,
  clock: '24',
  weekStart: 'mon',
  start: 'home',
  wing: true,
  emailReviewRequests: true,
  emailDeliveryDecisions: true,
  emailDeliveryReminders: true,
  emailPlanReminders: true,
};
const KEY = 'scenarie.prefs';
const EVENT = 'scenarie:prefs';
const CHOICES: Partial<Record<keyof Prefs, readonly string[]>> = {
  theme: ['system', 'light', 'dark'],
  text: ['sm', 'md', 'lg', 'xl'],
  motion: ['system', 'reduce'],
  clock: ['24', '12'],
  weekStart: ['mon', 'sun'],
  start: ['home', 'projects'],
};

/** 아무 값이나 정해진 모양으로 (모르는 키·잘못된 값은 기본값). BE readPreferences와 같은 규칙 */
function clean(raw: unknown): Prefs {
  const r = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { ...DEFAULT_PREFS };
  for (const k of Object.keys(DEFAULT_PREFS) as (keyof Prefs)[]) {
    const v = r[k];
    if (CHOICES[k] ? CHOICES[k]!.includes(v as string) : typeof v === 'boolean') out[k] = v;
  }
  return out as Prefs;
}

/** 이 기기에 복사해 둔 값 (없거나 깨졌거나 저장소가 막혀 있으면 기본값) */
// 마지막으로 읽은 원문과 그 결과. 원문이 같으면 다시 해석하지 않는다 (#8-1: dayTime이 타임스탬프마다·렌더마다 JSON.parse를 했다).
// localStorage.getItem은 싸지만 매번 해석·정리(clean)하는 값을 줄인다. 다른 탭이 바꿔도 원문이 달라져 바로 새로 읽는다
let cache: { raw: string | null; prefs: Prefs } | null = null;
export function getPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (cache && cache.raw === raw) return { ...cache.prefs };
    const prefs = clean(JSON.parse(raw ?? '{}'));
    cache = { raw, prefs };
    return { ...prefs };
  } catch {
    return { ...DEFAULT_PREFS }; // 사생활 보호 창·깨진 값
  }
}

/** 화면에 건다: 테마·글자 크기·움직임·밑줄 */
export function applyPrefs(p: Prefs = getPrefs()) {
  const root = document.documentElement.dataset;
  if (p.theme === 'system') delete root.mode;
  else root.mode = p.theme;
  root.text = p.text;
  if (p.motion === 'reduce') root.motion = 'reduce';
  else delete root.motion;
  if (p.underline) root.underline = '';
  else delete root.underline;
}

/** 이 기기에 저장하고, 화면에 걸고, 열려 있는 모든 화면(usePrefs)에 알린다 */
function keep(next: Prefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* 저장하지 못해도 이번 방문에는 바뀐다 */
  }
  applyPrefs(next);
  dispatchEvent(new CustomEvent(EVENT, { detail: next }));
}

/** 로그아웃: 이 기기의 설정을 기본값으로 (#11-6 — 앞 사람의 테마·시작 화면·날개 설정이 다음 계정과 첫 화면에 남았다) */
export function resetPrefs() {
  keep({ ...DEFAULT_PREFS });
}

/** 로그인한 뒤 계정의 설정을 받아 이 기기 값을 바꾼다 (다른 기기에서 바꾼 것이 여기에도 온다) */
export async function loadPrefs(): Promise<Prefs> {
  const next = clean(await api.get<Prefs>('/me/preferences'));
  keep(next);
  return next;
}

/**
 * 하나를 바꾼다: 화면에 바로 걸고 계정에 저장한다.
 * 저장이 실패하면(오프라인 등) 이 기기에는 바뀐 채로 두고 오류를 돌려준다. 다음 로그인 때 계정 값으로 맞춰진다
 */
export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): Promise<unknown> {
  keep({ ...getPrefs(), [key]: value });
  return api.patch('/me/preferences', { [key]: value });
}

export function usePrefs(): Prefs {
  const [p, setP] = useState(getPrefs);
  useEffect(() => {
    const on = (e: Event) => setP((e as CustomEvent<Prefs>).detail);
    // 다른 탭에서 바꾼 테마·글자 크기도 이 탭에 바로 건다. storage 이벤트는 바꾼 탭이 아닌 다른 탭에만 온다
    const onStorage = (e: StorageEvent) => {
      if (e.key !== KEY) return;
      const p = getPrefs();
      applyPrefs(p);
      setP(p);
    };
    addEventListener(EVENT, on);
    addEventListener('storage', onStorage);
    return () => {
      removeEventListener(EVENT, on);
      removeEventListener('storage', onStorage);
    };
  }, []);
  return p;
}

/** 지금 보이는 테마 (system이면 기기 설정) */
export const shownTheme = (p: Prefs) => (p.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : p.theme);
