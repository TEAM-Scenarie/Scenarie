import { useEffect, useState } from 'react';
import { api } from '../../../core/api';
import { I, Icon } from '../../../core/ui';
import { openLater } from '../../../core/platform';
import './thumb.css';

/** 서명 URL(10분)을 받아 온다. variant: thumbnail = 400px, preview = 긴 변 1600px(크게 보기), original = 원본 */
const signedUrl = (fileId: string, variant: 'thumbnail' | 'preview' | 'original') =>
  api.get<{ url: string }>(`/files/${fileId}/download?variant=${variant}`).then((d) => d.url);

/**
 * 파일 이미지 한 장. 파일은 서명 URL(10분)로만 열린다: 보일 때 한 번 받아 온다.
 * - thumbnail=true(목록·격자): 400px 썸네일. 썸네일이 없는 파일(HEIC·아주 큰 이미지 등)은 크게 보기용으로 대신 받는다
 *   (서버는 크게 보기용도 없으면 원본을 보낸다 — BE file.service.ts createDownloadUrl·openContent)
 * - thumbnail=false(크게 보기 창): 크게 보기용(1600px WebP)을 받는다. 원본(수 MB)을 받으면 집 서버 올림 속도에서 몇 초씩 걸렸다.
 *   받는 동안에는 이미 받아 둔 썸네일을 흐리게 깔아, 빈 칸 대신 같은 사진이 점점 또렷해지게 보인다 (점진 표시)
 * 원본은 '원본 열기'(openOriginal)·내려받기에서만 받는다
 */
export function Thumb({ fileId, thumbnail, alt, width, height }: { fileId: string; thumbnail: boolean; alt: string; width?: number; height?: number }) {
  const [url, setUrl] = useState<string | null>(null);
  const [blur, setBlur] = useState<string | null>(null); // 크게 보기에서 또렷한 사진이 오기 전에 깔아 둘 썸네일
  const [sharp, setSharp] = useState(false); // 크게 보기용이 다 그려졌는지 (그 뒤에 흐린 썸네일을 걷는다)
  const [failed, setFailed] = useState(false);
  // 서명 URL이 만료된 뒤(10분) lazy 이미지가 늦게 로드되면 깨진다 → 한 번만 새 URL을 받아 다시 그린다
  const [tries, setTries] = useState(0);
  useEffect(() => {
    // fileId가 바뀌면 이전 이미지·실패 표시를 지운다 (같은 칸이 다른 파일을 그릴 때 옛 사진이 잠깐 보이지 않게)
    setUrl(null);
    setBlur(null);
    setSharp(false);
    setFailed(false);
    let live = true; // 늦게 온 이전 파일의 응답이 새 파일 자리를 덮지 않게
    if (thumbnail) {
      signedUrl(fileId, 'thumbnail')
        .catch(() => signedUrl(fileId, 'preview')) // 썸네일이 없는 형식이면 404 → 크게 보기용(없으면 원본)으로
        .then((u) => live && setUrl(u))
        .catch(() => live && setFailed(true));
    } else {
      // 썸네일은 없을 수 있어(404) 실패해도 무시한다. 크게 보기용만 실패를 보인다
      signedUrl(fileId, 'thumbnail').then((u) => live && setBlur(u), () => undefined);
      signedUrl(fileId, 'preview')
        .then((u) => live && setUrl(u))
        .catch(() => live && setFailed(true));
    }
    return () => {
      live = false;
    };
  }, [fileId, thumbnail, tries]);
  // 실패한 칸을 누르면 다시 받아 온다. Thumb는 대개 '크게 보기' button 안에 놓여 button을 또 넣을 수 없다(button 안 button은 HTML 오류) →
  // span의 클릭을 받아 바깥 button(원본 열기)으로 올라가지 않게 막는다. 키보드로 바깥 단추를 누르면 원본이 그대로 열려, 사진은 어느 쪽으로든 볼 수 있다.
  // 그래서 글자는 "누르면 다시"처럼 유일한 길인 척하지 않고 아이콘+짧은 글자로 둔다: 파일 탭 목록의 48px 칸에서 긴 문장이 줄 밖으로 넘쳤다.
  // 자세한 안내는 마우스를 올렸을 때 title로만 보인다 (짧은 글자는 좁은 칸에서 CSS로 숨긴다)
  if (failed)
    return (
      <span
        className="thumb thumb--missing"
        title="미리 보기를 못 불러왔어요. 눌러서 다시 불러올 수 있어요"
        onClick={(e) => {
          e.stopPropagation();
          setFailed(false);
          setTries((n) => n + 1);
        }}
      >
        <span className="thumb__retry">
          <Icon d={I.refresh} />
          <span className="thumb__retry-text">다시 불러오기</span>
        </span>
      </span>
    );
  if (!url && !blur) return <span className="thumb thumb--loading" aria-label="불러오는 중" />;
  const img = (src: string, extra: object) => (
    <img
      className="thumb"
      src={src}
      alt={alt}
      // 크기를 미리 알려 줘서 사진이 오기 전과 후에 화면이 밀리지 않게 한다 (CLS)
      width={width ?? 400}
      height={height ?? 400}
      // 그림 풀기를 화면 그리기와 따로 해, 큰 사진이 열리는 순간 스크롤·애니메이션이 멈칫하지 않게
      decoding="async"
      {...extra}
    />
  );
  if (thumbnail)
    return img(url!, { loading: 'lazy', onError: () => (tries < 1 ? setTries(tries + 1) : setFailed(true)) });
  // 크게 보기: 흐린 썸네일 위에 크게 보기용을 겹쳐 두고, 다 그려지면(onLoad) 썸네일을 걷는다
  return (
    <span className={sharp ? 'thumb-progressive is-sharp' : 'thumb-progressive'}>
      {blur && !sharp && img(blur, { 'aria-hidden': true, alt: '', className: 'thumb thumb-progressive__blur' })}
      {url &&
        img(url, {
          onLoad: () => setSharp(true),
          onError: () => (tries < 1 ? setTries(tries + 1) : setFailed(true)),
        })}
    </span>
  );
}

/**
 * 원본을 새 창으로 연다 (서명 URL은 누를 때 받는다).
 * 창은 누른 순간 먼저 연다: URL을 받은 뒤에 열면 팝업 차단기가 막는다.
 * URL을 못 받으면 빈 창을 닫고 오류를 다시 던져, 부르는 쪽(useAction 등)이 오류 문장을 보여 주게 한다
 */
export async function openOriginal(fileId: string) {
  // 창 먼저 열기·opener 끊기(reverse tabnabbing 막기)·팝업이 막혔을 때 처리는 core/platform.ts openLater (데스크톱 앱은 기본 브라우저로)
  const w = openLater();
  try {
    const { url } = await api.get<{ url: string }>(`/files/${fileId}/download?variant=original`);
    await w.go(url);
  } catch (e) {
    w.cancel();
    throw e;
  }
}
