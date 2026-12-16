import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../../../core/api';
import { bytes, day } from '../../../core/labels';
import { ConfirmButton, Empty, ErrorLine, I, Icon, IconButton, Loaded, Tabs, useAction, useLoad } from '../../../core/ui';
import type { Ctx } from '../Project';
import { PersonName } from '../../../core/PersonName';
import { Thumb, openOriginal } from './Thumb';
import { useRefreshOnFocus } from '../../../core/useRefreshOnFocus';
import { PhotoViewer } from '../../../core/PhotoViewer';

type FileItem = {
  id: string;
  kind: 'PRODUCT_PHOTO' | 'REFERENCE' | 'ETC';
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  hasThumbnail: boolean;
  uploadedBy: { userId: string; name: string };
  createdAt: string;
};
/** 휴지통 한 칸 (GET /projects/:pid/trash): 파일 목록 한 칸 + 언제·누가 지웠는지, 정리까지 남은 날, 내가 되살릴 수 있는지 */
type TrashItem = FileItem & { deletedAt: string; deletedBy: { userId: string; name: string } | null; daysLeft: number; canRestore: boolean };

/** 사진 칸(제품·참고)이 받는 형식. PDF는 문서(ETC)로만 올린다 (BE file-type.ts PHOTO_EXTS와 같다) */
const PHOTO_ACCEPT = 'image/jpeg,image/png,image/webp,image/heic';
const KINDS = [
  { value: 'PRODUCT_PHOTO', label: '제품 사진', help: '찍을 제품이 잘 보이는 사진', icon: I.image, accept: PHOTO_ACCEPT, types: '사진(jpg, png, webp, heic)' },
  { value: 'REFERENCE', label: '참고 사진', help: '이런 느낌으로 찍고 싶은 사진', icon: I.sparkles, accept: PHOTO_ACCEPT, types: '사진(jpg, png, webp, heic)' },
  { value: 'ETC', label: '문서', help: '안내서·로고 같은 문서와 PDF', icon: I.fileText, accept: `${PHOTO_ACCEPT},application/pdf`, types: 'PDF나 사진' },
] as const;
const KIND_LABEL = Object.fromEntries(KINDS.map((k) => [k.value, k.label])) as Record<FileItem['kind'], string>;

type View = 'ALL' | FileItem['kind'];
type Layout = 'grid' | 'rows';
/** 크게 보기·목록 보기는 사람마다 취향이라 이 기기에 기억한다 (사생활 모드 등에서 저장이 막혀도 기본값으로 동작) */
const LAYOUT_KEY = 'scenarie.files.layout';
const readLayout = (): Layout => {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'rows' ? 'rows' : 'grid';
  } catch {
    return 'grid';
  }
};

export default function FilesTab({ ctx }: { ctx: Ctx }) {
  const pid = ctx.project.id;
  const files = useLoad(() => api.get<FileItem[]>(`/projects/${pid}/files`), [pid]);
  const canUpload = !ctx.project.archivedAt && ctx.project.status !== 'CLOSED';
  // 원본 열기 실패(지워진 파일·권한 등)를 빈 화면 대신 오류 문장으로 보여 주려고
  const open = useAction();
  // 팀원·광고주가 올린 새 자료가 탭으로 돌아오면 바로 보이게
  useRefreshOnFocus(files.reload, { projectId: pid });
  // 여러 개 골라 한꺼번에 지우기·종류 옮기기 (휴지통은 프로젝트 설정 > 휴지통으로 옮겼다)
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const bulk = useAction();
  const canEdit = (f: FileItem) => canUpload && (f.uploadedBy.userId === ctx.me.id || ctx.canManage);
  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  // 고른 것 중 지금 목록에 있는 것만 (다른 사람이 지운 것은 빠진다)
  const pickedFiles = (files.data ?? []).filter((f) => picked.has(f.id));
  /** 고른 파일마다 같은 요청. 일부가 실패해도 나머지는 하고, 끝나면 목록을 다시 읽고 고르기를 푼다 */
  const each = (fn: (f: FileItem) => Promise<unknown>) =>
    bulk.run(async () => {
      const results = await Promise.allSettled(pickedFiles.map(fn));
      setPicked(new Set());
      files.reload();
      const failed = results.filter((x) => x.status === 'rejected').length;
      if (failed) throw new Error(`${pickedFiles.length}개 중 ${failed}개는 하지 못했어요.`);
    });
  const [view, setView] = useState<View>('ALL');
  const [layout, setLayoutState] = useState<Layout>(readLayout);
  // 전체 보기에서 묶음마다 몇 줄씩: 화면 높이로 줄 수 예산을 정해 묶음 수로 나눈다 (세 묶음이 꽉 차도 창 스크롤이 생기지 않게).
  // 560px = 머리글·단계 판·탭·묶음 제목 몫, 48px = 목록 한 줄(app.css .files-split .file-row)
  const [rowBudget, setRowBudget] = useState(() => budgetFor(innerHeight));
  useEffect(() => {
    const on = () => setRowBudget(budgetFor(innerHeight));
    addEventListener('resize', on);
    return () => removeEventListener('resize', on);
  }, []);
  // 사진은 새 탭(서명 URL)으로 나가지 않고 이 화면 위 창에서 크게 보고 넘겨 본다. 넘기는 차례는 화면에 보이는 차례(전체 = 종류별 묶음 순)
  // 번호가 아니라 id로 든다: 다시 읽어 앞에 사진이 생기거나 지워져도 보던 사진이 말없이 바뀌지 않게 (지워지면 -1 → 창이 닫힌다)
  const [openId, setOpenId] = useState<string | null>(null);
  const isImage = (f: FileItem) => f.mimeType.startsWith('image/');
  const images = (files.data ? (view === 'ALL' ? KINDS.flatMap((k) => files.data!.filter((f) => f.kind === k.value)) : files.data.filter((f) => f.kind === view)) : []).filter(isImage);
  const at = openId === null ? -1 : images.findIndex((x) => x.id === openId);
  const viewing = at < 0 ? null : images[at];
  const setLayout = (l: Layout) => {
    setLayoutState(l);
    try {
      localStorage.setItem(LAYOUT_KEY, l);
    } catch {
      /* 저장이 막혀도 이번 화면에서는 바뀐다 */
    }
  };

  const item = (f: FileItem) => {
    const canDelete = canEdit(f);
    // 고르기 칸: 지우거나 옮길 수 있는 파일에만 (내가 올린 것, 관리자는 전부)
    const pick = canDelete && (
      <input type="checkbox" className="file-pick" aria-label={`${f.originalName} 고르기`} checked={picked.has(f.id)} onChange={() => toggle(f.id)} />
    );
    const preview = (
      // 문서(PDF 등)는 브라우저가 여는 원본으로, 사진은 화면 안 창으로
      <button
        type="button"
        className="gallery__open"
        onClick={() => (isImage(f) ? setOpenId(f.id) : open.run(() => openOriginal(f.id)))}
        aria-label={`${f.originalName} ${isImage(f) ? '크게 보기' : '열기'}`}
      >
        {isImage(f) ? (
          <Thumb fileId={f.id} thumbnail={f.hasThumbnail} alt="" width={f.width ?? undefined} height={f.height ?? undefined} />
        ) : (
          <span className="thumb thumb--doc">{f.mimeType.split('/')[1]?.toUpperCase()}</span>
        )}
      </button>
    );
    const remove = canDelete && (
      <ConfirmButton
        label={`${f.originalName} 지우기`}
        icon={I.trash}
        question={`파일 ${f.originalName}을 휴지통으로 옮겨요. 30일 안에 되살릴 수 있어요.`}
        confirmLabel="지우기"
        onConfirm={() =>
          api.del(`/files/${f.id}`).then(() => files.reload())
        }
      />
    );
    return layout === 'grid' ? (
      <li key={f.id} className={picked.has(f.id) ? 'gallery__item is-picked' : 'gallery__item'}>
        {pick}
        {preview}
        <span className="gallery__name">{f.originalName}</span>
        <span className="gallery__meta">
          <PersonName person={f.uploadedBy} />, {day(f.createdAt)}, {bytes(f.sizeBytes)}
        </span>
        {remove}
      </li>
    ) : (
      // 목록 보기: 작은 미리보기 + 이름 + 종류·올린 사람·날짜·크기를 한 줄에 (파일 탐색기의 자세히 보기처럼)
      <li key={f.id} className={picked.has(f.id) ? 'file-row has-pick is-picked' : 'file-row has-pick'}>
        {pick || <span />}
        {preview}
        <span className="file-row__name">{f.originalName}</span>
        <span className="file-row__meta muted">
          {view === 'ALL' && `${KIND_LABEL[f.kind]} · `}
          <PersonName person={f.uploadedBy} /> · {day(f.createdAt)} · {bytes(f.sizeBytes)}
        </span>
        <span className="file-row__end">{remove}</span>
      </li>
    );
  };

  // 여러 개 골랐을 때만 나오는 줄: 몇 개 · 다른 종류로 옮기기 · 지우기 · 모두 고르기 · 풀기
  const editable = (files.data ?? []).filter((f) => (view === 'ALL' || f.kind === view) && canEdit(f));
  const allPhotos = pickedFiles.every((f) => f.mimeType.startsWith('image/'));
  const bulkBar = picked.size > 0 && (
    <div className="files-bulk" role="toolbar" aria-label="고른 자료">
      <b>{pickedFiles.length}개 골랐어요</b>
      {/* '제품 사진(으)로'처럼 조사를 괄호로 붙이면 어색했다: '옮기기' 다음에 종류 이름만 둔다 */}
      <span className="files-bulk__label">옮기기</span>
      {KINDS.map(
        (k) =>
          // 사진 칸(제품·참고)으로는 사진만 옮길 수 있다 (PDF가 섞이면 그 칸 단추를 숨긴다, BE도 막는다).
          // 고른 것이 모두 이미 그 종류면 눌러도 바뀌는 게 없으니 숨긴다
          (k.value === 'ETC' || allPhotos) && !pickedFiles.every((f) => f.kind === k.value) && (
            <button
              key={k.value}
              type="button"
              className="btn btn--quiet btn--small"
              disabled={bulk.busy}
              onClick={() => void each((f) => (f.kind === k.value ? Promise.resolve() : api.patch(`/files/${f.id}`, { kind: k.value })))}
            >
              <Icon d={k.icon} /> {k.label}
            </button>
          ),
      )}
      <ConfirmButton
        label="고른 자료 지우기"
        icon={I.trash}
        question={`고른 자료 ${pickedFiles.length}개를 휴지통으로 옮겨요. 30일 안에 프로젝트 설정 > 휴지통에서 되살릴 수 있어요.`}
        confirmLabel="지우기"
        onConfirm={() => each((f) => api.del(`/files/${f.id}`))}
      />
      <span className="files-bulk__end">
        {picked.size < editable.length && (
          <button type="button" className="text-btn" onClick={() => setPicked(new Set(editable.map((f) => f.id)))}>
            모두 고르기
          </button>
        )}
        <button type="button" className="text-btn" onClick={() => setPicked(new Set())}>
          선택 풀기
        </button>
      </span>
    </div>
  );

  // blanks: 쪽 넘김의 마지막 쪽이 덜 찼을 때 채우는 빈 줄 수 (나눔선만 보여 아래 묶음이 올라오지 않게)
  const group = (list: FileItem[], blanks = 0) => (
    <ul className={layout === 'grid' ? 'gallery' : 'file-rows'} role="list">
      {list.map(item)}
      {Array.from({ length: blanks }, (_, i) => (
        <li key={`blank-${i}`} className={layout === 'grid' ? 'gallery__item gallery__item--blank' : 'file-row file-row--blank'} aria-hidden="true" />
      ))}
    </ul>
  );

  return (
    // 올리기(왼쪽 3) | 올린 자료 확인(오른쪽 7)으로 나란히. 올릴 권한이 없으면 목록만 한 칸
    <div className={canUpload ? 'stack-xl files-split' : 'stack-xl'}>
      {canUpload && <Upload pid={pid} preset={view === 'ALL' ? undefined : view} onDone={files.reload} collapsible={!!files.data?.length} />}
      {open.error && <ErrorLine text={open.error} />}
      <Loaded state={files} rows={3}>
        {(list) => {
          const shown = view === 'ALL' ? list : list.filter((f) => f.kind === view);
          return list.length === 0 ? (
            // 다 지워 목록이 비어도 휴지통 입구는 남겨야 되살릴 수 있다
            <Empty title="아직 올린 자료가 없어요" line="제품 사진·참고 사진·문서 속 그림을 올리면 시안을 만들 때 써요." />
          ) : (
            <div className="stack">
              <div className="toolbar">
                <Tabs
                  label="자료 종류"
                  idPrefix="files-tab"
                  panelId="files-panel"
                  value={view}
                  onChange={setView}
                  items={[
                    { key: 'ALL' as View, label: '전체', count: list.length, icon: I.list },
                    ...KINDS.map((k) => ({ key: k.value as View, label: k.label, count: list.filter((f) => f.kind === k.value).length, icon: k.icon })),
                  ]}
                />
                {/* 휴지통은 보기 방식이 아니라서 '보기 방식' 묶음 밖 옆자리에 둔다 (화면 낭독기가 보기 방식 중 하나로 읽지 않게) */}
                <span className="files-tools">
                  <div className="view-switch" role="group" aria-label="보기 방식">
                    <IconButton icon={I.grid} label="크게 보기" aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')} />
                    <IconButton icon={I.rows} label="목록으로 보기" aria-pressed={layout === 'rows'} onClick={() => setLayout('rows')} />
                  </div>
                </span>
              </div>
              {bulk.error && <ErrorLine text={bulk.error} />}
              <div role="tabpanel" id="files-panel" aria-labelledby={`files-tab-${view}`}>
                {shown.length === 0 ? (
                  <p className="muted">아직 올린 {KIND_LABEL[view as FileItem['kind']]} 없어요.</p>
                ) : view === 'ALL' ? (
                  // 전체에서는 종류별 소제목으로 묶어 둔다 (한 화면에서 사진과 문서가 섞여 보이지 않게)
                  <div className="stack-xl">
                    {KINDS.map((k, _, all) => {
                      const g = list.filter((f) => f.kind === k.value);
                      const groups = all.filter((x) => list.some((f) => f.kind === x.value)).length;
                      // 묶음마다 최대 5줄, 화면이 낮거나 묶음이 많으면 그보다 적게 (최소 2줄)
                      const size = Math.max(2, Math.min(5, Math.floor(rowBudget / groups)));
                      return (
                        g.length > 0 && (
                          <section key={k.value} className="stack">
                            {/* 전체에서는 종류마다 최대 5개씩(화면 높이에 맞춰), 넘치면 제목 옆 < > 로 넘긴다 (한 화면에 세 묶음이 다 들어오게) */}
                            <Paged
                              list={g}
                              size={size}
                              head={
                                <h3>
                                  {k.label} <span className="count">{g.length}</span>
                                </h3>
                              }
                            >
                              {group}
                            </Paged>
                          </section>
                        )
                      );
                    })}
                  </div>
                ) : (
                  group(shown)
                )}
              </div>
              {/* 고른 자료 줄은 목록 아래 화면 바닥에 붙어 뜬다: 목록 위에 끼우면 고르는 순간 사진들이 아래로 밀렸다 */}
              {bulkBar}
            </div>
          );
        }}
      </Loaded>
      <PhotoViewer at={viewing ? at : null} count={images.length} title={viewing?.originalName ?? ''} onAt={(i) => setOpenId(i === null ? null : images[i].id)}>
        {/* key: 다음 사진으로 넘기면 앞 사진을 지우고 새로 받는다 (Thumb가 fileId마다 서명 URL을 받는다) */}
        {viewing && <Thumb key={viewing.id} fileId={viewing.id} thumbnail={false} alt={viewing.originalName} />}
      </PhotoViewer>
    </div>
  );
}

/** 프로젝트 설정 > 휴지통 칸 (예전엔 자료 탭의 휴지통 단추 창) */
export function TrashSection({ ctx }: { ctx: Ctx }) {
  const pid = ctx.project.id;
  const trash = useLoad(() => api.get<TrashItem[]>(`/projects/${pid}/trash`), [pid]);
  useRefreshOnFocus(trash.reload, { projectId: pid });
  const canRestore = !ctx.project.archivedAt && ctx.project.status !== 'CLOSED';
  return <Loaded state={trash} rows={3}>{(list) => <Trash list={list} canRestore={canRestore} onRestored={trash.reload} />}</Loaded>;
}

/**
 * 휴지통: 지운 자료(미리보기·이름·지운 사람·남은 날)와 되살리기·바로 지우기.
 * 되살리기는 BE canRestore(올린 사람 또는 MANAGER 이상)이고, 보관·종료된 프로젝트는 BE가 409로 막으니 단추부터 숨긴다.
 * 미리보기는 지운 파일이라 원본·썸네일이 열리지 않을 수 있어 종류 글자 칸으로 보인다
 */
function Trash({ list, canRestore, onRestored }: { list: TrashItem[]; canRestore: boolean; onRestored: () => void }) {
  const act = useAction();
  if (list.length === 0) return <p className="muted">휴지통이 비었어요.</p>;
  return (
    <div className="stack">
      <p className="muted">지운 지 30일이 지나면 완전히 사라져요.</p>
      {/* 단추가 말없이 사라지면 고장으로 보이니, 되살릴 수 없는 까닭을 한 줄 적는다 */}
      {!canRestore && <p className="muted">보관·종료된 프로젝트에서는 되살릴 수 없어요.</p>}
      {list.some((f) => f.canRestore) && (
        <div className="actions actions--start">
          <ConfirmButton
            label="휴지통 비우기"
            icon={I.trash}
            question={`내가 지울 수 있는 자료 ${list.filter((f) => f.canRestore).length}개를 지금 완전히 지워요. 되살릴 수 없어요.`}
            confirmLabel="완전히 지우기"
            onConfirm={() => Promise.allSettled(list.filter((f) => f.canRestore).map((f) => api.del(`/files/${f.id}/purge`))).then(onRestored)}
          />
          <span className="muted">휴지통 비우기</span>
        </div>
      )}
      <ul className="file-rows" role="list">
        {list.map((f) => (
          <li key={f.id} className="file-row">
            <span className="thumb thumb--doc">{f.mimeType.split('/')[1]?.toUpperCase()}</span>
            <span className="file-row__name">{f.originalName}</span>
            <span className="file-row__meta muted">
              {KIND_LABEL[f.kind]} · 지운 사람: {f.deletedBy ? <PersonName person={f.deletedBy} /> : '알 수 없음'} · {f.daysLeft > 0 ? `${f.daysLeft}일 남음` : '곧 사라짐'}
            </span>
            <span className="file-row__end">
              {canRestore && f.canRestore && (
                <IconButton icon={I.undo} label={`${f.originalName} 되살리기`} disabled={act.busy} onClick={() => void act.run(() => api.post(`/files/${f.id}/restore`).finally(onRestored))} />
              )}
              {/* 바로 지우기: 30일을 기다리지 않고 완전히 지운다 (되살리기와 같은 사람만, 보관된 프로젝트에서도 비울 수 있다) */}
              {f.canRestore && (
                <ConfirmButton
                  label={`${f.originalName} 바로 지우기`}
                  icon={I.trash}
                  question={`${f.originalName}을 지금 완전히 지워요. 되살릴 수 없어요.`}
                  confirmLabel="완전히 지우기"
                  onConfirm={() => api.del(`/files/${f.id}/purge`).then(onRestored)}
                />
              )}
            </span>
          </li>
        ))}
      </ul>
      {act.error && <ErrorLine text={act.error} />}
    </div>
  );
}

/** collapsible: 자료가 이미 있으면 큰 올리기 칸을 접을 수 있게 한다(처음엔 펼침). 자료를 보러 온 사람이 매번 큰 칸을 지나 스크롤하지 않게.
 *  자료가 없을 땐 올리기가 이 탭의 첫 할 일이라 접기 없이 둔다. 접어도 펼치면 끌어다 놓기는 그대로다 */
function Upload({ pid, preset, onDone, collapsible = false }: { pid: string; preset?: FileItem['kind']; onDone: () => void; collapsible?: boolean }) {
  const [picked, setKind] = useState<FileItem['kind']>('PRODUCT_PHOTO');
  // 종류 탭을 보고 있으면 그 종류로 올린다 (문서 탭에서 올린 PDF가 제품 사진으로 가지 않게). 전체 탭이면 고른 값
  const kind = preset ?? picked;
  const k = KINDS.find((x) => x.value === kind)!;
  const [progress, setProgress] = useState('');
  const act = useAction();

  const send = (list: FileList | null) => {
    if (!list?.length) return;
    const files = [...list];
    // 사진 칸에 PDF를 고르면 보내기 전에 막는다 (BE도 415로 거절한다). 끌어다 놓기는 accept를 지나칠 수 있어 여기서도 본다
    const pdf = kind !== 'ETC' && files.find((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
    if (pdf) {
      act.setError(`${pdf.name}: PDF는 '문서'로 올려 주세요. ${k.label}에는 사진만 올릴 수 있어요.`);
      return;
    }
    let done = 0;
    act
      .run(async () => {
        // 몇 개는 이미 올라갔을 수 있으니 실패해도 목록은 꼭 다시 불러온다 (안 그러면 '하나도 안 올라갔다'고 보고 다시 올려 중복이 생긴다)
        try {
          for (const [i, file] of files.entries()) {
            setProgress(`${files.length}개 중 ${i + 1}번째를 올리고 있어요`);
            const form = new FormData();
            form.append('kind', kind);
            form.append('file', file);
            await api.upload(`/projects/${pid}/files`, form);
            done++;
          }
        } finally {
          setProgress('');
          onDone();
        }
      })
      .then((ok) => !ok && done > 0 && act.setError((m) => `${done}개는 올렸고 ${files[done].name}에서 멈췄어요. ${m}`));
  };

  const heading = <h3 id="upload-title">{preset ? `${k.label} 올리기` : '자료 올리기'}</h3>;
  // details/section을 바꿔도 Upload 자신의 상태(올리는 중·오류)는 이 컴포넌트에 있어 유지된다. open은 처음 값만 주고 그 뒤 접고 펴기는 브라우저에 맡긴다
  const Box = collapsible ? 'details' : 'section';
  // 올리는 중에는 접히지 않게 다시 편다. 접어 두면 진행("n번째")과 중간 실패 줄이 접힌 칸 안에 숨어 다 올라간 줄 안다.
  // 올리기가 끝날 때까지 펼쳐져 있으니 끝에 뜨는 오류 줄도 보인다. 파일 고르기·끌어다 놓기는 칸 안에 있어 접힌 채로는 시작할 수 없다
  const keepOpen = (e: React.SyntheticEvent<HTMLElement>) => {
    const el = e.currentTarget as HTMLDetailsElement;
    if (act.busy && !el.open) el.open = true;
  };
  return (
    <Box
      className={collapsible ? 'panel stack disclosure' : 'panel stack'}
      aria-labelledby="upload-title"
      {...(collapsible && { open: true, onToggle: keepOpen })}
    >
      {collapsible ? <summary>{heading}</summary> : heading}
      {!preset && (
        <div className="choice-cards" role="radiogroup" aria-label="무슨 자료인가요">
          {KINDS.map((x) => (
            <label key={x.value} className="choice-card">
              <input type="radio" name="kind" checked={picked === x.value} onChange={() => setKind(x.value)} />
              <span className="choice-card__title">{x.label}</span>
              <span className="choice-card__help">{x.help}</span>
            </label>
          ))}
        </div>
      )}
      <label className="drop">
        <input
          type="file"
          multiple
          accept={k.accept}
          onChange={(e) => {
            send(e.target.files);
            e.target.value = ''; // 같은 파일을 다시 골라도 올라가게 (실패한 파일을 다시 고르는 경우). send가 먼저 목록을 복사해 두므로 비워도 된다
          }}
          disabled={act.busy}
        />
        <span className="drop__title">
          <Icon d={I.upload} />
          {act.busy ? progress : '파일 고르기'}
        </span>
        <span className="drop__help">{k.types}, 한 개에 20MB까지 올릴 수 있어요.</span>
      </label>
      {act.error && <ErrorLine text={act.error} />}
    </Box>
  );
}

/** 목록을 size개씩 끊어 보이고 넘치면 제목 옆에 < 1 / N > (자료 탭 전체 보기의 종류 묶음) */
function Paged({ list, size, head, children }: { list: FileItem[]; size: number; head: ReactNode; children: (part: FileItem[], blanks: number) => ReactNode }) {
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(list.length / size));
  const at = Math.min(page, pages); // 지워서 쪽이 줄면 마지막 쪽으로
  return (
    <>
      <div className="files-group__head">
        {head}
        {pages > 1 && (
        <div className="pager">
          <button type="button" className="icon-btn" aria-label="이전 쪽" title="이전 쪽" disabled={at <= 1} onClick={() => setPage(at - 1)}>
            <Icon d={I.chevronLeft} />
          </button>
          <span className="muted">
            {at} / {pages}
          </span>
          <button type="button" className="icon-btn" aria-label="다음 쪽" title="다음 쪽" disabled={at >= pages} onClick={() => setPage(at + 1)}>
            <Icon d={I.chevronRight} />
          </button>
        </div>
        )}
      </div>
      {/* 여러 쪽이면 마지막 쪽도 size줄 높이를 지킨다 (빈 줄은 나눔선만) */}
      {(() => {
        const part = list.slice((at - 1) * size, at * size);
        return children(part, pages > 1 ? size - part.length : 0);
      })()}
    </>
  );
}

/** 창 높이에서 목록 줄을 몇 개 둘 수 있는지 (FilesTab rowBudget 주석) */
const budgetFor = (h: number) => Math.max(6, Math.floor((h - 560) / 48));
