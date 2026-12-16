// 사이드바(SideNav)가 쓰는 도구: 빠른 이동(Ctrl K), 밝게·어둡게 전환, 내 역할 이름.
// SideNav 파일이 너무 길어지지 않게 화면 틀과 상관없는 도구만 여기 따로 둔다
import { useEffect, useRef, useState } from 'react';
import { api, type Project, type Ws } from '../core/api';
import { stepName, tintOf } from '../core/labels';
import { setPref, shownTheme, usePrefs } from '../core/prefs';
import { Link, go } from '../core/router';
import { Dialog, I, Icon, useLoad } from '../core/ui';
import { useShortcut } from './Shortcuts';

/**
 * 내 이름 줄에 붙는 내 역할 이름. 작업실이 없으면 원래 '광고주'였는데, 막 가입해 받은 프로젝트도 없는 사람까지 광고주로 보여
 * 자기가 무슨 계정인지 헷갈렸다. 그래서 광고주로 받은 프로젝트가 하나도 없으면 '새 계정'으로 둔다.
 * 왼쪽 목록(SideProjects)도 같은 때 같은 주소를 받으니 api.get의 동시 요청 묶기로 요청이 하나로 합쳐진다.
 * 받는 중·실패면 예전처럼 '광고주'로 둔다: 받은 프로젝트가 있는 사람을 잠깐이라도 '새 계정'으로 잘못 부르지 않게
 */
export function useRoleName(ws: Ws | null, path: string) {
  const client = useLoad(() => (ws ? Promise.resolve(null) : api.get<Project[]>('/me/client-projects')), [ws?.id, path]);
  if (ws) return { OWNER: '대표', MANAGER: '관리자', MEMBER: '팀원' }[ws.role];
  return client.data?.length === 0 ? '새 계정' : '광고주';
}

/**
 * 빠른 이동 (디스코드·슬랙의 Ctrl K): 어디서든 프로젝트로 바로 간다.
 * 사이드바에는 단추 하나, 누르거나 Ctrl·⌘ K로 열리는 창에서 이름을 치고 ↑↓로 골라 Enter로 간다 (WAI-ARIA combobox + listbox).
 * 검색어가 없으면 진행 중인 것만, 있으면 서버 검색(q: 제목·광고주명)으로 한 페이지 100개 밖·끝난 프로젝트까지 찾고 끝난 건 아래에 둔다.
 * 닫으면 검색어를 비워 다음에 빈 칸으로 연다
 */
export function Jump({ ws, path }: { ws: Ws | null; path: string }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [term, setTerm] = useState(''); // 서버에 보낼 검색어: 칠 때마다 요청하지 않게 잠깐 멈추면 넘긴다
  const [sel, setSel] = useState(0); // ↑↓로 고른 줄 (두 그룹을 한 줄로 이은 순서)
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) requestAnimationFrame(() => input.current?.focus()); // showModal이 첫 단추(닫기)에 준 포커스를 찾기 칸으로
  }, [open]);
  useEffect(() => {
    const t = setTimeout(() => setTerm(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  // shortcut: 서버 검색은 보관 안 된 팀 프로젝트만 찾는다(BE 기본 archived=false). 보관 건까지 찾아야 하면 archived=true 요청을 하나 더 붙인다
  const team = useLoad(
    () =>
      open && ws
        ? api.get<Project[]>(term ? `/workspaces/${ws.id}/projects?q=${encodeURIComponent(term)}&size=20&sort=dueDate` : `/workspaces/${ws.id}/projects?size=100&sort=dueDate`)
        : Promise.resolve([]),
    [open, ws?.id, term],
  );
  const client = useLoad(() => (open ? api.get<Project[]>('/me/client-projects') : Promise.resolve([])), [open]);
  const close = () => {
    setOpen(false);
    setQ('');
    setTerm('');
    setSel(0);
  };

  // Ctrl/⌘+K: 키 판정은 shell/Shortcuts.tsx 한곳에서 (core/shortcuts.ts 목록)
  useShortcut('jump', () => setOpen(true));
  // eslint-disable-next-line react-hooks/set-state-in-effect -- 화면이 바뀌면 빠른 이동 창을 닫는다
  useEffect(close, [path]); // 뒤로 가기 등으로 화면이 바뀌면 닫는다 (고를 때는 아래에서 바로 닫는다)

  const needle = q.trim().toLowerCase();
  // 두 그룹에 같은 기준: 검색어가 없으면 진행 중(끝나지도 보관되지도 않은 것)만, 있으면 모두 찾되 끝난·보관된 건은 아래로
  const done = (p: Project) => p.status === 'CLOSED' || !!p.archivedAt;
  const pick = (list: Project[] | undefined) =>
    (list ?? [])
      .filter((p) => (needle ? [p.title, p.clientName].some((t) => t?.toLowerCase().includes(needle)) : !done(p)))
      .sort((a, b) => Number(done(a)) - Number(done(b)));
  const groups = [
    { title: '팀 프로젝트', list: pick(team.data), client: false },
    { title: '광고주로 받은', list: pick(client.data), client: true },
  ].filter((g) => g.list.length > 0);
  const flat = groups.flatMap((g) => g.list);
  const cur = Math.max(0, Math.min(sel, flat.length - 1));
  const optId = (i: number) => `jump-opt-${i}`;
  useEffect(() => {
    document.getElementById(optId(cur))?.scrollIntoView({ block: 'nearest' });
  }, [cur]);
  const failed = team.error || client.error;
  // 아직 받는 중이거나, 친 글자가 서버 검색어로 넘어가기 전이면 "없어요" 대신 불러오는 중으로 둔다
  const pending = team.loading || client.loading || needle !== term.toLowerCase();
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  let n = 0; // 그룹을 넘어 이어지는 줄 번호

  return (
    <>
      {/* 접힌 사이드바에서는 돋보기만 남으니 말풍선으로 이름과 단축키를 보인다 (글자가 보일 때는 app.css가 말풍선을 끈다) */}
      <button type="button" className="jump-btn" onClick={() => setOpen(true)} aria-label="프로젝트로 빠르게 이동" aria-keyshortcuts="Control+K Meta+K" data-tip={`프로젝트로 이동 (${mac ? '⌘K' : 'Ctrl K'})`}>
        <Icon d={I.search} />
        <span className="jump-btn__text">프로젝트로 이동</span>
        <kbd className="jump-btn__key">{mac ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <Dialog open={open} title="프로젝트로 이동" onClose={close}>
        <form
          className="jump"
          onSubmit={(e) => {
            e.preventDefault();
            const to = flat[cur];
            if (!to) return;
            close(); // 지금 보고 있는 프로젝트를 골라 경로가 그대로여도 닫힌다
            go(`/projects/${to.id}`);
          }}
        >
          <input
            className="input"
            type="search"
            role="combobox"
            aria-expanded={flat.length > 0}
            aria-controls="jump-list"
            aria-autocomplete="list"
            aria-activedescendant={flat.length ? optId(cur) : undefined}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
              e.preventDefault();
              if (flat.length) setSel((cur + (e.key === 'ArrowDown' ? 1 : -1) + flat.length) % flat.length);
            }}
            placeholder="프로젝트 이름이나 광고주"
            aria-label="프로젝트 이름이나 광고주로 찾기"
            ref={input}
          />
          {failed ? (
            <div className="notice notice--error" role="alert">
              <p>{failed}</p>
              <button
                type="button"
                className="btn btn--quiet"
                onClick={() => {
                  if (team.error) team.reload();
                  if (client.error) client.reload();
                }}
              >
                <Icon d={I.refresh} />
                다시 불러오기
              </button>
            </div>
          ) : flat.length === 0 && pending ? (
            <p className="muted">불러오는 중…</p>
          ) : flat.length === 0 ? (
            // 빈 결과에서 끝내지 않고 다음 걸음을 단다: 찾기는 보관한 팀 프로젝트를 찾지 않으니(위 shortcut) 지워진 줄 알지 않게 보관함으로,
            // 진행 중이 없으면 끝난·보관된 것까지 있는 모든 프로젝트 목록으로. 링크가 창 안에 있어 고르면 창을 닫는다
            <div className="stack-sm">
              <p className="muted">{needle ? `'${q.trim()}'에 맞는 프로젝트가 없어요.` : '진행 중인 프로젝트가 없어요.'}</p>
              {needle && ws ? (
                <Link to={`/projects?view=archived&q=${encodeURIComponent(q.trim())}`} className="btn btn--quiet" onClickCapture={close}>
                  <Icon d={I.search} />
                  보관함에서 찾기
                </Link>
              ) : (
                !needle && (
                  <Link to="/projects" className="btn btn--quiet" onClickCapture={close}>
                    <Icon d={I.list} />
                    모든 프로젝트 보기
                  </Link>
                )
              )}
            </div>
          ) : (
            <div id="jump-list" role="listbox" aria-label="찾은 프로젝트">
              {groups.map((g) => (
                <div key={g.title} className="jump__group" role="group" aria-label={g.title}>
                  <p className="menu__group" aria-hidden="true">
                    {g.title}
                  </p>
                  {g.list.map((p) => {
                    const i = n++;
                    return (
                      <Link
                        key={p.id}
                        id={optId(i)}
                        to={`/projects/${p.id}`}
                        role="option"
                        tabIndex={-1}
                        aria-selected={i === cur}
                        className={done(p) ? 'menu__item is-done' : 'menu__item'}
                        aria-current={path === `/projects/${p.id}` ? 'page' : undefined}
                        onClickCapture={close}
                        onPointerMove={() => i !== cur && setSel(i)}
                      >
                        <span className={`stage-dot tint-${tintOf(p.status)}`} aria-hidden="true" />
                        <span className="menu__text">{p.title}</span>
                        <span className="muted">{p.archivedAt ? '보관됨' : stepName(p.status)}</span>
                      </Link>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </form>
      </Dialog>
    </>
  );
}

/** 밝게·어둡게 빠른 전환. 개인화 설정의 테마를 지금 보이는 것의 반대로 바꾼다 (계정에 저장, 설정창 > 모양과 같은 값) */
export function ModeToggle() {
  const p = usePrefs();
  const dark = shownTheme(p) === 'dark';
  const label = dark ? '밝게 보기' : '어둡게 보기';
  return (
    <button type="button" className="icon-btn mode-btn" onClick={() => setPref('theme', dark ? 'light' : 'dark').catch(() => undefined)} aria-pressed={dark} aria-label={label} data-tip={label}>
      {/* 해 모양은 icons.ts I에 없어 여기만 원+빛살을 직접 그린다 (core는 이 작업에서 고치지 않는다) */}
      {dark ? (
        <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
        </svg>
      ) : (
        <Icon d={I.moon} />
      )}
    </button>
  );
}
