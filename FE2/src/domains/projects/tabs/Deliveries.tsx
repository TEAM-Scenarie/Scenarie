import { Link } from '../../../core/router';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../../../core/api';
import { listsChanged } from '../../../core/realtime';
import { bytes, day, dayTime } from '../../../core/labels';
import { askDiscard, ConfirmButton, Dialog, Empty, ErrorLine, Field, I, Icon, IconButton, Loaded, Menu, useAction, useLoad, type MenuItem, ConfirmDialog, type ConfirmAsk } from '../../../core/ui';
import type { Ctx } from '../Project';
import { Thumb, openOriginal } from './Thumb';
import { PhotoViewer } from '../../../core/PhotoViewer';
import { useRefreshOnFocus } from '../../../core/useRefreshOnFocus';
import { Talk, type TalkPinned } from './Talk';
import { copyText, download } from '../../../core/platform';

type DStatus = 'PREPARING' | 'SENT' | 'ACCEPTED' | 'REVISION_REQUESTED' | 'DISCARDED';
type Delivery = {
  id: string;
  round: number;
  title: string;
  note: string | null;
  internalNote?: string | null;
  status: DStatus;
  files: { id: string; originalName: string; mimeType: string; sizeBytes: number }[];
  sentAt: string | null;
  autoAcceptAt: string | null;
  autoAccepted: boolean;
  closedByTeam: boolean;
  decidedBy: { name: string } | null;
  decidedAt: string | null;
  decisionNote: string | null;
  createdBy: { name: string };
  sentBy: { name: string } | null;
};
// locked·lockedUntil: 비밀번호를 너무 많이 틀려 지금 확인이 막혀 있는지. "링크가 안 열려요" 문의에 답하려고 목록에 보인다 (API.md 공유 링크)
type ShareLink = {
  id: string;
  target: { title: string };
  active: boolean;
  expiresAt: string;
  hasPassword: boolean;
  locked: boolean;
  lockedUntil: string | null;
  viewCount: number;
  url?: string;
};

const D_LABEL: Record<DStatus, string> = {
  PREPARING: '준비 중 (광고주에게 아직 안 보여요)',
  SENT: '보냄 · 광고주 확인 대기',
  ACCEPTED: '수령 확인됨',
  REVISION_REQUESTED: '수정 요청',
  DISCARDED: '폐기한 회차',
};
// 광고주 본인 화면의 문구: 팀 문구('광고주가 ~')를 그대로 보이면 내 일이 남의 일처럼 읽힌다
const C_LABEL: Record<DStatus, string> = {
  ...D_LABEL,
  SENT: '확인해 주세요 · 수령 확인 또는 수정 요청',
  ACCEPTED: '수령 확인함',
  REVISION_REQUESTED: '고칠 점을 보냈어요. 제작팀이 다시 보내 줄 거예요',
};
const labelOf = (ctx: Ctx) => (ctx.isClient ? C_LABEL : D_LABEL);
// 답을 남긴 사람 이름. 광고주 화면에서 내가 쓴 말이면 '내가 남긴 말'로 (decidedBy는 이름만 와서 이름으로 견준다)
const whoSaid = (d: Delivery, ctx: Ctx) => (ctx.isClient && d.decidedBy?.name === ctx.me.name ? '내가 남긴 말' : d.decidedBy?.name ?? '남긴 말');

const isImage = (f: Delivery['files'][number]) => f.mimeType.startsWith('image/');

// 긴 글을 쓰다 실수로 창을 닫아 날리지 않게 한 번 묻는 문장 (Dialog의 dirty와 같은 문장)

/** 글칸에서 Ctrl+Enter(맥 ⌘+Enter)로 보낸다: 슬랙·리니어처럼 손을 키보드에서 떼지 않고 제출하게.
 *  requestSubmit은 required 검사는 거치지만 제출 단추의 disabled는 보지 않고, required는 공백만 있는 값도 통과시킨다.
 *  그래서 단추가 막고 있으면(빈 제목·공백뿐인 고칠 점·보내는 중) 단축키도 똑같이 막는다: 단추와 단축키의 규칙이 한 곳(단추의 disabled)에 있게 */
function submitOnCtrlEnter(e: KeyboardEvent<HTMLTextAreaElement>) {
  // 한글 조합 중(isComposing)의 Enter는 글자를 확정하는 키라 보내지 않는다: 마지막 글자가 빠진 채 제출됐다 (web.dev IME 안전 Enter 제출)
  if (e.nativeEvent.isComposing) return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    const form = e.currentTarget.form;
    if (form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled) return;
    form?.requestSubmit();
  }
}

export default function DeliveriesTab({ ctx }: { ctx: Ctx }) {
  const pid = ctx.project.id;
  const list = useLoad(() => api.get<Delivery[]>(`/projects/${pid}/deliveries`), [pid]);
  // 의견 글쓴이 옆 [광고주] 표시용 광고주 id 모음 (시안 탭과 같은 방법: 회차마다가 아니라 프로젝트마다 한 번 읽는다)
  const clients = useLoad(
    () => api.get<{ userId: string; role: 'ASSIGNEE' | 'CLIENT' }[]>(`/projects/${pid}/members`).then((ms) => new Set(ms.filter((m) => m.role === 'CLIENT').map((m) => m.userId))),
    [pid],
  );
  // 새 회차 칸의 처음 값. 수정 요청 카드의 '다음 회차'는 제목·팀 메모를 미리 채워 연다 (null이면 닫힘)
  const [creating, setCreating] = useState<DeliveryValues | null>(null);
  // 진행 중 회차(준비 중·보냄)가 있으면 새로 만들지 못하게 한다: BE가 409로 막는다 (API.md 납품).
  // 보낸 회차는 광고주가 답하거나(받음·수정 요청) 자동 확정·팀이 닫기로 끝나야 다음 회차가 열린다
  const blocked = !!list.data?.some((d) => d.status === 'PREPARING' || d.status === 'SENT');
  // '다음 회차' 단추를 걸 카드: 버린 회차는 화면에 없으니 남은 회차 중 마지막
  const lastRound = Math.max(0, ...(list.data ?? []).filter((d) => d.status !== 'DISCARDED').map((d) => d.round));
  // 공유 링크를 새로 만들면 아래 '만든 공유 링크' 표도 다시 불러오게 하는 신호 (새로고침 없이 바로 보이게)
  const [linksVer, setLinksVer] = useState(0);
  // 이 화면에서 한 번이라도 펼쳐 보인 회차 id. 보는 중에 지난 회차로 바뀌어도 접지 않으려고 기억한다 (아래 <details> 주석)
  const shownOpen = useRef(new Set<string>());
  // 접힌 지난 회차 중 사용자가 펼친 것. 펼치기 전에는 카드(파일 썸네일·의견 목록)를 그리지 않는다 (#1 — 접혀 있어도 회차마다 의견을 받았다)
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const team = !ctx.isClient;
  const reload = () => {
    list.reload();
    ctx.reload();
  };
  // 탭을 열어 둔 사이 광고주가 답하거나 기한이 지나 자동 확정될 수 있다: 돌아오면 최신으로
  useRefreshOnFocus(list.reload, { projectId: pid });
  const PREP_TIP = '준비 중인 회차는 보내거나 버리고, 보낸 회차는 광고주가 답하면 새로 만들 수 있어요';

  return (
    <div className="stack-xl">
      {team && ctx.canWrite && (
        <div className="bar">
          {/* 막혔으면 그 이유를 안내 문장 자리에 글자로 둔다: 말풍선(data-tip)은 hover 전용이라 휴대폰에서는 눌러도 아무 안내가 없다 */}
          <p className="muted">{blocked ? `${PREP_TIP}.` : '찍은 결과물을 회차로 묶어 보내요. 보내기 전에는 광고주에게 보이지 않아요.'}</p>
          <button
            type="button"
            className="btn"
            disabled={blocked}
            data-tip={blocked ? PREP_TIP : undefined}
            aria-label={blocked ? `새 회차 만들기, ${PREP_TIP}` : '새 회차 만들기'}
            onClick={() => setCreating({ title: '', note: '', internalNote: '' })}
          >
            <Icon d={I.plus} />
            회차
          </button>
        </div>
      )}
      <Loaded state={list} rows={3}>
        {(ds) => {
          const shown = ds.filter((d) => d.status !== 'DISCARDED');
          return shown.length === 0 ? (
            <Empty title="아직 납품한 결과물이 없어요" line={team ? '촬영이 끝나면 새 회차를 만들어 결과물을 올려요.' : '제작팀이 결과물을 보내면 여기에 보여요.'} />
          ) : (
            <div className="stack-xl">
              {shown.map((d) => {
                const card = (
                <DeliveryCard
                  d={d}
                  ctx={ctx}
                  clients={clients.data}
                  reload={reload}
                  onShared={() => setLinksVer((v) => v + 1)}
                  // 가장 마지막 회차가 수정 요청일 때만 '다음 회차'를 건다: 지난 회차 카드에서 또 만들면 같은 수정이 두 번 생긴다
                  onNext={
                    d.round === lastRound && !blocked
                      // 제목 앞에 'n회차'가 늘 붙어 보이므로 미리 채우는 이름에 번호를 또 넣지 않는다 ('4회차, 4회차 수정'이 되지 않게)
                      ? () => setCreating({ title: '수정본', note: '', internalNote: d.decisionNote ?? '' })
                      : undefined
                  }
                />
                );
                // 회차가 쌓이면 끝난 지난 회차(받음·고침 요청)는 접어 둔다: 지금 회차가 맨 아래로 밀려 스크롤만 길어지지 않게.
                // 가장 마지막 회차는 '다음 회차' 단추가 걸릴 수 있어 늘 펼친다. 지난번 고칠 점은 다음 회차를 만들 때 다시 보는 글이라 접힌 줄에도 남긴다
                const past = d.round !== lastRound && (d.status === 'ACCEPTED' || d.status === 'REVISION_REQUESTED');
                const keepOpen = !past || shownOpen.current.has(d.id);
                if (!past) shownOpen.current.add(d.id);
                return (
                  // 지난 회차로 바뀌어도 같은 <details> 모양을 지킨다: 감싸는 요소가 달라지면 카드가 새로 그려져
                  // 한 번만 보이는 공유 주소·쓰던 의견·열린 창이 사라진다. 지금 회차는 open으로 펼치고 소제목은 숨긴다.
                  // 보는 중에 지난 회차가 된 카드는 펼친 채 둔다: 접히면 안에 열린 창(공유 주소·팀 메모)이 안 보인 채 화면만 막힌다
                  <details
                    key={d.id}
                    className={past ? 'disclosure deliveries-past' : undefined}
                    open={keepOpen ? true : undefined}
                    onToggle={(e) => e.currentTarget.open && !unfolded.has(d.id) && setUnfolded((s) => new Set(s).add(d.id))}
                  >
                    <summary hidden={!past}>
                      <span>
                        {d.round}회차, {d.title}
                      </span>
                      <span className="muted">{d.autoAccepted || d.closedByTeam ? '받은 것으로 끝났어요' : labelOf(ctx)[d.status]}</span>
                      {d.decisionNote && (
                        <span className="deliveries-past__note">
                          {d.status === 'REVISION_REQUESTED' ? '고칠 점' : whoSaid(d, ctx)}: {d.decisionNote}
                        </span>
                      )}
                    </summary>
                    {(keepOpen || unfolded.has(d.id)) && card}
                  </details>
                );
              })}
            </div>
          );
        }}
      </Loaded>
      {team && ctx.canWrite && <ShareLinks pid={pid} ver={linksVer} />}
      {creating && (
        <DeliveryForm
          title="새 회차 만들기"
          submitLabel="만들기"
          initial={creating}
          onClose={() => setCreating(null)}
          submit={(v) => api.post(`/projects/${pid}/deliveries`, { title: v.title, note: v.note || undefined, internalNote: v.internalNote || undefined })}
          onDone={() => {
            setCreating(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

const PHOTO_PAGE = 6;

function DeliveryCard({
  d,
  ctx,
  clients,
  reload,
  onShared,
  onNext,
}: {
  d: Delivery;
  ctx: Ctx;
  clients?: Set<string>;
  reload: () => void;
  onShared: () => void;
  /** 있으면 수정 요청 카드에 '다음 회차' 단추를 건다 (마지막 회차이고 진행 중 회차가 없을 때만 탭이 넘긴다) */
  onNext?: () => void;
}) {
  const act = useAction();
  // 원본 열기·한꺼번에 받기는 올리기(act)와 따로 둔다: 같은 act를 쓰면 올리는 중에 사진을 열 때 그 일이 끝나며 busy가 풀려
  // 진행 문장이 사라지고 파일 고르기가 다시 열려 두 번째 올리기가 겹친다(중복·동시 올리기 제한)
  const view = useAction();
  // 납품 파일은 수십 MB라 오래 걸린다: 단추만 흐려지면 멈춘 줄 알고 창을 닫으므로 몇 번째인지 보여 준다 (자료 탭 Upload와 같은 문장)
  const [progress, setProgress] = useState('');
  const [answer, setAnswer] = useState<'accept' | 'revise' | null>(null);
  const [sharing, setSharing] = useState(false);
  // 크게 보기로 연 사진의 id (null = 닫힘). 번호로 들고 있으면 회차를 다시 읽어 파일이 늘거나 줄 때 말없이 다른 사진으로 바뀐다
  const [openId, setOpenId] = useState<string | null>(null);
  // 사진 격자는 한 쪽에 PHOTO_PAGE장씩: 수십 장 회차가 화면을 몇 장씩 밀어내지 않게 (번호는 회차 전체 순서 그대로)
  const [photoPage, setPhotoPage] = useState(0);
  const images = d.files.filter(isImage);
  // 사진만 모은 묶음 안의 순서. 연 사진이 지워지면 -1 → 창이 닫힌다
  const at = openId === null ? -1 : images.findIndex((x) => x.id === openId);
  const photoPages = Math.max(1, Math.ceil(images.length / PHOTO_PAGE));
  const pageAt = Math.min(photoPage, photoPages - 1); // 사진을 지워 쪽이 줄면 마지막 쪽으로
  const shown = at < 0 ? null : images[at];
  const [editing, setEditing] = useState(false);
  const [ask, setAsk] = useState<ConfirmAsk | null>(null);
  const team = !ctx.isClient;
  const writable = !ctx.project.archivedAt && ctx.project.status !== 'CLOSED';
  const preparing = d.status === 'PREPARING';
  // 의견 줄 맨 앞에 끼우는 고정 글. 고치기는 지금처럼 ⋯ 메뉴의 '고치기'·'팀 메모 고치기'에서
  const pinned: TalkPinned[] = [];
  if (d.note) pinned.push({ key: 'note', name: d.sentBy?.name ?? d.createdBy.name, label: '회차 설명', body: d.note, at: d.sentAt });
  if (team && d.internalNote) pinned.push({ key: 'memo', name: d.createdBy.name, label: '팀 메모', body: d.internalNote, team: true });
  if (d.decisionNote)
    pinned.push({
      key: 'decision',
      name: d.decidedBy?.name ?? '광고주',
      client: true,
      label: d.status === 'REVISION_REQUESTED' ? '고쳐 주세요' : '잘 받았어요',
      body: d.decisionNote,
      at: d.decidedAt,
    });

  const addFiles = (files: File[]) => {
    if (!files.length) return;
    let done = 0;
    let current = '';
    act
      .run(async () => {
        // 몇 개는 이미 올라갔을 수 있으니 실패해도 목록은 꼭 다시 불러온다 (안 그러면 '하나도 안 올라갔다'고 보고 다시 올려 중복이 생긴다)
        try {
          for (const [i, f] of files.entries()) {
            current = f.name;
            setProgress(`${files.length}개 중 ${i + 1}번째를 올리고 있어요`);
            const form = new FormData();
            form.append('file', f);
            await api.upload(`/deliveries/${d.id}/files`, form);
            done++;
          }
        } finally {
          setProgress('');
          reload();
        }
      })
      .then((ok) => !ok && done > 0 && act.setError((m) => `${done}개는 올렸고 ${current}에서 멈췄어요. ${m}`));
  };
  const zip = () =>
    view.run(async () => {
      const { url } = await api.get<{ url: string }>(`/deliveries/${d.id}/download`);
      await download(url, `${d.title}.zip`); // 서명 URL로 받기 (core/platform.ts: 데스크톱 앱은 저장 창)
    });
  const removeFile = (f: Delivery['files'][number]) =>
    team &&
    preparing &&
    writable && (
      // 자료 파일 탭의 '지우기'와 같은 DELETE /files/:fid라 똑같이 한 번 묻는다 (되돌릴 수 없고, 확인 창이 연타도 막는다)
      <ConfirmButton
        label={`${f.originalName} 빼기`}
        icon={I.trash}
        question={`파일 ${f.originalName}을 이 회차에서 뺄까요? 되돌릴 수 없어요.`}
        confirmLabel="빼기"
        onConfirm={() => api.del(`/files/${f.id}`).then(reload)}
      />
    );
  // 가끔 쓰는 일은 ⋯ 메뉴로 모아 단추 줄을 짧게 한다 (지우거나 닫는 일은 창에서 한 번 더 묻는다)
  const more: MenuItem[] = [];
  // 고치기: 제목·설명은 준비 중일 때만, 팀 메모는 보낸 뒤에도 (PATCH /deliveries/:did). 오타 하나로 회차를 버리고 번호를 날리지 않게
  if (team && ctx.canWrite) more.push({ label: preparing ? '고치기' : '팀 메모 고치기', icon: I.edit, onSelect: () => setEditing(true) });
  if (team && ctx.canWrite && (d.status === 'SENT' || d.status === 'ACCEPTED'))
    more.push({ label: '공유 링크 만들기', icon: I.link, disabled: act.busy, onSelect: () => setSharing(true) });
  // '팀이 닫기'는 MANAGER에게 보낸 회차마다 둔다: '응답할 수 있는 광고주'(정상 계정·인증 마침)는 참여자 목록만으로 알 수 없어
  // 미리 숨기면 인증 안 한 광고주만 남은 회차를 닫을 길이 없다. 답할 광고주가 있으면 BE의 409 문장을 확인 창이 보여 준다
  if (team && ctx.canManage && d.status === 'SENT')
    more.push({
      label: '팀이 닫기',
      icon: I.approve,
      onSelect: () =>
        setAsk({
          title: '팀이 닫기',
          question: '응답할 광고주가 없을 때만 닫을 수 있어요. 닫으면 수령 확인으로 기록돼요.',
          confirmLabel: '닫기',
          onConfirm: () => api.post(`/deliveries/${d.id}/close`, {}).then(reload),
        }),
    });
  if (team && preparing && ctx.canWrite)
    more.push({
      label: '이 회차 버리기',
      icon: I.trash,
      danger: true,
      onSelect: () =>
        setAsk({
          title: '이 회차 버리기',
          question: '보내기 전인 이 회차와 파일을 폐기해요. 되돌릴 수 없어요.',
          confirmLabel: '버리기',
          onConfirm: () => api.del(`/deliveries/${d.id}`).then(reload),
        }),
    });

  return (
    <article className="paper stack-lg">
      <div className="bar">
        <div className="stack-sm">
          <h3>
            {d.round}회차, {d.title}
          </h3>
          <p className={d.status === 'ACCEPTED' ? 'sealed' : 'muted'}>
            {d.autoAccepted ? '기한이 지나 자동으로 받은 것으로 했어요' : d.closedByTeam ? '답할 광고주가 없어 팀이 닫았어요' : labelOf(ctx)[d.status]}
            {d.status === 'SENT' && d.autoAcceptAt ? `. ${day(d.autoAcceptAt)}까지 답이 없으면 받은 것으로 해요` : ''}
          </p>
        </div>
        {d.files.length > 0 && (
          <IconButton icon={I.download} label="한꺼번에 받기" onClick={zip} disabled={view.busy} />
        )}
      </div>

      {d.files.length > 0 ? (
        <>
          {/* 사진은 작은 격자로 바로 보여 준다: 광고주가 하나씩 새 창으로 열지 않고 '받을지·고칠지'를 정하게.
              번호는 올린 순서 그대로 붙여 '3번 사진을 고쳐 주세요'처럼 고칠 점을 짚을 수 있게 한다 */}
          {d.files.some(isImage) && (
            <ul className="gallery deliveries-gallery" role="list">
              {d.files.map((f, i) => ({ f, i })).filter(({ f }) => isImage(f)).slice(pageAt * PHOTO_PAGE, (pageAt + 1) * PHOTO_PAGE).map(({ f, i }) => (
                <li key={f.id} className="gallery__item">
                  {/* 새 탭 대신 이 화면 안에서 크게 보고 넘겨 본다 (공유 링크 화면과 같은 PhotoViewer). 원본 새 탭은 그 창 안 아이콘으로만 */}
                  <button type="button" className="gallery__open" onClick={() => setOpenId(f.id)} aria-label={`${i + 1}번 ${f.originalName} 크게 보기`}>
                    {/* 격자는 400px 썸네일로 그린다. 납품 파일 응답에는 썸네일 여부가 없지만, 없으면 Thumb가 크게 보기용(없으면 원본)으로 대신 받는다.
                        예전엔 칸마다 원본(최대 500MB)을 받아 격자가 아주 느렸다 */}
                    <Thumb fileId={f.id} thumbnail alt="" />
                  </button>
                  {/* 끝 번호(_01·_02)가 잘려 같아 보이지 않게 CSS가 두 줄까지 보이고, 전체 이름은 title로 */}
                  <span className="gallery__name" title={f.originalName}>
                    <span className="deliveries-no">{i + 1}</span> {f.originalName}
                  </span>
                  <span className="gallery__meta">{bytes(f.sizeBytes)}</span>
                  {removeFile(f)}
                </li>
              ))}
            </ul>
          )}
          {photoPages > 1 && (
            <div className="pager">
              <IconButton icon={I.chevronLeft} label="이전 사진" disabled={pageAt === 0} onClick={() => setPhotoPage(pageAt - 1)} />
              <span className="muted">
                {pageAt + 1} / {photoPages}
              </span>
              <IconButton icon={I.chevronRight} label="다음 사진" disabled={pageAt >= photoPages - 1} onClick={() => setPhotoPage(pageAt + 1)} />
            </div>
          )}
          {/* 영상·zip은 미리 보기가 없으니 지금처럼 이름 줄로 둔다 */}
          {d.files.some((f) => !isImage(f)) && (
            <ul className="file-list" role="list">
              {d.files.map((f, i) => !isImage(f) && (
                <li key={f.id}>
                  <span className="deliveries-no">{i + 1}</span>
                  <button type="button" className="text-btn" onClick={() => view.run(() => openOriginal(f.id))}>
                    {f.originalName}
                  </button>
                  <span className="muted">{bytes(f.sizeBytes)}</span>
                  {removeFile(f)}
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p className="muted">아직 올린 파일이 없어요.</p>
      )}

      {writable && (
        <div className="actions actions--start">
          {team && preparing && ctx.canWrite && (
            <>
              <label className="btn btn--quiet">
                <input
                  type="file"
                  multiple
                  className="visually-hidden"
                  disabled={act.busy}
                  onChange={(e) => {
                    addFiles([...(e.target.files ?? [])]);
                    e.target.value = ''; // 같은 파일을 다시 골라도 올라가게 (실패한 파일을 다시 고르는 경우)
                  }}
                />
                <Icon d={I.upload} />
                <span role="status">{progress || '파일 올리기'}</span>
              </label>
              <button
                type="button"
                className="btn"
                disabled={act.busy || d.files.length === 0}
                title={d.files.length === 0 ? '파일을 하나 이상 올려야 보낼 수 있어요' : undefined}
                // 보내면 광고주에게 메일이 가고 그 뒤로는 파일을 바꿀 수 없다(준비 중에만 됨): 무엇이 나가는지 보여 주고 한 번 묻는다
                onClick={() =>
                  setAsk({
                    title: '광고주에게 보내기',
                    question: `${d.round}회차, 파일 ${d.files.length}개를 광고주에게 보내요. 광고주에게 메일이 가고, 보낸 뒤에는 파일을 바꿀 수 없어요.`,
                    confirmLabel: '보내기',
                    onConfirm: () => api.post(`/deliveries/${d.id}/send`, {}).then(reload),
                  })
                }
              >
                <Icon d={I.send} />
                광고주에게 보내기
              </button>
            </>
          )}
          {/* 수정 요청을 받은 뒤 할 일을 카드 안에 둔다: 맨 위 단추를 찾지 않아도 고칠 점을 팀 메모로 옮긴 새 회차가 열린다 */}
          {team && ctx.canWrite && d.status === 'REVISION_REQUESTED' && onNext && (
            <button type="button" className="btn" onClick={onNext}>
              <Icon d={I.plus} />
              다음 회차
            </button>
          )}
          {more.length > 0 && <Menu label={`${d.round}회차 더 보기`} items={more} align="start" />}
          {ctx.isClient && d.status === 'SENT' && (
            <>
              <button type="button" className="btn" onClick={() => setAnswer('accept')}>
                <Icon d={I.approve} />
                잘 받았어요
              </button>
              <button type="button" className="btn btn--quiet" onClick={() => setAnswer('revise')}>
                <Icon d={I.edit} />
                고쳐 주세요
              </button>
            </>
          )}
        </div>
      )}
      {act.error && <ErrorLine text={act.error} />}
      {view.error && <ErrorLine text={view.error} />}
      <PhotoViewer
        at={shown ? at : null}
        count={images.length}
        title={shown?.originalName ?? ''}
        onAt={(i) => setOpenId(i === null ? null : images[i].id)}
        extra={shown && <IconButton icon={I.external} label={`${shown.originalName} 원본 열기`} data-tip="원본 열기" disabled={view.busy} onClick={() => view.run(() => openOriginal(shown.id))} />}
      >
        {/* key: 다음 사진으로 넘기면 앞 사진을 지우고 새로 받는다 (Thumb가 fileId마다 서명 URL을 받는다) */}
        {shown && <Thumb key={shown.id} fileId={shown.id} thumbnail={false} alt={shown.originalName} />}
      </PhotoViewer>

      {answer && (
        <Answer
          kind={answer}
          onClose={() => setAnswer(null)}
          onSubmit={(note) =>
            api.post(`/deliveries/${d.id}/${answer === 'accept' ? 'accept' : 'request-revision'}`, answer === 'accept' ? (note ? { note } : {}) : { note }).then(() => {
              setAnswer(null);
              listsChanged();
              reload();
            })
          }
        />
      )}
      {sharing && (
        <CreateShareLink
          path={`/deliveries/${d.id}/share-links`}
          onClose={() => setSharing(false)}
          // 창은 닫지 않는다: 한 번만 보이는 주소를 만든 그 창 안에서 복사하게 하고, 닫기는 사람이 한다
          onDone={onShared}
        />
      )}
      {editing && (
        <DeliveryForm
          title={`${d.round}회차 고치기`}
          submitLabel="저장하기"
          initial={{ title: d.title, note: d.note ?? '', internalNote: d.internalNote ?? '' }}
          internalOnly={!preparing}
          onClose={() => setEditing(false)}
          // 빈 칸은 null로 보내 지운다 (API: note·internalNote가 null이면 지움). 보낸 뒤에는 팀 메모만 바꿀 수 있어 그것만 보낸다
          submit={(v) =>
            api.patch(
              `/deliveries/${d.id}`,
              preparing ? { title: v.title, note: v.note.trim() || null, internalNote: v.internalNote.trim() || null } : { internalNote: v.internalNote.trim() || null },
            )
          }
          onDone={() => {
            setEditing(false);
            reload();
          }}
        />
      )}
      {/* 회차 의견: 설명(팀→광고주)·팀 메모(팀만)·광고주의 답을 맨 앞 고정 글로 두고, 그 아래에 서로 남긴 의견이 이어진다.
          버린 회차는 BE가 의견을 막고(409) 광고주는 보내기 전 회차를 볼 수 없다 */}
      {d.status !== 'DISCARDED' && (
        <Talk
          id={d.id}
          ctx={ctx}
          clients={clients}
          listUrl={`/deliveries/${d.id}/comments`}
          postUrl={`/deliveries/${d.id}/comments`}
          delUrl={(cid) => `/delivery-comments/${cid}`}
          writable={writable}
          pinned={pinned}
          emptyLine={ctx.isClient ? '받은 결과물에 궁금한 점이나 바라는 점을 남겨 주세요.' : '아직 남긴 의견이 없어요.'}
          about={{
            field: 'fileId',
            all: '회차 전체',
            label: '어느 파일에 대한 말인가요',
            // 의견은 늘 전체에 남긴다 (사진·파일 고르기 칸을 뺐다: 기록을 남기기 편하게). 예전에 고른 의견의 표시(tag)는 그대로 보인다
            options: [],
            tag: (c) => {
              if (!c.fileId) return null;
              const i = d.files.findIndex((f) => f.id === c.fileId);
              const f = d.files[i];
              // 그 사이 뺀 파일이면 이름을 모른다
              if (!f) return <span className="talk__tag">빠진 파일</span>;
              const label = `${i + 1}. ${f.originalName}`;
              // 사진이면 눌러서 그 사진을 바로 크게 본다 (위 PhotoViewer)
              return isImage(f) ? (
                <button type="button" className="talk__tag talk__tag--link" onClick={() => setOpenId(f.id)} title={`${f.originalName} 크게 보기`}>
                  {label}
                </button>
              ) : (
                <span className="talk__tag">{label}</span>
              );
            },
          }}
        />
      )}
      <ConfirmDialog ask={ask} onClose={() => setAsk(null)} />
    </article>
  );
}

/** 복사 결과를 버튼 글자로 알려 준다. 비보안 주소(http)·권한 거부에서는 clipboard가 없거나 거절되므로 직접 복사하라고 안내한다 */
function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  // 2초 뒤 되돌리는 타이머는 effect가 맡는다: 연달아 누르면 앞 타이머가 뒤 '복사했어요'를 일찍 지우고, 창을 닫은 뒤에도 돌지 않게
  useEffect(() => {
    if (state !== 'done') return;
    const t = setTimeout(() => setState('idle'), 2000);
    return () => clearTimeout(t);
  }, [state]);
  const copy = () =>
    // clipboard가 아예 없는 환경(TypeError)도 같은 실패로 다루려고 then 안에서 부른다
    Promise.resolve()
      .then(() => copyText(text))
      .then(
        () => setState('done'),
        () => setState('failed'),
      );
  return (
    <>
      <IconButton icon={state === 'done' ? I.check : I.copy} label={state === 'done' ? '복사했어요' : '복사하기'} onClick={copy} />
      <span className="visually-hidden" role="status">
        {state === 'done' ? '복사했어요' : ''}
      </span>
      {state === 'failed' && <ErrorLine text="복사하지 못했어요. 주소를 직접 골라 복사해 주세요." />}
    </>
  );
}

/**
 * 공유 링크 만들기: 열리는 기간과 비밀번호를 고른다 (POST {path} { expiresInDays, password? }).
 * path = 납품 회차 /deliveries/:did/share-links 또는 승인된 시안 /draft-versions/:vid/share-links (시안 탭도 같은 창을 쓴다)
 */
export function CreateShareLink({ path, onClose, onDone }: { path: string; onClose: () => void; onDone: () => void }) {
  const [days, setDays] = useState(30);
  const [password, setPassword] = useState('');
  const act = useAction();
  // 만든 링크: 있으면 같은 창이 완료 단계로 바뀐다. 카드 아래에 띄우면 접힌 지난 회차에서는 접을 때 주소가 사라졌다
  const [made, setMade] = useState<ShareLink | null>(null);
  if (made?.url)
    return (
      <Dialog open title="공유 링크를 만들었어요" onClose={onClose}>
        <div className="stack" role="status">
          <p>
            링크 주소는 이 창에서만 확인할 수 있어요. 닫기 전에 복사해 두세요. {dayTime(made.expiresAt)}까지 열려요.
            {made.hasPassword && ' 비밀번호는 받는 사람에게 따로 알려 주세요.'}
          </p>
          <div className="copy">
            <input className="input" readOnly value={made.url} aria-label="공유 링크" onFocus={(e) => e.currentTarget.select()} />
            <CopyButton text={made.url} />
          </div>
          <div className="actions">
            <button type="button" className="btn" onClick={onClose}>
              확인
            </button>
          </div>
        </div>
      </Dialog>
    );
  return (
    <Dialog open title="공유 링크 만들기" onClose={onClose} dirty={!!password || days !== 30 || act.busy}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (act.busy) return;
          // 서버는 비밀번호를 앞뒤 공백까지 그대로 저장한다. 끝에 붙은 공백은 칸에서 보이지 않아, 받은 사람이 같은 글자를 넣어도
          // 계속 틀리다 잠길 수 있다: 앞뒤 공백을 잘라 보내고, 길이 검사(4~64자)도 자른 값으로 한다(공백만 4칸이 비밀번호가 되지 않게)
          const pw = password.trim();
          if (password && pw.length < 4) return act.setError('비밀번호는 공백을 빼고 4자 이상 써 주세요.');
          act.run(async () => {
            setMade(await api.post<ShareLink>(path, { expiresInDays: days, ...(pw && { password: pw }) }));
            onDone();
          });
        }}
      >
        <p className="muted">로그인하지 않은 사람도 이 링크로 볼 수 있어요.</p>
        <Field label="열리는 기간">
          <select className="input" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>7일</option>
            <option value={30}>30일</option>
            <option value={90}>90일</option>
          </select>
        </Field>
        <Field label="비밀번호 (선택)" help="중요한 결과물이면 숫자 4자리보다 긴 비밀번호를 권해요. 비밀번호는 다시 볼 수 없어요.">
          <input className="input" type="text" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} minLength={4} maxLength={64} />
        </Field>
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" disabled={act.busy} onClick={() => (password || days !== 30 ? askDiscard(onClose) : onClose())}>
            취소
          </button>
          <button type="submit" className="btn" disabled={act.busy}>
            <Icon d={I.link} />
            만들기
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function Answer({ kind, onClose, onSubmit }: { kind: 'accept' | 'revise'; onClose: () => void; onSubmit: (note: string) => Promise<unknown> }) {
  const [note, setNote] = useState('');
  const act = useAction();
  const accept = kind === 'accept';
  const dirty = !!note.trim();
  return (
    <Dialog open title={accept ? '잘 받았어요' : '무엇을 고칠까요'} onClose={onClose} dirty={dirty}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (act.busy) return;
          act.run(() => onSubmit(note.trim()));
        }}
      >
        <Field label={accept ? '메모 (선택)' : '수정할 내용'} help={accept ? '받으면 이 회차가 끝나요.' : '예: 3번 사진의 그림자를 줄여 주세요. Ctrl+Enter로 보낼 수 있어요.'}>
          <textarea className="input" value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={submitOnCtrlEnter} required={!accept} autoFocus />
        </Field>
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={() => (dirty ? askDiscard(onClose) : onClose())}>
            취소
          </button>
          <button type="submit" className="btn" disabled={act.busy || (!accept && !note.trim())}>
            <Icon d={accept ? I.approve : I.send} />
            {accept ? '받았다고 알리기' : '고쳐 달라고 보내기'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

type DeliveryValues = { title: string; note: string; internalNote: string };

/** 회차 만들기와 고치기가 같은 칸을 쓴다. internalOnly면 보낸 뒤라 광고주에게 보이는 제목·설명은 잠그고 팀 메모만 고친다 */
function DeliveryForm({
  title: heading,
  submitLabel,
  initial = { title: '', note: '', internalNote: '' },
  internalOnly = false,
  submit,
  onClose,
  onDone,
}: {
  title: string;
  submitLabel: string;
  initial?: DeliveryValues;
  internalOnly?: boolean;
  submit: (v: DeliveryValues) => Promise<unknown>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [title, setTitle] = useState(initial.title);
  const [note, setNote] = useState(initial.note);
  const [internalNote, setInternalNote] = useState(initial.internalNote);
  const act = useAction();
  const dirty = title !== initial.title || note !== initial.note || internalNote !== initial.internalNote;
  return (
    <Dialog open title={heading} onClose={onClose} dirty={dirty}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (act.busy) return;
          act.run(() => submit({ title, note, internalNote })).then((ok) => ok && onDone());
        }}
      >
        <Field label="회차 이름" help={internalOnly ? '보낸 뒤에는 바꿀 수 없어요.' : '예: 최종본'}>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} required disabled={internalOnly} autoFocus={!internalOnly} />
        </Field>
        <Field label="광고주 전달 사항 (선택)" help={internalOnly ? '보낸 뒤에는 바꿀 수 없어요.' : '광고주 화면과 공유 링크에 보여요.'}>
          <textarea className="input" value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={submitOnCtrlEnter} disabled={internalOnly} />
        </Field>
        <Field label="팀 메모 (선택)" help="광고주는 볼 수 없어요.">
          <textarea className="input" value={internalNote} onChange={(e) => setInternalNote(e.target.value)} onKeyDown={submitOnCtrlEnter} autoFocus={internalOnly} />
        </Field>
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions">
          <button type="button" className="btn btn--quiet" onClick={() => (dirty ? askDiscard(onClose) : onClose())}>
            취소
          </button>
          <button type="submit" className="btn" disabled={act.busy || !title.trim()}>
            <Icon d={submitLabel === '만들기' ? I.plus : I.save} />
            {submitLabel}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * 프로젝트의 공유 링크 목록 (열어 본 수·닫히는 날·링크 닫기).
 * 납품 탭 아래에서는 접힌 칸으로, 설정 탭 '공유 링크' 칸(inline)에서는 펼친 채로 쓴다 — 같은 목록을 두 벌 만들지 않는다
 */
export function ShareLinks({ pid, ver = 0, inline = false, createFrom }: { pid: string; ver?: number; inline?: boolean; createFrom?: { to: string; label: string } }) {
  // 접혀 있는 동안은 받지 않는다 (#12-4): 처음 펼칠 때 받고, 그 뒤에는 새 링크를 만들 때(ver)마다 다시 받는다
  const [opened, setOpen] = useState(false);
  const open = inline || opened;
  const links = useLoad(() => (open ? api.get<ShareLink[]>(`/projects/${pid}/share-links`) : Promise.resolve([])), [pid, ver, open]);
  const list = (
      <Loaded state={links} rows={2}>
        {(ls) =>
          ls.length === 0 ? (
            <div className="stack-sm">
              <p className="muted">아직 만든 공유 링크가 없어요. 승인된 시안이나 납품 회차의 ⋯ 메뉴에서 만들 수 있어요.</p>
              {createFrom && <Link className="btn btn--quiet" to={createFrom.to}>{createFrom.label}</Link>}
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">무엇을</th>
                  <th scope="col">조회 수</th>
                  <th scope="col">만료일</th>
                  <th scope="col">
                    <span className="visually-hidden">할 일</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {ls.map((l) => (
                  <tr key={l.id}>
                    <td>
                      {l.target.title}
                      {l.hasPassword && <span className="muted"> (비밀번호)</span>}
                    </td>
                    <td className="num">{l.viewCount}번</td>
                    <td>
                      {l.active ? dayTime(l.expiresAt) : '닫혔어요'}
                      {l.active && l.locked && l.lockedUntil && <p className="muted">비밀번호를 여러 번 틀려 {dayTime(l.lockedUntil)}까지 잠겼어요</p>}
                    </td>
                    <td>
                      {l.active && (
                        // 닫으면 광고주에게 보낸 주소가 곧바로 막히고 다시 열 수 없다(새 주소를 만들어야 함): 한 번 묻는다
                        <ConfirmButton
                          // '닫기'만 쓰면 확인 창 머리의 창 닫기 단추와 이름이 같아, 창만 닫으려다 링크를 취소할 수 있다: '링크 닫기'로 구분한다
                          label={`${l.target.title} 링크 닫기`}
                          icon={I.linkOff}
                          question={`${l.target.title} 공유 링크를 닫을까요? 닫으면 이 주소로는 더 열 수 없어요.`}
                          confirmLabel="링크 닫기"
                          onConfirm={() => api.del(`/share-links/${l.id}`).then(links.reload)}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </Loaded>
  );
  return inline ? (
    <div className="stack-sm"><p className="muted">여기에서는 조회 수와 만료 상태를 확인하고 링크를 닫을 수 있어요. 주소는 링크를 만드는 창에서 복사해 주세요.</p>{list}</div>
  ) : (
    <details className="disclosure" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>만든 공유 링크</summary>
      {list}
    </details>
  );
}
