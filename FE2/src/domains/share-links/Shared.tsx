import { externalLinkClick, downloadLinkClick } from '../../core/platform';
import { useEffect, useState } from 'react';
import { API, ApiError, errorText } from '../../core/api';
import { bytes, day } from '../../core/labels';
import { ErrorLine, Field, I, Icon, Sheet, useAction } from '../../core/ui';
import { PhotoViewer } from '../../core/PhotoViewer';
import { Link } from '../../core/router';
import logo from '../../assets/logo.svg';

type SharedView = {
  title: string;
  note: string | null;
  project: { title: string; workspaceName: string };
  files: { id: string; name: string; mimeType: string; sizeBytes: number; width: number | null; height: number | null; url: string; thumbnailUrl: string | null; previewUrl: string }[];
  coverFileId: string | null;
  archiveUrl: string | null;
  expiresAt: string;
  urlsExpireAt: string; // 파일·묶음 주소(서명 URL)가 끊기는 시각 (10분)
};

/**
 * 서버가 준 주소를 href에 넣기 전에 http(s)만 남긴다. 로그인 없이 누구나 여는 화면이라, 주소가 어떤 까닭으로든 javascript:·data: 로 오면
 * 누르는 순간 이 사이트에서 스크립트가 돈다. 상대 주소(/api/… 로컬 저장소)는 지금 주소 기준으로 풀어 본다. 아니면 undefined(눌러도 아무 일 없음)
 */
function httpUrl(u: string): string | undefined {
  try {
    return /^https?:$/.test(new URL(u, location.href).protocol) ? u : undefined;
  } catch {
    return undefined;
  }
}

// 비밀번호를 맞혀 받은 열람 토큰(30분)을 이 탭에 기억한다: 새로고침하거나 파일을 열고 뒤로 와도 다시 묻지 않게 (비밀번호 확인은 IP당 분당 10회라 반복 입력이 부담)
const accessKey = (token: string) => `scenarie.share.${token}`;
function storedAccess(token: string): string | null {
  try {
    return sessionStorage.getItem(accessKey(token));
  } catch {
    return null; // 저장소가 막힌 창: 이번 화면에서만 기억한다
  }
}
function storeAccess(token: string, access: string | null) {
  try {
    if (access) sessionStorage.setItem(accessKey(token), access);
    else sessionStorage.removeItem(accessKey(token));
  } catch {
    /* 기억하지 못해도 이번 화면은 열린다 */
  }
}

/** 공유 링크 API는 로그인 없이 부른다 (Authorization을 붙이지 않는다). 토큰은 주소창에서 온 값이라 부르는 쪽이 encodeURIComponent로 경로 조각 하나로 감싼다 (API 경로를 바꾸지 못하게) */
async function open<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, init);
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? 'INTERNAL_ERROR', json?.error?.message ?? '링크를 열지 못했어요.');
  return json.data as T;
}

/** 공유 링크 /shared/:token: 로그인 없이 보는 결과물 (비밀번호가 걸렸으면 먼저 묻는다) */
export default function Shared({ token }: { token: string }) {
  const [access, setAccess] = useState<string | null>(() => storedAccess(token));
  const [view, setView] = useState<SharedView | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [tick, setTick] = useState(0); // 올리면 같은 요청을 다시 부른다 (주소 갱신·다시 열기)

  useEffect(() => {
    // 토큰·열람 토큰이 바뀌거나 화면을 떠나면 진행 중 요청을 끊는다: 늦게 온 옛 응답이 새 화면을 덮거나 오류로 바꾸지 않게
    const ac = new AbortController();
    open<SharedView>(`/shared/${encodeURIComponent(token)}`, { headers: access ? { 'X-Share-Access': access } : {}, signal: ac.signal })
      .then((v) => {
        if (ac.signal.aborted) return;
        setError(null);
        setView(v);
      })
      .catch((e) => {
        if (ac.signal.aborted) return;
        const err = e instanceof ApiError ? e : new ApiError(0, 'NETWORK', errorText(e));
        // 열람 토큰(30분)이 끝났으면 기억한 값을 지우고 비밀번호를 다시 묻는다
        if (err.code === 'SHARE_PASSWORD_REQUIRED') storeAccess(token, null);
        // 갱신이 실패하면 끊긴 주소가 남은 화면을 지운다: 정상처럼 보이는데 눌러서 만료 오류가 나는 것보다 낫다
        setView(null);
        setError(err);
      });
    return () => ac.abort();
  }, [token, access, tick]);

  // 파일 주소는 10분짜리 서명 URL이다. 열어 둔 채 둘러봐도 받기가 끊기지 않게, 끊기기 30초 전에 조용히 새로 받는다.
  // 잠든 탭은 타이머가 늦게 돌 수 있어, 탭에 돌아왔을 때 이미 지났으면 바로 새로 받는다.
  // urlsExpireAt은 서버 시계라 이 기기 시계가 몇 분 틀리면 남은 시간이 0 아래로 나와 쉬지 않고 다시 부르게 된다(곧 IP 요청 제한 429로 링크가 닫힘).
  // 그래서 남은 시간을 1분~10분(서명 URL 수명) 사이로 묶고, 마감 시각은 받은 직후의 이 기기 시계로 잡는다
  useEffect(() => {
    if (!view) return;
    const left = Math.min(Math.max(Date.parse(view.urlsExpireAt) - Date.now(), 60_000), 600_000);
    const due = Date.now() + left - 30_000;
    const renew = () => setTick((t) => t + 1);
    const timer = setTimeout(renew, due - Date.now());
    const onVisible = () => document.visibilityState === 'visible' && Date.now() >= due && renew();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [view]);

  // 크게 보기로 연 사진의 번호 (사진 묶음 안의 순서, null = 닫힘). 파일 id가 아니라 번호로 두어 ←→로 바로 옆 사진을 고른다
  const [at, setAt] = useState<number | null>(null);

  if (error?.code === 'SHARE_PASSWORD_REQUIRED' && !view)
    return (
      <Locked
        token={token}
        onOpen={(a) => {
          storeAccess(token, a);
          setError(null);
          setAccess(a);
          setTick((t) => t + 1); // 같은 토큰을 다시 받아도(저장값과 같음) 한 번 더 연다
        }}
      />
    );
  // 없는·끝난 링크(404)는 다시 해도 같다. 연결 끊김·서버 오류는 잠깐일 수 있어 다시 열 길을 둔다.
  // 404는 서버 문장('~되었습니다') 대신 이 화면 말투로 다음 할 일(새 링크 요청)을 알린다. 로고는 첫 화면으로 가는 길: 막다른 화면이 되지 않게
  if (error && !view)
    return (
      <Sheet title="열 수 없는 링크예요" lead={error.status === 404 ? '링크가 없거나 기한이 지났어요. 보낸 사람에게 새 링크를 요청해 주세요.' : error.message}>
        <Link to="/" className="shared__logo">
          <img src={logo} alt="Scenarié 첫 화면" width={112} height={22} />
        </Link>
        {error.status !== 404 && (
          <button
            type="button"
            className="btn btn--wide"
            onClick={() => {
              setError(null);
              setTick((t) => t + 1);
            }}
          >
            <Icon d={I.refresh} />
            다시 열기
          </button>
        )}
      </Sheet>
    );
  if (!view) return <div className="boot" aria-busy="true" aria-label="여는 중" />;

  const images = view.files.filter((f) => f.mimeType.startsWith('image/'));
  const docs = view.files.filter((f) => !f.mimeType.startsWith('image/'));
  const total = view.files.reduce((sum, f) => sum + f.sizeBytes, 0);
  const shown = at === null ? null : (images[at] ?? null);

  return (
    <main className="shared" id="main">
      <div className="container stack-xl">
        <header className="stack-sm">
          <p className="muted">{view.project.workspaceName}에서 보낸 결과물</p>
          <h1>{view.title}</h1>
          <p className="lead">
            {view.project.title}
            {view.note ? `. ${view.note}` : ''}
          </p>
          <p className="muted">
            {view.files.length}개 · {bytes(total)} · {day(view.expiresAt)}까지 볼 수 있어요.
          </p>
        </header>
        {view.archiveUrl && (
          <div>
            <a className="btn" href={httpUrl(view.archiveUrl)} onClick={downloadLinkClick(`${view.title}.zip`)}>
              <Icon d={I.download} />
              모두 한꺼번에 받기
            </a>
          </div>
        )}
        {/* 사진과 문서를 한 격자에 섞으면 'PDF' 글자 타일이 사진 사이에 끼어 무엇인지 알기 어렵다: 사진은 격자, 문서는 이름·크기 목록으로 나눈다 */}
        {images.length > 0 && (
          <section className="stack" aria-labelledby="shared-images">
            <h2 id="shared-images">사진 {images.length}장</h2>
            <ul className="shots" role="list">
              {images.map((f, i) => (
                <li key={f.id} className={f.id === view.coverFileId ? 'shot is-chosen' : 'shot'}>
                  {/* 누르면 새 탭 대신 이 화면 안에서 크게 본다: 수십 장을 넘겨 볼 때 탭이 쌓이지 않고, 10분 뒤 끊기는 주소가 남은 탭도 생기지 않는다 */}
                  <button type="button" className="shared__zoom" onClick={() => setAt(i)} aria-label={`${f.name} 크게 보기`}>
                    <img className="thumb" src={f.thumbnailUrl ?? f.url} alt="" width={f.width ?? 400} height={f.height ?? 400} loading="lazy" />
                  </button>
                  {/* 파일마다 '원본 열기' 아이콘: '받기'라고 하지 않는 이유는, 서명 URL이 api 도메인(다른 출처)이라
                      브라우저가 download 속성을 무시하고 서버도 Content-Disposition: inline으로 내려줘서 실제로 저장되지 않기 때문이다.
                      거짓 '받기' 대신 새 탭에서 원본을 열어(공유 화면은 그대로 남는다) 거기서 저장하게 한다.
                      한꺼번에 받기(archiveUrl)는 BE가 attachment로 내려주므로 진짜 받기다.
                      IconButton은 button이라 주소로 가는 a에 같은 모양(icon-btn)·툴팁(data-tip)을 직접 붙인다 */}
                  <div className="shared__file">
                    <span className="shot__label">
                      {/* 테두리 색만으로는 뜻을 알 수 없어 '대표'라고 글자로 붙인다 */}
                      {f.id === view.coverFileId && <span className="chip chip--small shared__cover">대표</span>}
                      {f.name}, {bytes(f.sizeBytes)}
                    </span>
                    <OpenOriginal f={f} />
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
        {docs.length > 0 && (
          <section className="stack" aria-labelledby="shared-docs">
            <h2 id="shared-docs">문서 {docs.length}개</h2>
            <ul className="file-rows" role="list">
              {docs.map((f) => (
                <li key={f.id} className="file-row">
                  <span className="thumb thumb--doc" aria-hidden="true">
                    {f.mimeType.split('/')[1]?.toUpperCase()}
                  </span>
                  <span className="shot__label">
                    {f.id === view.coverFileId && <span className="chip chip--small shared__cover">대표</span>}
                    {f.name}
                  </span>
                  <span className="muted">{bytes(f.sizeBytes)}</span>
                  <OpenOriginal f={f} />
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      {/* 크게 보기: 주소는 tick 갱신으로 새로 받은 view.files 것을 그대로 쓰므로 오래 열어 두어도 끊기지 않는다.
          갱신 뒤 사진 수가 줄어 번호가 넘치면 닫힌 것으로 본다 */}
      <PhotoViewer at={shown ? at : null} count={images.length} title={shown?.name ?? ''} onAt={setAt} extra={shown && <OpenOriginal f={shown} />}>
        {/* 크게 보기용(1600px)으로 그린다. 원본은 '원본 열기'에서만 (원본 수 MB를 받느라 느렸다) */}
        {shown && <img src={shown.previewUrl} alt={shown.name} decoding="async" />}
      </PhotoViewer>
    </main>
  );
}

function OpenOriginal({ f }: { f: { name: string; url: string } }) {
  return (
    <a onClick={externalLinkClick} className="icon-btn" href={httpUrl(f.url)} target="_blank" rel="noreferrer" aria-label={`${f.name} 원본 열기`} data-tip="원본 열기">
      <Icon d={I.external} />
    </a>
  );
}

function Locked({ token, onOpen }: { token: string; onOpen: (access: string) => void }) {
  const [password, setPassword] = useState('');
  const act = useAction();
  return (
    <Sheet title="비밀번호로 보호된 링크예요" lead="전달받은 비밀번호를 입력해 주세요.">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          act.run(async () => {
            const r = await open<{ accessToken: string }>(`/shared/${encodeURIComponent(token)}/unlock`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ password }),
            });
            onOpen(r.accessToken);
          });
        }}
      >
        <Field label="비밀번호">
          {/* 링크 비밀번호는 계정 비밀번호가 아니다: 같은 출처라 브라우저가 계정 비밀번호를 채우거나 저장하려 했다 (#13-7) */}
          <input className="input" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
        </Field>
        {act.error && <ErrorLine text={act.error} />}
        <button type="submit" className="btn btn--wide" disabled={act.busy || !password}>
          <Icon d={I.key} />
          열기
        </button>
      </form>
    </Sheet>
  );
}
