// 업로드 요청의 머리글만 보내고 본문은 보내지 않은 채 응답을 기다리는 e2e 도우미.
// (Content-Length로 큰 본문을 예고한 업로드를 서버가 본문을 받기 전에 거절하는지 확인한다: files/upload.guards.ts assertDeclaredSize)
//
// [왜 supertest로 하지 않나?]
//   supertest는 본문을 모두 만들어 보낸다. 수백 MB짜리 본문을 실제로 만들지 않고 "이만큼 보내겠다"고만 알린 상태를 만들려면
//   머리글만 먼저 보내는(flushHeaders) 저수준 요청이 필요하다. 서버가 본문을 기다린다면(크기를 미리 확인하지 않음)
//   응답이 오지 않으므로 timeoutMs 뒤에 실패로 끝낸다.
import { request as httpRequest, Server } from 'node:http';
import { AddressInfo } from 'node:net';

export interface DeclaredUploadResult {
  status: number;
  body: { error?: { code: string; message: string } };
}

/**
 * POST path로 multipart 업로드의 머리글만 보낸다 (Content-Length: contentLength, 본문 없음).
 * 응답을 받으면 연결을 끊고 결과를 돌려준다. timeoutMs 안에 응답이 없으면 실패한다.
 * server는 app.getHttpServer(). 아직 열려 있지 않으면 임시 포트로 열고 끝나면 닫는다.
 */
export async function sendDeclaredUpload(
  server: Server,
  path: string,
  token: string,
  contentLength: number,
  timeoutMs = 5000,
): Promise<DeclaredUploadResult> {
  const opened = !server.listening;
  if (opened) {
    server.listen(0);
    await new Promise((r) => server.once('listening', r));
  }
  try {
    const { port } = server.address() as AddressInfo;
    return await new Promise<DeclaredUploadResult>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'multipart/form-data; boundary=declared-upload-boundary',
            'Content-Length': String(contentLength),
          },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (text += chunk));
          res.on('end', () => {
            clearTimeout(timer);
            req.destroy(); // 보내지 않은 본문을 기다리지 않고 연결을 닫는다
            // JSON이 아닌 응답이면 이벤트 처리기 밖으로 던지지 않고 실패로 돌려준다 (잡히지 않은 예외로 테스트가 멈추지 않게)
            try {
              const body = JSON.parse(text || '{}') as DeclaredUploadResult['body'];
              resolve({ status: res.statusCode ?? 0, body });
            } catch (e) {
              reject(
                new Error(`JSON이 아닌 응답 (${res.statusCode}): ${text.slice(0, 200)}`, {
                  cause: e,
                }),
              );
            }
          });
        },
      );
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error(`본문을 보내기 전에 응답이 오지 않음 (${timeoutMs}ms)`));
      }, timeoutMs);
      req.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.flushHeaders(); // 머리글만 보내고 본문은 보내지 않는다
    });
  } finally {
    if (opened) await new Promise((r) => server.close(r));
  }
}
