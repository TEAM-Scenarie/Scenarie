// 실시간 연결(GET /events)이 연결 뒤 로그아웃·비밀번호 변경 등으로 세션이 끝나면 주기 확인에서 닫히는지
import { EventEmitter } from 'events';
import { Response } from 'express';
import { NotificationService } from './notification.service';
import { NotificationsController, STREAM_RECHECK_MS } from './notifications.controller';
import { RealtimeService } from './realtime.service';

function fakeRes() {
  const res = new EventEmitter() as EventEmitter & Record<string, jest.Mock | boolean>;
  res.destroyed = false;
  res.status = jest.fn(() => res);
  res.set = jest.fn(() => res);
  res.flushHeaders = jest.fn();
  res.write = jest.fn();
  res.end = jest.fn();
  return res;
}

describe('NotificationsController events', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('세션이 끝나면 다음 확인에서 연결을 닫고, 살아 있으면 둔다', async () => {
    let live = true;
    const isStreamLive = jest.fn(() => Promise.resolve(live));
    const remove = jest.fn();
    const notifications = {
      verifyTicket: jest.fn().mockResolvedValue({ id: 1n, publicId: 'u1', sid: 's1', ver: 0 }),
      unread: jest.fn().mockResolvedValue(0),
      isStreamLive,
    } as unknown as NotificationService;
    const realtime = { add: jest.fn(() => true), remove } as unknown as RealtimeService;
    const controller = new NotificationsController(notifications, realtime);
    const res = fakeRes();

    await controller.events('t', res as unknown as Response);

    await jest.advanceTimersByTimeAsync(STREAM_RECHECK_MS);
    expect(res.end).not.toHaveBeenCalled();

    live = false; // tokenVersion이 올라간 것과 같다
    await jest.advanceTimersByTimeAsync(STREAM_RECHECK_MS);
    expect(isStreamLive).toHaveBeenCalledWith('u1', 's1', 0);
    expect(remove).toHaveBeenCalledWith('u1', res);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('DB 오류면 연결을 닫지 않는다', async () => {
    const notifications = {
      verifyTicket: jest.fn().mockResolvedValue({ id: 1n, publicId: 'u1', sid: 's1', ver: 0 }),
      unread: jest.fn().mockResolvedValue(0),
      isStreamLive: jest.fn().mockRejectedValue(new Error('db down')),
    } as unknown as NotificationService;
    const realtime = { add: jest.fn(() => true), remove: jest.fn() } as unknown as RealtimeService;
    const res = fakeRes();

    await new NotificationsController(notifications, realtime).events(
      't',
      res as unknown as Response,
    );
    await jest.advanceTimersByTimeAsync(STREAM_RECHECK_MS);
    expect(res.end).not.toHaveBeenCalled();
    res.emit('close'); // 타이머 정리
  });
});
