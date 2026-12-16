import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../../core/api';
import { dayTime } from '../../../core/labels';
import { Empty, ErrorLine, I, Icon, Loaded, Menu, useAction, useLoad } from '../../../core/ui';
import { realtimeOpen } from '../../../core/realtime';
import { useRefreshOnFocus } from '../../../core/useRefreshOnFocus';
import type { Ctx } from '../Project';
import { SAY, Said, detail, type Log } from '../logSay';
import { PhotoViewer } from '../../../core/PhotoViewer';
import { Thumb } from './Thumb';
import { download } from '../../../core/platform';

/* ---------- CSV로 받기 ---------- */

// 한 번에 100건씩, 100쪽(1만 건)까지만 모은다: 그보다 긴 기록을 브라우저 메모리에 다 올리면 탭이 멈출 수 있고, 실제로 그만큼 쌓인 프로젝트는 드물다
const CSV_PAGE = 100;
const CSV_MAX_PAGES = 100;

const pad = (n: number) => String(n).padStart(2, '0');
/** 엑셀에서 그대로 읽히고 정렬되는 로컬 시각 (YYYY-MM-DD HH:mm). dayTime은 화면용 말투라 표에는 맞지 않는다 */
const stamp = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** 셀 하나. 큰따옴표로 감싸 쉼표·줄바꿈이 있어도 칸이 밀리지 않게 하고, = + - @ 탭 CR로 시작하면 앞에 '를 붙여
 *  엑셀이 수식으로 실행하지 않게 한다 (파일 이름·광고주 이름은 다른 사람이 정한 값이라 =HYPERLINK(...) 같은 것이 들어올 수 있다) */
const cell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;

/** 한 쪽 읽기. 큰 기록은 같은 주소로 요청을 수십 번 이어 보내므로 BE 요청 한도(같은 IP·같은 API에 1분 120번)에 걸릴 수 있다.
 *  그때 이미 모은 쪽을 다 버리지 않도록, 429면 잠깐 쉬었다가 같은 쪽을 다시 읽는다 (세 번까지, 그래도 막히면 오류를 그대로 올린다).
 *  shortcut: 쉬는 시간은 20초 고정이다(BE가 Retry-After를 주지 않는다). 1만 건 내보내기가 잦아지면 BE 쪽에서 이 길의 한도를 따로 올린다 */
async function listPage(path: string, tries = 3): ReturnType<typeof api.list<Log>> {
  try {
    return await api.list<Log>(path);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 429) || tries <= 1) throw e;
    await new Promise((r) => setTimeout(r, 20_000));
    return listPage(path, tries - 1);
  }
}

/** 기록을 모두 모아 CSV 파일로 저장한다. 다 못 담았으면(1만 건 초과) 안내 문장을 돌려준다 */
async function downloadCsv(pid: string, title: string): Promise<string> {
  // 받는 사이 새 기록이 생기면 쪽이 한 칸씩 밀려 같은 기록이 두 번 올 수 있다: id로 한 번만 담는다
  const rows = new Map<string, Log>();
  let total = 0;
  // 잘렸는지는 "1만 건 칸을 다 채우고도 끝에 닿지 못했는가"로만 정한다. total > rows.size로 판단하면
  // 받는 사이 새 기록이 생겨 중복이 하나 빠진 것만으로도 '너무 많아' 안내가 잘못 뜬다
  let capped = false;
  for (let page = 1; page <= CSV_MAX_PAGES; page++) {
    const { data, meta } = await listPage(`/projects/${pid}/activities?page=${page}&size=${CSV_PAGE}`);
    data.forEach((l) => rows.set(l.id, l));
    total = meta?.total ?? rows.size;
    if (data.length < CSV_PAGE || page * CSV_PAGE >= total) break;
    if (page === CSV_MAX_PAGES) capped = true;
  }
  const lines = [['시각', '누가', '한 일', '대상/세부'], ...[...rows.values()].map((l) => [stamp(l.createdAt), l.actor?.name ?? '자동', SAY[l.action] ?? l.action, detail(l).replace(/^: /, '')])];
  // 앞의 BOM(U+FEFF)이 없으면 엑셀이 UTF-8을 몰라 한글이 깨진다. 줄 끝은 엑셀·RFC 4180 기준인 CRLF
  const file = new Blob(['\uFEFF' + lines.map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const now = new Date();
  // 윈도·맥에서 파일 이름에 못 쓰는 글자를 빼고, 다 빠지면 '프로젝트'로
  // eslint-disable-next-line no-control-regex -- 파일 이름에 쓸 수 없는 제어 문자를 지우려는 것
  const name = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim() || '프로젝트';
  await download(file, `기록-${name}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}.csv`); // core/platform.ts (데스크톱 앱 대비)
  return capped ? `기록이 너무 많아 최근 ${rows.size.toLocaleString()}건만 담았어요 (모두 ${total.toLocaleString()}건).` : '';
}

/** 기록 탭 맨 위 상자: 몇 건인지 알려 주고 CSV로 받는다. 받는 동안 단추를 잠가 같은 파일을 여러 번 만들지 않게 한다 */
function ExportBox({ pid, title, total, filter, onFilter }: { pid: string; title: string; total: number; filter: string; onFilter: (k: string) => void }) {
  const act = useAction();
  const [note, setNote] = useState('');
  return (
    // 설명은 왼쪽, 아이콘 단추 둘은 오른쪽에 붙여서 (단추 글은 마우스를 올리면 나오는 이름으로)
    <section className="activity-export activity-tools" aria-label="기록 내보내기">
      <p className="muted">이 프로젝트의 기록 {total.toLocaleString()}건을 표로 받아 엑셀에서 볼 수 있어요.</p>
      <button type="button" className="icon-btn" aria-label={act.busy ? '모으는 중' : `CSV로 받기 (${total.toLocaleString()}건)`} title={act.busy ? '모으는 중' : `CSV로 받기 (${total.toLocaleString()}건)`} disabled={act.busy} aria-busy={act.busy} onClick={() => {
          // 지난번 '일부만 담았어요' 안내가 이번 실패 오류 옆에 남으면 또 일부 파일이 저장된 것처럼 보인다
          setNote('');
          void act.run(async () => setNote(await downloadCsv(pid, title)));
        }}>
        <Icon d={I.download} />
      </button>
      {/* 종류 필터: CSV 옆 깔때기. 고른 종류가 있으면 단추에 이름을 같이 적어 걸려 있는 걸 알 수 있게 */}
      <Menu
        label="기록 종류 거르기"
        className={filter === 'all' ? 'icon-btn' : 'icon-btn is-on'}
        trigger={<Icon d={I.filter} />}
        items={FILTERS.map((f) => ({ label: f.label, checked: filter === f.key, onSelect: () => onFilter(f.key) }))}
      />
      {note && (
        <p className="notice" role="status">
          {note}
        </p>
      )}
      {act.error && <ErrorLine text={act.error} />}
    </section>
  );
}

// 한 쪽에 10건, < > 로 넘긴다 (끝없이 이어 붙이던 스크롤 대신: 상자 안 스크롤 없이 한눈에)
const PAGE_SIZE = 10;
// 종류 필터 (BE ?actions=, 쉼표로 여러 대상). 한 묶음이 여러 대상에 걸친 것(시안 = 묶음·버전·의견)을 한 단추로
const FILTERS: { key: string; label: string; actions: string }[] = [
  { key: 'all', label: '전체', actions: '' },
  { key: 'step', label: '단계', actions: 'project.*' },
  { key: 'brief', label: '브리프', actions: 'brief.*' },
  { key: 'file', label: '자료', actions: 'file.*' },
  { key: 'draft', label: '시안', actions: 'draft.*,draft_version.*,draft_comment.*' },
  { key: 'delivery', label: '납품', actions: 'delivery.*,delivery_comment.*,share_link.*' },
  { key: 'people', label: '사람', actions: 'member.*,invitation.*' },
];

export default function ActivityTab({ ctx }: { ctx: Ctx }) {
  // 단계·보관이 바뀌면 다시 읽는다 (아래 seen): 위의 '다음 단계'·보관처럼 이 화면에서 프로젝트를 바꾸면 ctx.reload로 새 project가 오고, 그때 바로 다시 읽는다.
  // project 객체 통째로 두면 창으로 돌아올 때마다(프로젝트도 다시 읽혀 객체가 바뀜) 아래 포커스 다시 읽기와 겹쳐 두 번 읽는다
  const { id: pid, status, archivedAt } = ctx.project;
  // 다른 사람이 단계를 바꾸면 실시간 신호 하나에 두 길이 함께 움직인다: 아래 신호 다시 읽기와, 프로젝트 화면이 프로젝트를 다시 읽어 단계가 바뀐 것.
  // 둘 다 따르면 같은 첫 쪽을 잇달아 두 번 읽는다. 그래서 첫 쪽을 읽기 시작한 때를 적어 두고, 1초 안에 이미 읽기 시작했으면 다시 읽지 않는다.
  // 1초인 까닭: 신호 다시 읽기는 마지막 신호 1초 뒤에 오고 신호는 서버가 저장한 뒤에 오므로, 그보다 짧은 사이에 시작한 읽기는 늘 그 변경 뒤의 것이다
  const started = useRef(0);
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState('all');
  const actions = FILTERS.find((f) => f.key === filter)?.actions ?? '';
  const logs = useLoad(() => {
    started.current = Date.now();
    return api.list<Log>(`/projects/${pid}/activities?page=${page}&size=${PAGE_SIZE}${actions ? `&actions=${actions}` : ''}`);
  }, [pid, page, actions]);
  const reloadIfStale = useCallback(() => {
    if (Date.now() - started.current >= 1000) logs.reload();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- logs는 매 렌더 새 객체라 reload 함수에만 묶는다
  }, [logs.reload]);
  useRefreshOnFocus(reloadIfStale, { projectId: ctx.project.id });
  // 이 화면에서 단계를 넘기거나 보관하면 ctx.reload로 새 project가 오므로 그때 다시 읽는다 (처음 그릴 때는 위 useLoad가 이미 읽는다)
  const seen = useRef(`${status}|${archivedAt}`);
  useEffect(() => {
    const now = `${status}|${archivedAt}`;
    if (seen.current === now) return;
    seen.current = now;
    reloadIfStale();
  }, [status, archivedAt, reloadIfStale]);
  // 보고 있는 동안 다른 사람이 한 일(시안 의견·납품 수령 등)도 보이게 첫 쪽만 10초마다 다시 읽는다 (슬랙·리니어의 활동 피드처럼).
  // 창이 가려져 있으면 쉰다 (요청 한도·배터리). 실시간 연결이 열려 있으면 기록마다 오는 신호(useRefreshOnFocus)가 다시 읽으므로 쉰다
  useEffect(() => {
    const t = setInterval(() => !document.hidden && !realtimeOpen() && logs.reload(), 10_000);
    return () => clearInterval(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- logs는 매 렌더 새 객체라 reload 함수에만 묶는다
  }, [logs.reload]);

  // 기록 속 시안 사진을 크게 보기 (그 기록의 사진 묶음 안에서 넘긴다)
  const [shown, setShown] = useState<{ images: { fileId: string; hasThumbnail: boolean }[]; at: number } | null>(null);
  const total = logs.data?.meta?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // 필터를 바꾸면 첫 쪽부터
  const pickFilter = (k: string) => {
    setFilter(k);
    setPage(1);
  };

  return (
    <Loaded state={logs} rows={5}>
      {({ data: list }) => {
        return list.length === 0 && filter === 'all' && page === 1 ? (
          <Empty title="아직 기록이 없어요" line="프로젝트에서 일어난 일이 시간순으로 기록돼요." />
        ) : (
          <div className="stack-lg">
            <ExportBox pid={pid} title={ctx.project.title} total={total || list.length} filter={filter} onFilter={pickFilter} />
            {list.length === 0 && <p className="muted">이 종류의 기록이 없어요.</p>}
            <div className="timeline-box timeline-box--paged" aria-label="기록 목록">
              <ol className="timeline" aria-busy={logs.loading}>
                {list.map((l) => (
                  <li key={l.id}>
                    <time dateTime={l.createdAt}>{dayTime(l.createdAt)}</time>
                    <p>
                      {/* Said가 대상(detail)까지 붙인다: 여기서 또 붙이면 '담당자를 정했어요: 김지호: 김지호'가 된다 */}
                      <Said l={l} />
                    </p>
                    {/* 의견 앞부분·AI에게 한 말 (BE가 읽을 때 원본에서 가져온다. 지운 의견은 비어 온다) */}
                    {l.detail?.text && <q className="timeline__quote">{l.detail.text}</q>}
                    {/* 만든 시안 사진: 작게 보이고 누르면 크게 */}
                    {l.detail?.images && (
                      <div className="timeline__shots">
                        {l.detail.images.map((img, i) => (
                          <button key={img.fileId} type="button" className="gallery__open" aria-label={`${i + 1}번 사진 크게 보기`} onClick={() => setShown({ images: l.detail!.images!, at: i })}>
                            <Thumb fileId={img.fileId} thumbnail={img.hasThumbnail} alt="" width={56} height={56} />
                          </button>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            </div>
            {pages > 1 && (
              <div className="pager">
                <button type="button" className="icon-btn" aria-label="이전 쪽" title="이전 쪽" disabled={logs.loading || page <= 1} onClick={() => setPage((n) => n - 1)}>
                  <Icon d={I.chevronLeft} />
                </button>
                <span className="muted">
                  {page} / {pages}
                </span>
                <button type="button" className="icon-btn" aria-label="다음 쪽" title="다음 쪽" disabled={logs.loading || page >= pages} onClick={() => setPage((n) => n + 1)}>
                  <Icon d={I.chevronRight} />
                </button>
              </div>
            )}
            <PhotoViewer at={shown?.at ?? null} count={shown?.images.length ?? 0} title="시안 사진" onAt={(at) => setShown((v) => (v && at !== null ? { ...v, at } : null))}>
              {shown && <Thumb key={shown.images[shown.at].fileId} fileId={shown.images[shown.at].fileId} thumbnail={false} alt={`${shown.at + 1}번 사진`} />}
            </PhotoViewer>
          </div>
        );
      }}
    </Loaded>
  );
}
