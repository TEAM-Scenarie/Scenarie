// 파일 스트림을 HTTP 응답으로 흘려보낼 때의 정리·오류 처리. (파일 content API, 납품 ZIP)
//
// [받는 쪽이 중간에 끊으면 원본 스트림을 닫아야 한다]
//   Nest(StreamableFile)와 Node의 readable.pipe(res)는 응답이 닫히면(탭 닫기, 다운로드 취소, <img> 로드 취소,
//   영상 탐색으로 브라우저가 이전 요청을 끊음) 연결만 풀고(unpipe) 원본 스트림은 그대로 둔다.
//   원본이 디스크 파일이면 열어 둔 파일 디스크립터(fd)가 영영 닫히지 않는다. 숫자 fd는 가비지 컬렉션으로도 닫히지 않으므로
//   끊긴 다운로드마다 하나씩 쌓이다가 프로세스의 fd 한도(EMFILE)에 닿으면 저장소 읽기·쓰기, DB·Redis 연결까지 모두 실패한다.
//   납품 ZIP은 여기에 더해 ZIP을 만드는 함수(zipStream)가 읽던 자리에서 멈춘 채 지금 항목의 파일과 버퍼를 쥐고 있다.
//   그래서 응답이 끝까지 가지 못하고 닫히면 원본 스트림을 직접 닫는다(destroy). → releaseOnClose
//
// [보내는 도중의 오류]  → pipeToResponse
//   Nest 기본 처리(StreamableFile)는 헤더를 보내기 전 오류에 400과 오류 원문(서버의 파일 경로가 들어 있음)을,
//   보낸 뒤 오류에는 res.end()로 "정상 종료"를 보낸다. 받는 쪽은 Content-Length보다 짧은 응답을 계속 기다리거나 잘린 파일을 받는다.
//   여기서는 헤더를 보내기 전이면 다른 API와 같은 JSON 500(캐시 금지)으로, 보낸 뒤면 연결을 끊어 받는 쪽이 실패로 알게 한다.
//   오류 원문은 서버 로그에만 남긴다.
import type { Response } from 'express';
import type { ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';

/**
 * 응답이 끝까지 가기 전에 닫히면 원본 스트림을 닫는다(destroy → 열어 둔 파일도 닫힌다).
 * 응답이 이미 닫혀 있으면(요청을 처리하는 사이 받는 쪽이 끊음) 바로 닫는다:
 * 닫힌 응답으로 pipe하면 쓰기가 계속 거절되어 원본이 멈춘 채 남고, 'close'는 다시 오지 않는다.
 */
export function releaseOnClose(res: ServerResponse, source: Readable): void {
  if (res.writableFinished) return;
  if (res.destroyed) {
    source.destroy();
    return;
  }
  res.once('close', () => {
    // 끝까지 보낸 뒤의 close는 정상 종료 (원본은 이미 끝까지 읽어 스스로 닫혔다)
    if (!res.writableFinished) source.destroy();
  });
}

/**
 * 헤더를 보내기 전 오류를 JSON으로 바꿀 때 지우는, 파일 응답용 헤더.
 * Content-Type도 지운다: Express의 json()은 이미 정해진 Content-Type(image/png 등)을 그대로 두므로,
 * 지우지 않으면 JSON 본문이 파일 형식 이름으로 나간다.
 */
const FILE_HEADERS = [
  'Content-Type',
  'Content-Disposition',
  'Content-Length',
  'Content-Range',
  'Accept-Ranges',
];

/**
 * 원본 스트림을 응답으로 흘려보낸다. 상태 코드·헤더는 호출한 쪽이 먼저 정한다.
 * @param logError 원본 읽기·응답 쓰기 오류를 서버 로그에 남기는 함수 (오류 원문은 응답에 넣지 않는다)
 */
export function pipeToResponse(
  res: Response,
  source: Readable,
  logError: (err: Error) => void,
): void {
  releaseOnClose(res, source);
  source.once('error', (err) => {
    logError(err);
    if (res.destroyed) return;
    if (res.headersSent) {
      // 이미 상태 코드와 일부 내용을 보냈다 → 정상 종료하지 않고 연결을 끊는다
      res.destroy();
      return;
    }
    // 아직 아무것도 보내지 않았다 → 다른 API와 같은 JSON 오류 (파일용 헤더를 떼고, 오류 응답은 캐시하지 않게)
    for (const h of FILE_HEADERS) res.removeHeader(h);
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: '서버에 문제가 생겼어요. 잠시 뒤 다시 해 주세요.',
        details: [],
      },
    });
  });
  // 응답 쪽 오류(연결이 끊긴 소켓에 쓰기 등)에 듣는 쪽이 없으면 pipe가 오류를 다시 던져 프로세스가 죽을 수 있다
  res.on('error', logError);
  source.pipe(res);
}
