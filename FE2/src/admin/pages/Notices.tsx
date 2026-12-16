// 사이트 공지: 관리자가 써서 사용자 사이트 홈에 띄우는 공지 (BE /api/notices, admin-ops.controller.ts · domains/site-notices).
//   보이는 방식: 홈 띠 · 창(홈에 들어올 때) · 둘 다.  받는 사람: 요금제 판별(비우면 모두).  기간: 한국 날짜, 끝 날짜 포함.
//   본문은 마크다운(.md 파일 문법 대부분, core/markdown.ts — 도구 줄·MD 불러오기·도움말은 BodyEditor), 아래에 그림·링크를 순서대로 붙인다. 영상은 유튜브 주소를 링크로 건다 (화면 안 플레이어 없음).
//   오른쪽(좁은 화면은 아래) 미리 보기는 사용자 홈과 같은 컴포넌트(core/NoticeContent)라 보이는 그대로 나간다.
// 쓰기·고치기·지우기는 운영·소유자만 (나머지 역할은 목록만 본다). 모두 감사 기록에 남는다 (notice.create·update·delete)
import { useRef, useState } from 'react';
import { DateSelect } from '../../core/DateSelect';
import { NoticeContent, type NoticeEmbed, type NoticeImageSizes } from '../../core/NoticeContent';
import { openExternal, reportPlatformError } from '../../core/platform';
import { ConfirmDialog, Dialog, Empty, ErrorLine, Field, I, Icon, IconButton, Loaded, useAction, useLoad, type ConfirmAsk } from '../../core/ui';
import { admin, num, when } from '../api';
import { Chip, Head } from '../parts';
import { can } from '../roles';
import { useMe } from '../session';
import { EDITION_ICON } from './Codes';
import type { Edition } from '../../core/labels';

type Display = 'BANNER' | 'POPUP' | 'BOTH' | 'HOME_TAB';
type Notice = {
  id: string;
  title: string;
  body: string;
  display: Display;
  audience: string[];
  startsOn: string | null;
  endsOn: string | null;
  priority: number;
  dismissible: boolean;
  cta: { label: string; url: string } | null;
  embeds: NoticeEmbed[];
  imageSizes: NoticeImageSizes;
  active: boolean;
  createdBy: string;
  updatedAt: string;
  dismissed: number;
};

const DISPLAY: [Display, string][] = [
  ['BANNER', '홈 배너'],
  ['POPUP', '창'],
  ['BOTH', '띠 + 창'],
  ['HOME_TAB', '홈 공지 탭'],
];
const EDITIONS = ['FREE', 'PRO', 'MAX', 'ENTERPRISE'];
const imageUrl = (id: string) => `/api/notice-images/${id}`;
// 미리 보기의 링크: 관리자 화면 안에서는 옮기지 않는다. 바깥 주소만 새 창으로 열어 확인한다
const previewLink = (url: string) => {
  if (!url.startsWith('/')) void openExternal(url).catch(reportPlatformError);
};

/** 기간 글: '11. 20. ~ 12. 31.' · '12. 31.까지' · '항상' */
const period = (n: Notice) => {
  const d = (s: string) => s.slice(5).replace('-', '. ') + '.';
  if (n.startsOn && n.endsOn) return `${d(n.startsOn)} ~ ${d(n.endsOn)}`;
  if (n.startsOn) return `${d(n.startsOn)}부터`;
  if (n.endsOn) return `${d(n.endsOn)}까지`;
  return '기간 없음';
};

export default function Notices() {
  const me = useMe();
  const canEdit = can(me.role, 'notices');
  const d = useLoad(() => admin.get<Notice[]>('/notices'), []);
  const [edit, setEdit] = useState<Notice | 'new' | null>(null);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const remove = (n: Notice) =>
    setAsk({
      title: '공지 지우기',
      question: `'${n.title}' 공지를 지울까요? 첨부한 이미지도 함께 지워지고 되돌릴 수 없어요. 잠시 숨기려면 '공지 게시'를 해제해 주세요.`,
      confirmLabel: '지우기',
      onConfirm: () => admin.del(`/notices/${n.id}`).then(d.reload),
    });

  return (
    <>
      <Head en="Site notices" title="사이트 공지" lead="사용자 홈에 배너나 팝업으로 표시할 공지를 작성해요. 이미지·링크도 붙일 수 있어요. 영상은 유튜브 링크로 첨부할 수 있어요.">
        {canEdit && (
          <button type="button" className="btn" onClick={() => setEdit('new')}>
            <Icon d={I.plus} />
            공지 쓰기
          </button>
        )}
      </Head>
      <Loaded state={d} rows={3}>
        {(list) =>
          list.length === 0 ? (
            <Empty title="공지가 없어요" line="새 기능·점검·이벤트 안내를 써서 사용자 홈에 띄워 보세요." />
          ) : (
            <ul className="notice-list">
              {list.map((n) => (
                <li key={n.id} className="notice-list__row">
                  <button type="button" className="notice-list__item" onClick={() => canEdit && setEdit(n)} disabled={!canEdit}>
                    <span className="notice-list__head">
                      <b>{n.title}</b>
                      {n.active ? <Chip tone="olive">켜짐</Chip> : <Chip tone="stone">꺼짐</Chip>}
                      <Chip tone="honey">{DISPLAY.find(([k]) => k === n.display)?.[1]}</Chip>
                      <Chip tone="stone">{n.audience.length ? n.audience.join('·') : '모두'}</Chip>
                    </span>
                    <span className="notice-list__body muted">{n.body}</span>
                    <small className="muted">
                      {period(n)} · 중요도 {n.priority} · 첨부 자료 {n.embeds.length}개 · {n.dismissible ? `다시 보지 않기 ${num(n.dismissed)}명` : '닫기 없음'} ·{' '}
                      {n.createdBy} · {when(n.updatedAt)}
                    </small>
                  </button>
                  {canEdit && <IconButton icon={I.trash} label={`${n.title} 지우기`} tone="danger" onClick={() => remove(n)} />}
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
      {edit && <NoticeDialog notice={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onSaved={d.reload} />}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </>
  );
}

function NoticeDialog({ notice, onClose, onSaved }: { notice: Notice | null; onClose: () => void; onSaved: () => void }) {
  const init = {
    title: notice?.title ?? '',
    body: notice?.body ?? '',
    display: notice?.display ?? ('BANNER' as Display),
    audience: notice?.audience ?? [],
    startsOn: notice?.startsOn ?? '',
    endsOn: notice?.endsOn ?? '',
    priority: String(notice?.priority ?? 0),
    dismissible: notice?.dismissible ?? true,
    ctaLabel: notice?.cta?.label ?? '',
    ctaUrl: notice?.cta?.url ?? '',
    active: notice?.active ?? true,
    embeds: notice?.embeds ?? [],
  };
  const [v, setV] = useState(init);
  const set = (patch: Partial<typeof init>) => setV((o) => ({ ...o, ...patch }));
  const setEmbed = (i: number, row: NoticeEmbed) => set({ embeds: v.embeds.map((e, j) => (j === i ? row : e)) });
  const move = (i: number, by: -1 | 1) => {
    const list = [...v.embeds];
    [list[i], list[i + by]] = [list[i + by], list[i]];
    set({ embeds: list });
  };
  // 미리 보기 그림 크기: 저장된 것 + 이번에 올린 것. 고칠 값(v)이 아니라서 따로 둔다 (dirty 비교에 끼지 않게)
  const [sizes, setSizes] = useState<NoticeImageSizes>(notice?.imageSizes ?? {});
  const act = useAction();
  const upload = useAction();
  const dirty = JSON.stringify(v) !== JSON.stringify(init);
  // 빈 칸 안내: 브라우저 기본 말풍선("이 항목을 입력하세요.") 대신 앱의 오류 줄로 (모양·말투를 앱 전체와 맞춘다). 저장을 누른 뒤에만 보인다
  const [tried, setTried] = useState(false);
  const missing = { title: !v.title.trim(), body: !v.body.trim() };
  // 좁은 화면에서는 쓰기와 미리 보기를 탭으로 번갈아 본다 (넓은 화면은 둘 다 한 화면에)
  const [view, setView] = useState<'edit' | 'preview'>('edit');

  const save = () => {
    setTried(true);
    if (missing.title || missing.body) return;
    const body = {
      title: v.title.trim(),
      body: v.body.trim(),
      display: v.display,
      audience: v.audience,
      startsOn: v.startsOn || null,
      endsOn: v.endsOn || null,
      priority: Number(v.priority) || 0,
      dismissible: v.dismissible,
      ctaLabel: v.ctaLabel.trim() || null,
      ctaUrl: v.ctaUrl.trim() || null,
      embeds: v.embeds,
      active: v.active,
    };
    void act
      .run(() => (notice ? admin.put(`/notices/${notice.id}`, body) : admin.post('/notices', body)))
      .then((ok) => {
        if (!ok) return;
        onSaved();
        onClose();
      });
  };

  const preview = {
    body: v.body,
    embeds: v.embeds,
    imageSizes: sizes,
    cta: v.ctaLabel.trim() && v.ctaUrl.trim() ? { label: v.ctaLabel.trim(), url: v.ctaUrl.trim() } : null,
  };
  const uploadImage = (file: File, then: (id: string) => void) =>
    void upload.run(() =>
      admin.upload<{ id: string; width: number; height: number }>('/notice-images', file).then((r) => {
        setSizes((o) => ({ ...o, [r.id]: { width: r.width, height: r.height } }));
        then(r.id);
      }),
    );

  return (
    <Dialog open title={notice ? '사이트 공지 고치기' : '사이트 공지 쓰기'} onClose={onClose} dirty={dirty}>
      {/* noValidate: 빈 칸은 아래 오류 줄로 알린다 (브라우저 말풍선을 쓰지 않는다) */}
      <form
        className="notice-editor"
        data-view={view}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div className="notice-editor__tabs" role="group" aria-label="쓰기·미리 보기">
          <button type="button" aria-pressed={view === 'edit'} onClick={() => setView('edit')}>
            쓰기
          </button>
          <button type="button" aria-pressed={view === 'preview'} onClick={() => setView('preview')}>
            미리 보기
          </button>
        </div>

        {/* 1. 내용: 제목·본문(마크다운) */}
        <section className="notice-card notice-editor__content" aria-labelledby="nc-content">
          <h3 id="nc-content">내용</h3>
          <Field label="제목" error={tried && missing.title ? '제목을 적어 주세요.' : undefined}>
            <input className="input" maxLength={100} value={v.title} onChange={(e) => set({ title: e.target.value })} />
          </Field>
          <BodyEditor
            value={v.body}
            onChange={(body) => set({ body })}
            error={tried && missing.body ? '내용을 적어 주세요.' : undefined}
            onImage={(file, insert) => uploadImage(file, (id) => insert(`![이미지 설명](image:${id})`))}
            imageBusy={upload.busy}
          />
        </section>

        <div className="notice-editor__side">
          {/* 2. 보이는 곳: 작은 홈 화면 그림으로 어디에 뜨는지 보여 주는 선택 카드 (글자 '홈 띠·창'만으로는 알기 어려웠다) */}
          <section className="notice-card" aria-labelledby="nc-where">
            <h3 id="nc-where">보이는 곳</h3>
            <div className="notice-where" role="radiogroup" aria-labelledby="nc-where">
              {WHERE.map(([k, label, line]) => (
                <label key={k} className="notice-where__opt">
                  <input type="radio" name="display" className="visually-hidden" checked={v.display === k} onChange={() => set({ display: k })} />
                  <span className={`notice-where__pic notice-where__pic--${k.toLowerCase()}`} aria-hidden="true">
                    <i className="bar" />
                    <i className="pop" />
                    <i className="tab" />
                  </span>
                  <b>{label}</b>
                  <small>{line}</small>
                </label>
              ))}
            </div>
          </section>

          {/* 3. 받는 사람·기간·중요도·닫기 허용·켜기 */}
          <section className="notice-card" aria-labelledby="nc-who">
            <h3 id="nc-who">받는 사람·기간·설정</h3>
            <div className="notice-who" role="group" aria-label="받는 요금제">
              <button type="button" className="notice-chip" aria-pressed={v.audience.length === 0} onClick={() => set({ audience: [] })}>
                모두
              </button>
              {EDITIONS.map((e) => {
                const on = v.audience.includes(e);
                return (
                  <button
                    key={e}
                    type="button"
                    className={`notice-chip notice-chip--${e.toLowerCase()}`}
                    aria-pressed={on}
                    onClick={() => set({ audience: on ? v.audience.filter((x) => x !== e) : [...v.audience, e] })}
                  >
                    <Icon d={e === 'FREE' ? FREE_ICON : EDITION_ICON[e as Edition]} />
                    {e}
                  </button>
                );
              })}
            </div>
            <div className="notice-editor__row">
              <DateSelect label="시작 (비우면 바로)" value={v.startsOn} onChange={(x) => set({ startsOn: x })} />
              <DateSelect label="끝 (비우면 계속)" value={v.endsOn} onChange={(x) => set({ endsOn: x })} />
            </div>
            <div className="notice-editor__row notice-editor__checks">
              <label className="check">
                <input type="checkbox" checked={v.dismissible} onChange={(e) => set({ dismissible: e.target.checked })} />
                사용자에게 공지 숨기기 허용
              </label>
              <label className="check">
                <input type="checkbox" checked={v.active} onChange={(e) => set({ active: e.target.checked })} />
                공지 게시
              </label>
              {/* 중요도: 여러 공지가 함께 뜰 때 위에 올 순서. 자주 바꾸지 않아 작은 칸으로 끝에 둔다 */}
              <label className="check notice-editor__prio-wrap">
                중요도
                <input
                  className="input num notice-editor__prio"
                  inputMode="numeric"
                  aria-label="우선순위 (숫자가 클수록 위에 표시)"
                  title="큰 것이 위"
                  value={v.priority}
                  onChange={(e) => set({ priority: e.target.value.replace(/[^\d-]/g, '') })}
                />
              </label>
            </div>
          </section>

          {/* 4. 단추·붙임 */}
          <section className="notice-card" aria-labelledby="nc-more">
            <h3 id="nc-more">버튼·첨부 자료</h3>
            <div className="notice-editor__row">
              <Field label="버튼 문구">
                <input className="input" maxLength={30} placeholder="예: 보러 가기" value={v.ctaLabel} onChange={(e) => set({ ctaLabel: e.target.value })} />
              </Field>
              <Field label="버튼 링크">
                <input className="input" maxLength={500} placeholder="/projects 또는 https://…" value={v.ctaUrl} onChange={(e) => set({ ctaUrl: e.target.value })} />
              </Field>
            </div>
            {v.embeds.map((e, i) => (
              <div key={i} className="notice-embed">
                <Icon d={e.kind === 'image' ? I.image : I.link} />
                {e.kind === 'image' ? (
                  <>
                    <img src={imageUrl(e.image)} alt="" className="notice-embed__thumb" />
                    <input className="input" maxLength={100} placeholder="이미지 설명 (스크린리더용)" value={e.alt} onChange={(ev) => setEmbed(i, { ...e, alt: ev.target.value })} />
                  </>
                ) : (
                  <>
                    <input className="input" maxLength={100} placeholder="링크 이름" value={e.title} onChange={(ev) => setEmbed(i, { ...e, title: ev.target.value })} />
                    <input className="input" maxLength={500} placeholder="https://… 또는 /help" value={e.url} onChange={(ev) => setEmbed(i, { ...e, url: ev.target.value })} />
                  </>
                )}
                <IconButton icon={I.chevronLeft} label="위로" className="notice-embed__up" disabled={i === 0} onClick={() => move(i, -1)} />
                <IconButton icon={I.chevronRight} label="아래로" className="notice-embed__down" disabled={i === v.embeds.length - 1} onClick={() => move(i, 1)} />
                <IconButton icon={I.close} label="빼기" onClick={() => set({ embeds: v.embeds.filter((_, j) => j !== i) })} />
              </div>
            ))}
            <div className="notice-editor__row notice-editor__checks">
              {v.embeds.length < 6 && (
                <>
                  <label className="btn btn--quiet btn--small" aria-busy={upload.busy}>
                    <Icon d={I.image} />
                    {upload.busy ? '올리는 중' : `이미지 첨부 ${v.embeds.length}/6`}
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      className="visually-hidden"
                      disabled={upload.busy}
                      onChange={(ev) => {
                        const file = ev.target.files?.[0];
                        ev.target.value = '';
                        if (file) uploadImage(file, (id) => set({ embeds: [...v.embeds, { kind: 'image', image: id, alt: '' }] }));
                      }}
                    />
                  </label>
                  <button type="button" className="btn btn--quiet btn--small" onClick={() => set({ embeds: [...v.embeds, { kind: 'link', title: '', url: '' }] })}>
                    <Icon d={I.link} />
                    링크 붙이기
                  </button>
                </>
              )}
            </div>
            {upload.error && <ErrorLine text={upload.error} />}
          </section>
        </div>

        {/* 미리 보기: 사용자 홈과 같은 컴포넌트. 넓은 화면은 오른쪽 칸, 좁은 화면은 '미리 보기' 탭 */}
        <section className="notice-card notice-editor__preview" aria-label="미리 보기">
          <small className="muted">미리 보기</small>
          <b>{v.title || '제목'}</b>
          <NoticeContent notice={preview} imageUrl={imageUrl} openLink={previewLink} />
        </section>

        {act.error && <ErrorLine text={act.error} />}
        <div className="actions notice-editor__foot">
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            취소
          </button>
          <button type="submit" className="btn" disabled={act.busy || upload.busy} aria-busy={act.busy}>
            저장
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const FREE_ICON = 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z'; // 빈 동그라미 (판 배지와 같은 그림)
// 보이는 곳 선택 카드: [값, 이름, 한 줄 설명]. 그림(notice-where__pic)은 CSS로 그린 작은 홈 화면 모형
const WHERE: [Display, string, string][] = [
  ['BANNER', '홈 배너', '홈 상단 배너'],
  ['POPUP', '창', '홈 접속 시 팝업'],
  ['BOTH', '띠 + 창', '둘 다'],
  // 띠·창으로 띄우지 않고 홈 [최근 알림 | 공지]의 '공지' 탭 목록에만 둔다 (닫아도 사라지지 않는 오래 두는 안내)
  ['HOME_TAB', '홈 공지 탭', '홈 공지 목록'],
];

const MD_MAX_BYTES = 50 * 1024; // .md 불러오기 상한 (본문 최대 20,000자보다 넉넉한 크기)
const BODY_MAX = 20000; // BE SiteNoticeDto body 최대 길이와 같다

/**
 * 본문 편집: 마크다운 도구 줄(커서 자리에 넣기) + .md 파일 불러오기 + 문법 도움말.
 * 도구 단추는 선택한 글자를 감싸거나(굵게·기울임·링크), 줄 앞에 기호를 붙이거나(제목·목록), 틀을 넣는다(표·코드 블록).
 * 글자 입력·한글 조합은 textarea가 그대로 처리한다: 단추는 클릭으로만 움직여 조합 중 Enter와 엉키지 않는다
 */
function BodyEditor({
  value,
  onChange,
  error,
  onImage,
  imageBusy,
}: {
  value: string;
  onChange: (v: string) => void;
  error?: string;
  onImage: (file: File, insert: (text: string) => void) => void;
  imageBusy: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [fileError, setFileError] = useState('');
  // 고친 글을 넣고 커서·선택을 원하는 자리로 돌려놓는다 (React가 값을 바꾼 다음 프레임에)
  const apply = (next: string, selStart: number, selEnd = selStart) => {
    onChange(next.slice(0, BODY_MAX));
    requestAnimationFrame(() => {
      const t = ref.current;
      if (!t) return;
      t.focus();
      t.setSelectionRange(selStart, selEnd);
    });
  };
  const range = (): [number, number] => {
    const t = ref.current;
    return t ? [t.selectionStart, t.selectionEnd] : [value.length, value.length];
  };
  // 선택을 before…after로 감싼다. 선택이 없으면 안내 글자를 넣고 그 글자를 선택해 둔다 (바로 덮어 쓰게)
  const wrap = (before: string, after: string, hint: string) => {
    const [a, b] = range();
    const mid = value.slice(a, b) || hint;
    apply(value.slice(0, a) + before + mid + after + value.slice(b), a + before.length, a + before.length + mid.length);
  };
  // 커서가 있는 줄(선택한 줄들) 앞에 기호를 붙인다
  const prefix = (mark: string) => {
    const [a, b] = range();
    const start = value.lastIndexOf('\n', a - 1) + 1;
    const block = value
      .slice(start, b)
      .split('\n')
      .map((l) => mark + l)
      .join('\n');
    apply(value.slice(0, start) + block + value.slice(b), start + block.length);
  };
  // 틀 넣기: 앞을 빈 줄로 떼어 다른 문단과 붙지 않게
  const insert = (text: string) => {
    const [a, b] = range();
    const before = value.slice(0, a);
    const pad = before && !before.endsWith('\n\n') ? (before.endsWith('\n') ? '\n' : '\n\n') : '';
    apply(before + pad + text + '\n' + value.slice(b), a + pad.length + text.length);
  };
  // 도구 단추: [이름, 단추 글자, 동작 키]. 동작은 누를 때 run에서 고른다 (그리는 동안 ref를 만지지 않게)
  const tools: [string, string, string][] = [
    ['굵게', 'B', 'bold'],
    ['기울임', 'I', 'italic'],
    ['제목', 'H', 'heading'],
    ['목록', '•', 'list'],
    ['링크', '↗', 'link'],
    ['표', '▦', 'table'],
    ['코드', '</>', 'code'],
  ];
  const run = (key: string) => {
    if (key === 'bold') wrap('**', '**', '굵은 글자');
    else if (key === 'italic') wrap('_', '_', '기울인 글자');
    else if (key === 'heading') prefix('## ');
    else if (key === 'list') prefix('- ');
    else if (key === 'link') wrap('[', '](https://)', '링크 글자');
    else if (key === 'table') insert('| 항목 | 내용 |\n| --- | --- |\n| 예 | 설명 |');
    else insert('```\n코드\n```');
  };
  const loadFile = (file: File) => {
    setFileError('');
    if (file.size > MD_MAX_BYTES) return setFileError('50KB까지의 .md 파일만 불러올 수 있어요.');
    void file.text().then((text) => {
      const t = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n');
      // 쓰던 글이 있으면 덮지 않고 커서 자리에 넣는다 (실수로 지우지 않게)
      if (value.trim()) insert(t);
      else apply(t, 0);
    });
  };
  return (
    <div className="field notice-body">
      <div className="notice-body__bar">
        <span className="field__label">본문</span>
        <div className="notice-body__tools" role="toolbar" aria-label="마크다운 넣기">
          {tools.map(([label, glyph, key]) => (
            <button key={label} type="button" className="notice-tool" title={label} aria-label={label} onClick={() => run(key)}>
              {glyph}
            </button>
          ))}
          <label className="notice-tool" title="그림 넣기" aria-busy={imageBusy}>
            <Icon d={I.image} />
            <span className="visually-hidden">그림 넣기</span>
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="visually-hidden"
              disabled={imageBusy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) onImage(f, insert);
              }}
            />
          </label>
          <label className="notice-tool notice-tool--text" title="MD 파일 불러오기">
            <Icon d={I.upload} />
            MD 불러오기
            <input
              type="file"
              accept=".md,.markdown,text/markdown,text/plain"
              className="visually-hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) loadFile(f);
              }}
            />
          </label>
          <details className="notice-help">
            <summary className="notice-tool" title="쓸 수 있는 문법">
              ?
            </summary>
            <div className="notice-help__pop">
              <b>쓸 수 있는 마크다운</b>
              <span>
                <code># 제목</code> <code>## 작은 제목</code>
              </span>
              <span>
                <code>**굵게**</code> <code>_기울임_</code> <code>~~취소~~</code> <code>`코드`</code>
              </span>
              <span>
                <code>- 목록</code> <code>1. 번호</code> <code>- [ ] 할 일</code>
              </span>
              <span>
                <code>&gt; 인용</code> <code>---</code> <code>```코드 블록```</code>
              </span>
              <span>
                <code>| 표 | 칸 |</code> <code>[글자](https://…)</code>
              </span>
              <small className="muted">링크는 https·사이트 안 주소만, 그림은 이 화면에서 올린 것만 보여요. HTML 태그는 글자로 보여요.</small>
            </div>
          </details>
        </div>
      </div>
      <textarea
        ref={ref}
        className="input notice-body__text"
        rows={12}
        maxLength={BODY_MAX}
        aria-label="본문 (마크다운)"
        aria-invalid={!!error || undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <small className="muted notice-body__count">
        {value.length.toLocaleString('ko-KR')} / {BODY_MAX.toLocaleString('ko-KR')}자
      </small>
      {(error || fileError) && <ErrorLine text={error || fileError} />}
    </div>
  );
}
