import { createServer } from 'node:http';
import { applyHttpTimeouts } from './app.setup';

describe('applyHttpTimeouts', () => {
  it('연결 유지 시간은 프록시 유휴 시간(60초)보다 길고, 헤더 시간보다는 짧다 (#14)', () => {
    const server = createServer();
    applyHttpTimeouts(server, 300);
    expect(server.keepAliveTimeout).toBe(65_000);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
  });

  it('요청 전체 시간이 짧아 헤더 시간이 줄면, 연결 유지 시간도 그보다 짧게 맞춘다', () => {
    const server = createServer();
    applyHttpTimeouts(server, 30);
    expect(server.headersTimeout).toBe(30_000);
    expect(server.keepAliveTimeout).toBeLessThan(server.headersTimeout);
  });
});
