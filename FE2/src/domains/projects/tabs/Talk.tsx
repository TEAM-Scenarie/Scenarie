// 의견 줄 (시안 버전·납품 회차가 함께 쓴다): 얼굴·이름·표시·시각 + 글, 아래에 메신저 같은 입력 상자.
// 왜 한 곳: 시안과 납품의 의견이 모양·규칙(Enter로 보내기, 내 글만 지우기)이 같아야 사람들이 헷갈리지 않는다.
// 다른 점만 받는다: 읽기·쓰기·지우기 주소, '어느 사진·파일에 대한 말' 고르기, 의견 사이에 끼울 고정 글(납품 설명·팀 메모·광고주 답)
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../../../core/api';
import { dayTime } from '../../../core/labels';
import { PersonName } from '../../../core/PersonName';
import { Avatar, ConfirmButton, ErrorLine, I, Icon, Loaded, useAction, useLoad } from '../../../core/ui';
import { useRefreshOnFocus } from '../../../core/useRefreshOnFocus';
import type { Ctx } from '../Project';

/** 시안 의견(imageIndex)·납품 의견(fileId)의 공통 모양. 둘 중 해당 칸만 온다 */
export type TalkComment = {
  id: string;
  author: { userId: string; name: string };
  body: string;
  createdAt: string;
  imageIndex?: number | null;
  fileId?: string | null;
};

/** 의견 사이에 끼우는 고정 글 (납품 회차 설명·팀 메모·광고주 답). 지울 수 없고 고치기는 원래 자리(⋯ 메뉴)에서 한다 */
export type TalkPinned = { key: string; name: string; label: string; body: string; at?: string | null; team?: boolean; client?: boolean };

/**
 * about: '어느 것에 대한 말' 고르기. field = 보낼 칸 이름, options = 고를 것(값은 문자열), tag = 의견 옆에 붙일 표시(누르면 그 사진을 연다)
 * clients = 프로젝트 광고주 id 모음 (글쓴이 옆 [광고주] 표시)
 */
export function Talk({
  id,
  ctx,
  clients,
  listUrl,
  postUrl,
  delUrl,
  writable,
  about,
  pinned = [],
  emptyLine,
}: {
  id: string;
  ctx: Ctx;
  clients?: Set<string>;
  listUrl: string;
  postUrl: string;
  delUrl: (cid: string) => string;
  writable: boolean;
  about?: {
    field: 'imageIndex' | 'fileId';
    all: string;
    label: string;
    options: { value: string; label: string }[];
    tag: (c: TalkComment) => ReactNode;
  };
  pinned?: TalkPinned[];
  emptyLine?: string;
}) {
  const list = useLoad(() => api.get<TalkComment[]>(listUrl), [listUrl]);
  useRefreshOnFocus(list.reload, { projectId: ctx.project.id });
  // 의견 목록은 높이를 묶어 스크롤하니(drafts-scroll), 새 의견이 오면 기록 상자처럼 맨 아래(가장 새 글)로 내린다
  const box = useRef<HTMLUListElement>(null);
  const count = list.data?.length;
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [count]);
  const [body, setBody] = useState('');
  // 어느 것에 대한 말인지 ('' = 전체). BE는 실제로 있는 사진 번호·파일만 받는다
  const [pick, setPick] = useState('');
  const act = useAction();

  /** 사람이 남긴 의견 한 줄 */
  const said = (c: TalkComment) => {
    const mine = c.author.userId === ctx.me.id;
    return (
      <li key={c.id} className="talk__item">
        <Avatar name={c.author.name} size={32} person={c.author.userId} />
        <div className="talk__main">
          {/* [광고주] 표시로 광고주 말과 팀원 말을 한눈에 가른다. 의견은 프로젝트의 팀·광고주 모두가 본다 (공개 범위 고르기 없음) */}
          <p className="talk__who">
            <PersonName person={c.author} />
            {clients?.has(c.author.userId) && <span className="chip chip--small">광고주</span>}
            {about?.tag(c)}
            <span className="talk__time">{dayTime(c.createdAt)}</span>
          </p>
          <p className="talk__body">{c.body}</p>
        </div>
        {mine && writable && (
          <ConfirmButton
            label="지우기"
            icon={I.trash}
            question="이 의견을 삭제할까요? 삭제한 의견은 복구할 수 없어요."
            confirmLabel="지우기"
            onConfirm={() => api.del(delUrl(c.id)).then(list.reload)}
          />
        )}
      </li>
    );
  };

  /** 고정 글 한 줄: 의견과 같은 모양이지만 바탕을 깔고 무슨 글인지 칩으로 가른다 */
  const pin = (p: TalkPinned) => (
    <li key={p.key} className="talk__item talk__item--pinned">
      <Avatar name={p.name} size={32} />
      <div className="talk__main">
        <p className="talk__who">
          <b>{p.name}</b>
          {p.client && <span className="chip chip--small">광고주</span>}
          <span className="talk__tag">
            {p.team && <Icon d={I.lock} />}
            {p.label}
          </span>
          {p.at && <span className="talk__time">{dayTime(p.at)}</span>}
        </p>
        <p className="talk__body">{p.body}</p>
      </div>
    </li>
  );

  return (
    <section className="talk" aria-labelledby={`c-${id}`}>
      <h3 id={`c-${id}`}>
        의견
        {count ? <span className="talk__count">{count}</span> : null}
      </h3>
      <Loaded state={list} rows={2}>
        {(cs) =>
          cs.length === 0 && pinned.length === 0 ? (
            <p className="muted">{emptyLine ?? (ctx.isClient ? '궁금한 점이나 바라는 점을 남겨 주세요.' : '아직 남긴 의견이 없어요.')}</p>
          ) : (
            <ul className="talk__list drafts-scroll" role="list" ref={box}>
              {/* 고정 글과 의견을 시각 순으로 섞어 한 대화로 읽히게 한다 (광고주의 답은 그 앞에 오간 의견 뒤에). 시각이 없는 글(팀 메모)은 맨 앞 */}
              {[...pinned.map((p) => ({ t: p.at ? Date.parse(p.at) : 0, el: pin(p) })), ...cs.map((c) => ({ t: Date.parse(c.createdAt), el: said(c) }))]
                .sort((a, b) => a.t - b.t)
                .map((x) => x.el)}
            </ul>
          )
        }
      </Loaded>
      {writable && (
        // 입력칸·고르기·보내기를 한 상자에 묶는다 (메신저 입력창처럼)
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            act.run(async () => {
              // 고른 파일이 빠졌으면(다른 팀원이 '빼기') 그 id를 보내지 않는다: BE가 막아 매번 실패하고, 고르기 칸이 숨으면 고칠 길도 없다
              const target = about && about.options.some((o) => o.value === pick) ? { [about.field]: about.field === 'imageIndex' ? Number(pick) : pick } : {};
              const sent = body;
              await api.post(postUrl, { body: sent, ...target });
              // 보내는 동안 이어 쓴 글은 지우지 않는다 (#9-3): 보낸 글 그대로일 때만 비우고, 더 썼으면 보낸 앞부분만 뗀다
              setBody((now) => (now === sent ? '' : now.startsWith(sent) ? now.slice(sent.length).replace(/^\s+/, '') : now));
              list.reload();
            });
          }}
        >
          <label className="visually-hidden" htmlFor={`cb-${id}`}>
            남길 말
          </label>
          <textarea
            id={`cb-${id}`}
            // 단축키 c가 이 칸으로 커서를 옮긴다 (shell/Shortcuts.tsx data-shortcut)
            data-shortcut="comment"
            aria-keyshortcuts="C"
            className="composer__input"
            rows={2}
            placeholder={ctx.isClient ? '제작팀에게 남길 말' : '광고주와 팀이 함께 보는 말'}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              // 메신저처럼 Enter로 보낸다. 한글 조합 중의 Enter는 글자를 확정하는 키라 보내지 않는다
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              if (!act.busy && body.trim()) e.currentTarget.form?.requestSubmit();
            }}
          />
          <div className="composer__bar">
            {about && about.options.length > 1 && (
              <select className="composer__chip" aria-label={about.label} value={about.options.some((o) => o.value === pick) ? pick : ''}onChange={(e) => setPick(e.target.value)}>
                <option value="">{about.all}</option>
                {about.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            )}
            <span className="composer__hint">Enter 보내기 · Shift+Enter 줄바꿈</span>
            <button type="submit" className="composer__send" aria-label="남기기" disabled={act.busy || !body.trim()}>
              <Icon d={I.send} />
            </button>
          </div>
          {act.error && <ErrorLine text={act.error} />}
        </form>
      )}
    </section>
  );
}
