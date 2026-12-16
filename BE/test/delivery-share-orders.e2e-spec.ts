// 건별 결제·납품·공유 링크 묶음 e2e 테스트:
//   준비 중 회차 수정·폐기, 회차 ZIP 다운로드, 공유 링크 자동 취소·비밀번호, 수령 확인 리마인더·자동 확정,
//   운영자 주문 취소·환불과 워크스페이스 삭제 시 주문 정리.
// 실제 앱·DB·Redis 작업 큐·워커로 실행하고, 메일은 모아서 확인한다.
// 실행: npm run test:e2e   (MySQL·Redis 필요: npm run db:up)
//
// [리마인더 점검을 시험하는 방법]
//   e2e 테스트 파일들은 같은 DB를 함께 쓰며 동시에 돈다. 점검(sweep)에 먼 미래 시각을 넣으면 다른 파일이 만든 납품 회차까지
//   리마인더·자동 확정 대상이 되어 그 테스트를 깨뜨린다. 그래서 이 파일의 회차만 납품 시각·기한을 과거로 옮기고,
//   점검은 지금 시각으로 돌린다. (다른 파일의 회차는 방금 납품돼서 아직 아무 날짜도 지나지 않았다)
import { SystemSettingsService } from '../src/domains/system-settings/system-settings.service';
import { NestExpressApplication } from '@nestjs/platform-express';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient } from '../src/generated/prisma/client';
import { prismaAdapter } from '../src/core/infra/prisma/prisma.service';
import { Queue } from 'bullmq';
import sharp from 'sharp';
import request from 'supertest';
import type { App } from 'supertest/types';
import { crc32 } from 'node:zlib';
import { sha256 } from '../src/core/common/utils/crypto';
import * as passwordUtil from '../src/core/common/utils/password';
import { AppException } from '../src/core/errors';
import { DELIVERY_NOTICE_QUEUE } from '../src/core/infra/queue/queues';
import { NoticeOutboxService, RELAY_GRACE_MS } from '../src/core/infra/queue/notice-outbox.service';
import { Mail, MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { AuthService } from '../src/domains/auth/auth.service';
import { DeliveryReminderService } from '../src/domains/deliveries/delivery-reminder.service';
import { FileService } from '../src/domains/files/file.service';
import { ShareLinkCleanupService } from '../src/domains/share-links/share-link-cleanup.service';
import { ShareLinkService } from '../src/domains/share-links/share-link.service';
import { ActivityLogService } from '../src/domains/activities/activity-log.service';
import { DeliveryService } from '../src/domains/deliveries/delivery.service';
import { DraftService } from '../src/domains/drafts/draft.service';
import { AccessService } from '../src/domains/workspaces/access.service';
import { waitUntilBlocked } from './lock-wait';

process.env.DELIVERY_REMINDER_DAYS = '3,7';
process.env.DELIVERY_AUTO_ACCEPT_DAYS = '14';

const DAY = 24 * 60 * 60 * 1000;
const run = Date.now();
let seq = 0;
const publicId = () => `01DSO${String(run).slice(-12)}${String(++seq).padStart(9, '0')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mails: Mail[] = [];

const fakeMp4 = (size: number) =>
  Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(size, 7)]);
const png = (color: string) =>
  sharp({ create: { width: 16, height: 16, channels: 3, background: color } })
    .png()
    .toBuffer();

interface Delivery {
  id: string;
  round: number;
  title: string;
  note: string | null;
  status: string;
  autoAcceptAt: string | null;
  autoAccepted: boolean;
  decidedBy: unknown;
  discardedAt: string | null;
  files: { id: string; originalName: string }[];
}

/** ZIP의 목차를 읽어 (이름 → 내용)으로. CRC도 확인한다 (형식 전체 검증은 src/core/common/utils/zip.spec.ts) */
function unzip(buf: Buffer): Map<string, Buffer> {
  const end = buf.length - 22;
  expect(buf.readUInt32LE(end)).toBe(0x06054b50);
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
    const data = buf.subarray(start, start + size);
    expect(crc32(data)).toBe(crc);
    out.set(name, data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

describe('납품 회차 관리·ZIP·공유 링크 보호·리마인더·주문 정리 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  const t: Record<'owner' | 'member' | 'client', string> = { owner: '', member: '', client: '' };
  const users = {} as Record<keyof typeof t, { id: bigint; publicId: string }>;
  let wid = '';
  let pid = '';

  const api = (who: keyof typeof t) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    post: (path: string, body?: object) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    patch: (path: string, body: object) =>
      request(http).patch(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`).send(body),
    del: (path: string) =>
      request(http).delete(`/api/v1${path}`).set('Authorization', `Bearer ${t[who]}`),
    upload: (path: string, file: Buffer, name: string) =>
      request(http)
        .post(`/api/v1${path}`)
        .set('Authorization', `Bearer ${t[who]}`)
        .attach('file', file, name),
  });
  const data = <T>(res: request.Response) => (res.body as { data: T }).data;
  const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
  // 견적 확정 본문: OWNER가 화면에서 본 견적(주문 응답의 amountKrw·quotedAt) 그대로
  const failureCode = async (p: Promise<unknown>) => {
    const e = await p.then(
      () => null,
      (err: unknown) => err,
    );
    if (!(e instanceof AppException)) throw new Error('AppException으로 실패하지 않음');
    return (e.getResponse() as { code: string }).code;
  };
  const urlPath = (url: string) => new URL(url).pathname + new URL(url).search;
  /** ZIP 같은 바이너리 응답을 Buffer로 받는다 */
  const fetchBinary = (url: string) =>
    request(http)
      .get(urlPath(url))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
  const waitFor = async (check: () => boolean, what: string) => {
    for (let i = 0; i < 100; i++) {
      if (check()) return;
      await sleep(50);
    }
    throw new Error(`기다린 일이 일어나지 않음: ${what}`);
  };
  /**
   * 지연된 납품 알림 작업(메일 서버 오류 뒤 다시 시도를 기다리는 작업)을 바로 실행시킨다.
   * 알림은 커밋된 뒤 지연 없이 큐에 들어가지만(알림 대기열, notice-outbox.service.ts), 다시 시도는 30초부터 기다린다
   */
  const runDelayedNotices = async () => {
    const queue = app.get<Queue>(getQueueToken(DELIVERY_NOTICE_QUEUE));
    for (const job of await queue.getDelayed()) await job.promote();
  };
  /** 이 회차에 대한 알림 대기열 행 (아직 끝나지 않은 알림) */
  const outboxWhere = (deliveryId: string): Prisma.NoticeOutboxWhereInput => ({
    payload: { path: '$.deliveryId', equals: deliveryId },
  });
  const outboxKinds = async (deliveryId: string) =>
    (await prisma.noticeOutbox.findMany({ where: outboxWhere(deliveryId) })).map(
      (r) => (r.payload as { kind: string }).kind,
    );
  /**
   * 대기열 점검을 이 회차에 대해 지금 실행한다. 점검은 커밋된 지 RELAY_GRACE_MS가 지난 행만 고르므로 이 회차의 행만 그만큼
   * 오래된 것으로 옮긴다. (점검에 먼 미래 시각을 넣으면 같은 DB를 쓰는 다른 테스트 파일의 방금 만든 행까지 이 프로세스의 큐로
   * 가져와 그 파일의 메일을 가로챈다. 파일 상단 [리마인더 점검을 시험하는 방법]과 같은 이유)
   */
  const sweepOutboxFor = async (deliveryId: string) => {
    await prisma.noticeOutbox.updateMany({
      where: outboxWhere(deliveryId),
      data: { createdAt: new Date(Date.now() - RELAY_GRACE_MS - 1_000) },
    });
    return app.get(NoticeOutboxService).sweep();
  };
  /** 이 회차의 알림이 모두 끝나(워커가 대기열 행을 지움) 대기열이 빌 때까지 기다린다 */
  const waitOutboxDrained = async (deliveryId: string) => {
    for (let i = 0; i < 100; i++) {
      if ((await outboxKinds(deliveryId)).length === 0) return;
      await sleep(50);
    }
    throw new Error(`알림 대기열이 비지 않음: ${(await outboxKinds(deliveryId)).join(',')}`);
  };
  const actions = async (targetId: bigint, action: string) =>
    prisma.activityLog.findMany({ where: { targetId, action } });

  /** 새 회차(PREPARING) → 파일 → 납품까지. 마지막 회차가 끝나 있어야 한다 */
  const sentDelivery = async (title: string, files: [Buffer, string][]) => {
    const d = data<Delivery>(
      await api('member').post(`/projects/${pid}/deliveries`, { title }).expect(201),
    );
    for (const [buf, name] of files) {
      await api('member').upload(`/deliveries/${d.id}/files`, buf, name).expect(201);
    }
    return data<Delivery>(await api('member').post(`/deliveries/${d.id}/send`, {}).expect(200));
  };
  const finish = async (did: string) =>
    api('client').post(`/deliveries/${did}/accept`, {}).expect(200);

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    const auth = app.get(AuthService);
    jest.spyOn(MailService.prototype, 'send').mockImplementation((m: Mail) => {
      mails.push(m);
      return Promise.resolve();
    });

    for (const who of Object.keys(t) as (keyof typeof t)[]) {
      const u = await prisma.user.create({
        data: {
          publicId: publicId(),
          email: `dso-${who}.${run}@example.com`,
          name: who,
          emailVerifiedAt: new Date(),
        },
      });
      users[who] = u;
      t[who] = (await auth.startSession(u, {})).accessToken;
    }
    wid = data<{ id: string }>(
      await api('owner').post('/workspaces', { name: 'dso', businessType: 'STUDIO' }),
    ).id;
    const wsRow = await prisma.workspace.findUniqueOrThrow({ where: { publicId: wid } });
    await prisma.workspaceMember.create({
      data: { workspaceId: wsRow.id, userId: users.member.id, role: 'MEMBER' },
    });
    pid = data<{ id: string }>(
      await api('owner').post(`/workspaces/${wid}/projects`, {
        title: '캔들 촬영',
        clientName: '빛솔',
        assigneeIds: [users.member.publicId],
      }),
    ).id;
    const projectRow = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    await prisma.projectMember.create({
      data: { projectId: projectRow.id, userId: users.client.id, role: 'CLIENT' },
    });
    // 시안 승인 과정은 다른 테스트에서 확인한다. 여기서는 납품할 수 있는 상태로 바로 둔다
    await prisma.project.update({ where: { id: projectRow.id }, data: { status: 'APPROVED' } });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  // ---------- 준비 중 회차 수정·폐기 ----------

  it('준비 중 회차의 제목·설명을 고칠 수 있고, 광고주에게는 없는 회차다', async () => {
    const d = data<Delivery>(
      await api('member')
        .post(`/projects/${pid}/deliveries`, { title: '최종번', note: '메모' })
        .expect(201),
    );
    const fixed = data<Delivery>(
      await api('member').patch(`/deliveries/${d.id}`, { title: '최종본' }).expect(200),
    );
    expect(fixed).toMatchObject({ title: '최종본', note: '메모', status: 'PREPARING' });
    const cleared = data<Delivery>(
      await api('member').patch(`/deliveries/${d.id}`, { note: null }).expect(200),
    );
    expect(cleared.note).toBeNull();
    await api('member').patch(`/deliveries/${d.id}`, { title: null }).expect(400);
    await api('member').patch(`/deliveries/${d.id}`, { title: '' }).expect(400);
    // 광고주에게 준비 중 회차는 없는 회차 (403이 아니라 404)
    await api('client').patch(`/deliveries/${d.id}`, { title: 'x' }).expect(404);
    await api('client').del(`/deliveries/${d.id}`).expect(404);

    const row = await prisma.delivery.findUniqueOrThrow({ where: { publicId: d.id } });
    const logs = await actions(row.id, 'delivery.updated');
    expect(logs).toHaveLength(2);
    expect(logs[0].payload).toMatchObject({
      before: { title: '최종번' },
      after: { title: '최종본' },
    });
    // 바뀐 것이 없으면 기록하지 않는다
    await api('member').patch(`/deliveries/${d.id}`, { title: '최종본' }).expect(200);
    expect(await actions(row.id, 'delivery.updated')).toHaveLength(2);

    // 폐기: 파일은 소프트 삭제, 회차는 DISCARDED로 남고 새 회차를 바로 만들 수 있다
    const file = data<{ id: string }>(
      await api('member').upload(`/deliveries/${d.id}/files`, await png('#f00'), '컷.png'),
    );
    await api('member').del(`/deliveries/${d.id}`).expect(204);
    const discarded = data<Delivery>(await api('member').get(`/deliveries/${d.id}`).expect(200));
    expect(discarded).toMatchObject({ status: 'DISCARDED', files: [] });
    expect(discarded.discardedAt).not.toBeNull();
    const fileRow = await prisma.file.findUniqueOrThrow({ where: { publicId: file.id } });
    expect(fileRow.deletedAt).not.toBeNull();
    expect((await actions(row.id, 'delivery.discarded'))[0].payload).toMatchObject({
      deliveryId: d.id,
      files: 1,
    });

    // 폐기를 다시 보내면(두 번 누름·재전송) 이미 이뤄진 결과라 204, 기록은 다시 남기지 않는다
    await api('member').del(`/deliveries/${d.id}`).expect(204);
    expect(await actions(row.id, 'delivery.discarded')).toHaveLength(1);
    // 폐기한 회차에는 그 밖의 아무것도 할 수 없다
    await api('member').patch(`/deliveries/${d.id}`, { title: 'x' }).expect(409);
    await api('member').post(`/deliveries/${d.id}/send`, {}).expect(409);
    await api('member')
      .upload(`/deliveries/${d.id}/files`, await png('#0f0'), 'a.png')
      .expect(409);
    await api('member').get(`/deliveries/${d.id}/download`).expect(409);

    // 팀 목록에는 폐기 기록이 남고, 광고주에게는 보이지 않는다 (활동 기록도 팀 내부)
    const teamList = data<Delivery[]>(await api('member').get(`/projects/${pid}/deliveries`));
    expect(teamList.map((x) => x.status)).toEqual(['DISCARDED']);
    expect(data<unknown[]>(await api('client').get(`/projects/${pid}/deliveries`))).toEqual([]);
    await api('client').get(`/deliveries/${d.id}`).expect(404);
    const clientActs = data<{ action: string }[]>(
      await api('client').get(`/projects/${pid}/activities?size=100`),
    );
    expect(clientActs.some((a) => a.action.startsWith('delivery.'))).toBe(false);

    const next = data<Delivery>(
      await api('member').post(`/projects/${pid}/deliveries`, { title: '다시' }).expect(201),
    );
    expect(next.round).toBe(2); // 폐기한 회차도 번호를 차지한다
    await api('member').del(`/deliveries/${next.id}`).expect(204); // 다음 테스트를 위해 정리
  });

  it('보관된 프로젝트에서는 수정·폐기가 409, 납품 처리 중인 회차의 폐기는 납품 뒤 상태로 판단한다', async () => {
    const d = data<Delivery>(
      await api('member').post(`/projects/${pid}/deliveries`, { title: '보관 확인' }).expect(201),
    );
    await api('owner').post(`/projects/${pid}/archive`).expect(200);
    try {
      expect(
        errorCode(await api('member').patch(`/deliveries/${d.id}`, { title: 'x' }).expect(409)),
      ).toBe('PROJECT_ARCHIVED');
      expect(errorCode(await api('member').del(`/deliveries/${d.id}`).expect(409))).toBe(
        'PROJECT_ARCHIVED',
      );
    } finally {
      await api('owner').post(`/projects/${pid}/unarchive`).expect(200);
    }

    await api('member')
      .upload(`/deliveries/${d.id}/files`, await png('#00f'), '컷.png')
      .expect(201);
    const row = await prisma.delivery.findUniqueOrThrow({ where: { publicId: d.id } });
    // 납품(send)이 회차 행을 잠그고 SENT로 바꾸는 중에 폐기 요청이 들어온 상황
    let pending: Promise<request.Response> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM deliveries WHERE id = ${row.id} FOR UPDATE`;
        await tx.delivery.update({
          where: { id: row.id },
          data: { status: 'SENT', sentAt: new Date() },
        });
        pending = api('member')
          .del(`/deliveries/${d.id}`)
          .then((r) => r);
        // 폐기 요청이 이 트랜잭션의 회차 행 잠금을 기다리는 지점까지 온 것을 확인한다 (test/lock-wait.ts)
        await waitUntilBlocked(tx, pending);
      },
      { timeout: 15_000 },
    );
    const res = await pending!;
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('INVALID_DELIVERY_STATE');
    expect(await prisma.file.count({ where: { deliveryId: row.id, deletedAt: null } })).toBe(1);
    await finish(d.id); // 다음 테스트가 새 회차를 만들 수 있게
  });

  // ---------- 회차 ZIP ----------

  it('회차 파일 전체를 ZIP으로 받는다 (이름 정리·중복 번호, 광고주는 납품한 회차만)', async () => {
    const photo1 = await png('#f80');
    const photo2 = await png('#08f');
    const video = fakeMp4(3000);
    const d = data<Delivery>(
      await api('member').post(`/projects/${pid}/deliveries`, { title: 'ZIP' }).expect(201),
    );
    await api('member').get(`/deliveries/${d.id}/download`).expect(409); // 파일 없음
    await api('member').upload(`/deliveries/${d.id}/files`, photo1, '컷.png').expect(201);
    await api('member').upload(`/deliveries/${d.id}/files`, photo2, '컷.png').expect(201);
    await api('member').upload(`/deliveries/${d.id}/files`, video, '광고:최종?.mp4').expect(201);

    // 준비 중에는 제작자 팀만 받을 수 있다
    await api('client').get(`/deliveries/${d.id}/download`).expect(404);
    const teamUrl = data<{ url: string; expiresAt: string }>(
      await api('member').get(`/deliveries/${d.id}/download`).expect(200),
    );
    expect(teamUrl.url).toContain(`/api/v1/deliveries/${d.id}/content?`);

    await api('member').post(`/deliveries/${d.id}/send`, {}).expect(200);
    const { url } = data<{ url: string }>(
      await api('client').get(`/deliveries/${d.id}/download`).expect(200),
    );
    const res = await fetchBinary(url).expect(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toContain('attachment; filename="delivery-');
    expect(res.headers['content-disposition']).toContain(
      `filename*=UTF-8''${encodeURIComponent('캔들 촬영')}`,
    );
    const body = res.body as Buffer;
    expect(Number(res.headers['content-length'])).toBe(body.length);
    const entries = unzip(body);
    // 같은 이름은 번호를 붙이고, Windows에서 쓸 수 없는 문자는 바꾼다 (경로 문자 정리는 zip-name.spec.ts)
    expect([...entries.keys()]).toEqual(['컷.png', '컷 (2).png', '광고_최종_.mp4']);
    expect(entries.get('컷.png')!.equals(photo1)).toBe(true);
    expect(entries.get('컷 (2).png')!.equals(photo2)).toBe(true);
    expect(entries.get('광고_최종_.mp4')!.equals(video)).toBe(true);

    // #18: 업로드 때 CRC-32를 같이 계산해 저장하고, 이어받기(Range)는 앞 파일을 다시 읽지 않고 같은 바이트를 준다
    const rows = await prisma.file.findMany({
      where: { delivery: { publicId: d.id }, deletedAt: null },
      select: { crc32: true },
    });
    expect(rows.length).toBe(3);
    expect(rows.every((r) => typeof r.crc32 === 'number')).toBe(true);
    for (const start of [1, 40, body.length - 30]) {
      const part = await request(http)
        .get(urlPath(url))
        .set('Range', `bytes=${start}-`)
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(206);
      expect((part.body as Buffer).equals(body.subarray(start))).toBe(true);
    }

    // 서명이 틀리거나 다른 회차의 서명이면 404
    await request(http)
      .get(urlPath(url).replace(/sig=[^&]+/, 'sig=AAAA'))
      .expect(404);
    await request(http)
      .get(urlPath(url).replace(`/deliveries/${d.id}/`, '/deliveries/01ZZZZZZZZZZZZZZZZZZZZZZZZ/'))
      .expect(404);
    await finish(d.id);
  });

  // ---------- 공유 링크 보호 ----------

  it('수정 요청하면 그 회차의 공유 링크가 함께 취소되고, 열람할 때도 대상 상태를 다시 본다', async () => {
    const d = await sentDelivery('공유', [[await png('#123'), 'a.png']]);
    const link = data<{ id: string; token: string; hasPassword: boolean }>(
      await api('member').post(`/deliveries/${d.id}/share-links`, {}).expect(201),
    );
    expect(link.hasPassword).toBe(false);
    const shared = data<{ archiveUrl: string | null; files: unknown[] }>(
      await request(http).get(`/api/v1/shared/${link.token}`).expect(200),
    );
    // 공유 링크로 연 사람도 회차 ZIP을 받을 수 있다
    expect(shared.archiveUrl).not.toBeNull();
    expect(unzip((await fetchBinary(shared.archiveUrl!).expect(200)).body as Buffer).size).toBe(1);

    await api('client').post(`/deliveries/${d.id}/request-revision`, { note: '다시' }).expect(200);
    await request(http).get(`/api/v1/shared/${link.token}`).expect(404);
    const listed = data<{ id: string; active: boolean; revokedReason: string | null }[]>(
      await api('member').get(`/projects/${pid}/share-links`),
    ).find((l) => l.id === link.id);
    expect(listed).toMatchObject({ active: false, revokedReason: 'DELIVERY_REVISION_REQUESTED' });
    const linkRow = await prisma.shareLink.findUniqueOrThrow({ where: { publicId: link.id } });
    const revoked = await actions(linkRow.id, 'share_link.revoked');
    expect(revoked).toHaveLength(1);
    expect(revoked[0].payload).toMatchObject({ reason: 'DELIVERY_REVISION_REQUESTED' });
    expect(revoked[0].actorId).toBe(users.client.id);

    // 링크가 취소되지 않은 채 대상만 공유할 수 없는 상태가 된 경우도 열람 시점 확인으로 열리지 않는다
    const d2 = await sentDelivery('공유 2', [[await png('#456'), 'b.png']]);
    const link2 = data<{ token: string }>(
      await api('member').post(`/deliveries/${d2.id}/share-links`, {}).expect(201),
    );
    await request(http).get(`/api/v1/shared/${link2.token}`).expect(200);
    await prisma.delivery.update({
      where: { publicId: d2.id },
      data: { status: 'REVISION_REQUESTED' },
    });
    await request(http).get(`/api/v1/shared/${link2.token}`).expect(404);
    await prisma.delivery.update({ where: { publicId: d2.id }, data: { status: 'SENT' } });
    await finish(d2.id);
  });

  it('링크 직접 취소와 수정 요청이 겹치면 수정 요청이 먼저 끝나고 직접 취소는 그 결과를 보고 성공한다', async () => {
    const d = await sentDelivery('취소 겹침', [[await png('#789'), 'c.png']]);
    const link = data<{ id: string }>(
      await api('member').post(`/deliveries/${d.id}/share-links`, {}).expect(201),
    );
    const [linkRow, deliveryRow, projectRow] = await Promise.all([
      prisma.shareLink.findUniqueOrThrow({ where: { publicId: link.id } }),
      prisma.delivery.findUniqueOrThrow({ where: { publicId: d.id } }),
      prisma.project.findUniqueOrThrow({ where: { publicId: pid } }),
    ]);
    const cleanup = app.get(ShareLinkCleanupService);

    // 광고주의 수정 요청(delivery.service.ts decide)과 같은 순서로 잠근다:
    //   회차 행 → 워크스페이스 행(공유) → 프로젝트 행(배타, 상태 되돌리기) → 그 회차의 공유 링크 행
    // 프로젝트 행을 잡은 사이에 팀원의 링크 취소 요청이 들어온 상황. 수정 요청 쪽 트랜잭션은 앱과 다른 DB 클라이언트로 연다.
    // 링크 취소도 프로젝트 행부터 잡으므로 여기서 기다리고, 수정 요청이 링크 행을 잠가 취소하는 데 막히지 않는다.
    const other = new PrismaClient({ adapter: prismaAdapter() });
    let revoking: Promise<request.Response> | undefined;
    try {
      await other.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM deliveries WHERE id = ${deliveryRow.id} FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${projectRow.workspaceId} FOR SHARE`;
          await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectRow.id} FOR UPDATE`;
          revoking = api('member')
            .del(`/share-links/${link.id}`)
            .then((r) => r);
          // 취소 요청이 권한 확인을 지나 이 트랜잭션의 잠금에서 기다리는 단계까지 온 것을 확인한다 (test/lock-wait.ts)
          await waitUntilBlocked(tx, revoking);
          expect(
            await cleanup.revokeForDelivery(tx, {
              deliveryId: deliveryRow.id,
              workspaceId: projectRow.workspaceId,
              projectId: projectRow.id,
              actorId: users.client.id,
              reason: 'DELIVERY_REVISION_REQUESTED',
            }),
          ).toBe(1);
        },
        { timeout: 15_000 },
      );
    } finally {
      await other.$disconnect();
    }
    // 이미 취소된 링크를 다시 취소해도 성공으로 본다. 활동 기록은 먼저 취소한 쪽의 것 하나만 남는다
    expect((await revoking!).status).toBe(204);
    const after = await prisma.shareLink.findUniqueOrThrow({ where: { id: linkRow.id } });
    expect(after.revokedAt).not.toBeNull();
    expect(after.revokedReason).toBe('DELIVERY_REVISION_REQUESTED');
    const revoked = await actions(linkRow.id, 'share_link.revoked');
    expect(revoked).toHaveLength(1);
    expect(revoked[0].payload).toMatchObject({ reason: 'DELIVERY_REVISION_REQUESTED' });
    await finish(d.id); // 다음 테스트가 새 회차를 만들 수 있게 (회차 상태는 위에서 바꾸지 않았다)
  });

  it('비밀번호가 있는 링크는 비밀번호를 확인한 뒤 받은 열람 토큰으로만 열린다', async () => {
    const d = await sentDelivery('비밀', [[await png('#789'), 'c.png']]);
    await api('member').post(`/deliveries/${d.id}/share-links`, { password: '123' }).expect(400); // 4자 이상
    const link = data<{ id: string; token: string; hasPassword: boolean }>(
      await api('member').post(`/deliveries/${d.id}/share-links`, { password: '0412' }).expect(201),
    );
    expect(link.hasPassword).toBe(true);
    expect(JSON.stringify(link)).not.toContain('0412');
    const row = await prisma.shareLink.findUniqueOrThrow({ where: { publicId: link.id } });
    expect(row.passwordHash).toMatch(/^\$argon2id\$/);

    const locked = await request(http).get(`/api/v1/shared/${link.token}`).expect(403);
    expect(errorCode(locked)).toBe('SHARE_PASSWORD_REQUIRED');
    const wrong = await request(http)
      .post(`/api/v1/shared/${link.token}/unlock`)
      .send({ password: '0000' })
      .expect(400);
    expect(errorCode(wrong)).toBe('INVALID_PASSWORD');
    await request(http)
      .post('/api/v1/shared/not-a-real-token/unlock')
      .send({ password: '0412' })
      .expect(404);
    const grant = data<{ accessToken: string; expiresAt: string }>(
      await request(http)
        .post(`/api/v1/shared/${link.token}/unlock`)
        .send({ password: '0412' })
        .expect(200),
    );
    const opened = data<{ title: string }>(
      await request(http)
        .get(`/api/v1/shared/${link.token}`)
        .set('X-Share-Access', grant.accessToken)
        .expect(200),
    );
    expect(opened.title).toBe('비밀 (' + String(d.round) + '회차)');
    // 다른 링크의 토큰·잘못된 토큰으로는 열리지 않는다
    await request(http)
      .get(`/api/v1/shared/${link.token}`)
      .set('X-Share-Access', `${grant.accessToken}x`)
      .expect(403);
    // 열람 수는 실제로 열린 것만 센다
    expect(
      (await prisma.shareLink.findUniqueOrThrow({ where: { publicId: link.id } })).viewCount,
    ).toBe(1);

    // 링크마다 틀린 횟수를 누적해 10번째에 막고, 막힌 동안은 맞는 비밀번호도 확인하지 않고 429 (IP 제한과 따로, 서비스로 직접 확인)
    // 위에서 한 번 틀렸고(맞힌 시도는 세지 않는다), 맞힌 사람이 있어도 그 기록은 지워지지 않으므로 9번 더 틀리면 10번째다
    const shares = app.get(ShareLinkService);
    for (let i = 0; i < 9; i++) {
      expect(await failureCode(shares.unlock(link.token, `wrong-${i}`))).toBe('INVALID_PASSWORD');
    }
    expect(await failureCode(shares.unlock(link.token, '0412'))).toBe('TOO_MANY_REQUESTS');
    await finish(d.id);
  });

  it('같은 링크로 동시에 보낸 비밀번호 확인도 막기 전까지 10번까지만 검증한다', async () => {
    const d = await sentDelivery('동시 확인', [[await png('#79a'), 'c2.png']]);
    const link = data<{ token: string }>(
      await api('member').post(`/deliveries/${d.id}/share-links`, { password: '2580' }).expect(201),
    );
    const shares = app.get(ShareLinkService);
    // 비밀번호 검증이 오래 걸리는 상황(argon2 스레드가 붐빔)을 만들어, 모든 요청이 첫 검증 결과보다 먼저 시작되게 한다
    const realVerify = passwordUtil.verifyPassword;
    const slowVerify = jest
      .spyOn(passwordUtil, 'verifyPassword')
      .mockImplementation(async (hash, password) => {
        await sleep(500);
        return realVerify(hash, password);
      });
    let codes: string[];
    try {
      // 결과를 기다리지 않고 한꺼번에 보낸다
      codes = await Promise.all(
        Array.from({ length: 25 }, (_, i) => failureCode(shares.unlock(link.token, `w-${i}`))),
      );
    } finally {
      slowVerify.mockRestore();
    }
    expect(codes.filter((c) => c === 'INVALID_PASSWORD')).toHaveLength(10);
    expect(codes.filter((c) => c === 'TOO_MANY_REQUESTS')).toHaveLength(15);
    // 맞는 비밀번호도 막힌 동안은 확인하지 않는다
    expect(await failureCode(shares.unlock(link.token, '2580'))).toBe('TOO_MANY_REQUESTS');
    // 같은 DB를 쓰는 다른 서버(또는 재시작한 서버)로 들어온 확인도 막혀 있다.
    // 횟수를 서버 메모리에 두면 서버마다·재시작할 때마다 10번씩 새로 시도할 수 있으므로 DB 행에서 센다 (unlock-lockout.ts)
    const otherServer = new ShareLinkService(
      app.get(PrismaService),
      app.get(AccessService),
      app.get(ActivityLogService),
      app.get(DeliveryService),
      app.get(DraftService),
      app.get(FileService),
      app.get(ConfigService),
      app.get(SystemSettingsService),
    );
    expect(await failureCode(otherServer.unlock(link.token, '2580'))).toBe('TOO_MANY_REQUESTS');
    await finish(d.id);
  });

  it('맞는 비밀번호와 동시에 들어온 확인은 정해진 횟수 안에서 각자 결과를 받는다', async () => {
    const d = await sentDelivery('동시 성공', [[await png('#79b'), 'c3.png']]);
    const link = data<{ token: string }>(
      await api('member').post(`/deliveries/${d.id}/share-links`, { password: '1357' }).expect(201),
    );
    const shares = app.get(ShareLinkService);
    const results = await Promise.allSettled([
      shares.unlock(link.token, '1357'),
      shares.unlock(link.token, 'nope'),
      shares.unlock(link.token, '1357'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    // 맞힌 시도는 횟수에서 빠지고 틀린 1회만 남는다. 이어서 맞는 비밀번호로 다시 받을 수 있다
    await expect(shares.unlock(link.token, '1357')).resolves.toHaveProperty('accessToken');
    const row = await prisma.shareLink.findUniqueOrThrow({
      where: { tokenHash: sha256(link.token) },
    });
    expect(row.unlockFailures).toBe(1);
    expect(row.unlockBlockedUntil).toBeNull();
    await finish(d.id);
  });

  // 확인을 시작할 때 미리 1회로 세므로, 9번 틀린 링크에서 맞는 비밀번호를 보내면 그 시도가 10번째가 되어 막는 시각이 정해진다.
  // 맞힌 뒤 그 막힘을 거두지 않으면 맞힌 사람은 토큰을 받는데 다음 사람은 맞는 비밀번호로도 15분 동안 막힌다 (unlock-lockout.ts)
  it('9번 틀린 뒤 맞힌 시도가 만든 막힘은 풀리고, 다른 사람의 틀린 시도가 10번에 닿은 막힘은 남는다', async () => {
    const d = await sentDelivery('맞힌 뒤 막힘', [[await png('#79d'), 'c5.png']]);
    const link = data<{ id: string; token: string }>(
      await api('member').post(`/deliveries/${d.id}/share-links`, { password: '4826' }).expect(201),
    );
    const shares = app.get(ShareLinkService);
    const linkRow = () => prisma.shareLink.findUniqueOrThrow({ where: { publicId: link.id } });
    for (let i = 0; i < 9; i++) {
      expect(await failureCode(shares.unlock(link.token, `wrong-${i}`))).toBe('INVALID_PASSWORD');
    }
    // 10번째 시도로 맞힌다 → 토큰을 받고, 이 시도가 만든 막힘은 남지 않는다
    await expect(shares.unlock(link.token, '4826')).resolves.toHaveProperty('accessToken');
    expect(await linkRow()).toMatchObject({ unlockFailures: 9, unlockBlockedUntil: null });
    // 새로 온 사람도 맞는 비밀번호로 바로 연다 (API 경로로 확인)
    const grant = data<{ accessToken: string }>(
      await request(http)
        .post(`/api/v1/shared/${link.token}/unlock`)
        .send({ password: '4826' })
        .expect(200),
    );
    await request(http)
      .get(`/api/v1/shared/${link.token}`)
      .set('X-Share-Access', grant.accessToken)
      .expect(200);
    expect(await linkRow()).toMatchObject({ unlockFailures: 9, unlockBlockedUntil: null });

    // 그다음 틀린 시도가 실제로 10번째 실패가 되면 막히고, 막힌 동안은 맞는 비밀번호도 429 (맞힌 기록이 틀린 기록을 지우지 않는다)
    expect(await failureCode(shares.unlock(link.token, 'wrong-10'))).toBe('INVALID_PASSWORD');
    expect(await failureCode(shares.unlock(link.token, '4826'))).toBe('TOO_MANY_REQUESTS');
    const blocked = await linkRow();
    expect(blocked.unlockFailures).toBe(10);
    expect(blocked.unlockBlockedUntil!.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
    await finish(d.id);
  });

  it('공유 링크 만들기는 워크스페이스 행을 프로젝트 행보다 먼저 잡아, 같은 순서로 잠그는 요청과 교착되지 않는다', async () => {
    const d = await sentDelivery('잠금 순서 링크', [[await png('#79c'), 'c4.png']]);
    const projectRow = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    // 워크스페이스 행을 먼저 잡고 프로젝트 행을 잡는 쓰기와 같은 순서: 워크스페이스 행 FOR UPDATE → 프로젝트 행 FOR UPDATE.
    // 링크 만들기가 프로젝트 행을 먼저 잡았다면(share_links INSERT의 외래 키 확인) 두 번째 잠금을 바로 얻을 수 없다
    const other = new PrismaClient({ adapter: prismaAdapter() });
    let creating: Promise<request.Response> | undefined;
    let projectFree = false;
    try {
      await other.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${projectRow.workspaceId} FOR UPDATE`;
          creating = api('member')
            .post(`/deliveries/${d.id}/share-links`, {})
            .then((r) => r);
          await waitUntilBlocked(tx, creating);
          projectFree = await tx.$queryRaw`
            SELECT id FROM projects WHERE id = ${projectRow.id} FOR UPDATE NOWAIT`.then(
            () => true,
            () => false,
          );
        },
        { timeout: 15_000 },
      );
    } finally {
      await other.$disconnect();
    }
    expect(projectFree).toBe(true);
    expect((await creating!).status).toBe(201);
    await finish(d.id);
  });

  // ---------- 수령 확인 리마인더·자동 확정 ----------

  it('응답이 없으면 3·7일째 리마인더를 한 번씩 보내고, 기한이 지나면 시스템이 수령 확정한다', async () => {
    const reminders = app.get(DeliveryReminderService);
    const before = Date.now();
    const d = await sentDelivery('리마인더', [[await png('#abc'), 'r.png']]);
    // 납품할 때 기한을 정해 알린다
    const days = (new Date(d.autoAcceptAt!).getTime() - before) / DAY;
    expect(days).toBeGreaterThan(13.99);
    expect(days).toBeLessThan(14.01);
    // 납품 알림도 지연된 큐 작업으로 나간다 (delivery-reminder.service.ts [납품·결정 알림])
    const findSentMail = () =>
      mails.find(
        (m) =>
          m.to.startsWith('dso-client') &&
          m.subject === `[Scenarié] "캔들 촬영" ${d.round}회차 납품`,
      );
    await runDelayedNotices();
    await waitFor(() => findSentMail() !== undefined, '납품 알림');
    expect(findSentMail()?.text).toContain('자동으로 수령 확인돼요');

    const row = await prisma.delivery.findUniqueOrThrow({ where: { publicId: d.id } });
    const age = async (sentDaysAgo: number) =>
      prisma.delivery.update({
        where: { id: row.id },
        data: {
          sentAt: new Date(Date.now() - sentDaysAgo * DAY),
          autoAcceptAt: new Date(Date.now() + (14 - sentDaysAgo) * DAY),
        },
      });
    const reminderMails = () =>
      mails.filter((m) => m.to.startsWith('dso-client') && m.subject.includes('확인을 기다리고'));

    await age(3.1);
    expect((await reminders.sweep()).reminded).toBeGreaterThanOrEqual(1);
    await runDelayedNotices();
    await waitFor(() => reminderMails().length === 1, '첫 리마인더');
    expect(reminderMails()[0].text).toContain('자동으로 수령 확인');
    // 이미 보낸 단계는 다음 점검이 다시 고르지 않는다: 단계도 그대로이고 새 메일 작업도 없다
    // (두 점검이 같은 회차를 동시에 고르는 경우는 아래 "점검 두 번이 같은 회차를 동시에 고르면" 테스트)
    await reminders.sweep();
    expect((await prisma.delivery.findUniqueOrThrow({ where: { id: row.id } })).reminderCount).toBe(
      1,
    );
    const noticeQueue = app.get<Queue>(getQueueToken(DELIVERY_NOTICE_QUEUE));
    expect(
      (await noticeQueue.getDelayed()).filter(
        (j) => (j.data as { deliveryId?: string }).deliveryId === d.id,
      ),
    ).toEqual([]);
    expect(reminderMails()).toHaveLength(1);

    await age(7.5);
    await reminders.sweep();
    await runDelayedNotices();
    await waitFor(() => reminderMails().length === 2, '두 번째 리마인더');
    expect((await prisma.delivery.findUniqueOrThrow({ where: { id: row.id } })).reminderCount).toBe(
      2,
    );

    // 기한이 지나면 자동 확정. 점검이 동시에 두 번 돌아도 한 번만 확정·기록한다
    await prisma.delivery.update({
      where: { id: row.id },
      data: { autoAcceptAt: new Date(Date.now() - 60_000) },
    });
    const results = await Promise.all([reminders.sweep(), reminders.sweep()]);
    expect(results.reduce((n, r) => n + r.autoAccepted, 0)).toBe(1);
    await runDelayedNotices();
    const accepted = data<Delivery>(await api('client').get(`/deliveries/${d.id}`).expect(200));
    expect(accepted).toMatchObject({ status: 'ACCEPTED', autoAccepted: true, decidedBy: null });
    expect(accepted.autoAcceptAt).toBeNull(); // 확인을 기다리는 회차에만 보여 준다
    const logs = await actions(row.id, 'delivery.auto_accepted');
    expect(logs).toHaveLength(1);
    expect(logs[0].payload).toMatchObject({ system: true, deliveryId: d.id });
    // 광고주 활동 기록에도 보인다
    const clientActs = data<{ action: string }[]>(
      await api('client').get(`/projects/${pid}/activities?size=100`),
    );
    expect(clientActs.some((a) => a.action === 'delivery.auto_accepted')).toBe(true);
    await waitFor(
      () =>
        mails.some((m) => m.to.startsWith('dso-client') && m.subject.includes('자동으로 수령')) &&
        mails.some((m) => m.to.startsWith('dso-member') && m.subject.includes('자동으로 수령')),
      '자동 확정 안내 메일',
    );
  });

  it('광고주가 그 사이 응답했거나 기한 없이 납품한 회차는 점검이 아무것도 하지 않는다', async () => {
    const reminders = app.get(DeliveryReminderService);
    const d = await sentDelivery('응답함', [[await png('#def'), 'x.png']]);
    await api('client').post(`/deliveries/${d.id}/request-revision`, { note: '수정' }).expect(200);
    const row = await prisma.delivery.update({
      where: { publicId: d.id },
      data: { sentAt: new Date(Date.now() - 30 * DAY), autoAcceptAt: new Date(Date.now() - DAY) },
    });
    const mailCount = mails.length;
    await reminders.sweep();
    const after = await prisma.delivery.findUniqueOrThrow({ where: { id: row.id } });
    expect(after).toMatchObject({
      status: 'REVISION_REQUESTED',
      autoAccepted: false,
      reminderCount: 0,
    });

    // 기한이 없는(자동 확정이 꺼진 동안 납품한) 회차: 리마인더는 가도 자동 확정은 하지 않는다
    const legacy = await sentDelivery('기한 없음', [[await png('#fed'), 'y.png']]);
    const legacyRow = await prisma.delivery.update({
      where: { publicId: legacy.id },
      data: { sentAt: new Date(Date.now() - 30 * DAY), autoAcceptAt: null },
    });
    await reminders.sweep();
    await runDelayedNotices();
    const legacyAfter = await prisma.delivery.findUniqueOrThrow({ where: { id: legacyRow.id } });
    expect(legacyAfter).toMatchObject({ status: 'SENT', reminderCount: 2 }); // 늦게 점검해도 마지막 단계 한 번
    await waitFor(
      () =>
        mails.slice(mailCount).filter((m) => m.subject.includes('확인을 기다리고')).length === 1,
      '기한 없는 회차의 리마인더',
    );
    expect(mails.slice(mailCount).some((m) => m.subject.includes('자동으로 수령'))).toBe(false);
    await finish(legacy.id);
  });

  it('점검 두 번이 같은 회차를 동시에 고르면 리마인더 단계는 한 번만 올리고 메일도 한 통만 보낸다', async () => {
    const reminders = app.get(DeliveryReminderService);
    const d = await sentDelivery('겹친 점검', [[await png('#a5a'), 'o.png']]);
    const row = await prisma.delivery.update({
      where: { publicId: d.id },
      data: { sentAt: new Date(Date.now() - 3.1 * DAY) },
    });
    const reminderMails = () =>
      mails.filter((m) => m.to.startsWith('dso-client') && m.subject.includes('확인을 기다리고'));
    const before = reminderMails().length;

    // 두 점검이 모두 후보를 읽은 뒤(둘 다 reminderCount 0으로 봄)에야 단계를 올리러 가게 붙잡는다.
    // 이렇게 해야 "먼저 커밋한 점검의 결과를 뒤 점검이 후보 단계에서 이미 보는" 순차 실행으로 빠지지 않고,
    // 단계를 올리는 조건부 UPDATE(reminderCount가 읽은 값 그대로일 때만)가 실제로 두 번째 점검을 막는지 확인할 수 있다.
    type Internals = { remind(c: { id: bigint }, stage: number): Promise<boolean> };
    const internals = reminders as unknown as Internals;
    const original = internals.remind.bind(reminders);
    let arrived = 0;
    let release = () => {};
    const bothPicked = new Promise<void>((r) => (release = r));
    const outcomes: boolean[] = [];
    const hold = jest.spyOn(internals, 'remind').mockImplementation(async (c, stage) => {
      if (c.id !== row.id) return original(c, stage); // 다른 회차는 그대로
      if (++arrived === 2) release();
      // 두 번째 점검이 끝내 오지 않으면(겹치지 않음) 오래 붙잡지 않는다. 아래 arrived 확인에서 실패한다
      await Promise.race([bothPicked, sleep(5_000)]);
      const raised = await original(c, stage);
      outcomes.push(raised);
      return raised;
    });
    try {
      await Promise.all([reminders.sweep(), reminders.sweep()]);
    } finally {
      hold.mockRestore();
    }
    expect(arrived).toBe(2); // 두 점검이 실제로 같은 회차를 함께 골랐다
    expect(outcomes.sort()).toEqual([false, true]); // 단계를 올린 것은 한쪽뿐
    expect((await prisma.delivery.findUniqueOrThrow({ where: { id: row.id } })).reminderCount).toBe(
      1,
    );
    // 지연된 메일 작업을 바로 실행시켜, 두 통째가 있다면 여기서 드러나게 한다
    await runDelayedNotices();
    await waitFor(() => reminderMails().length === before + 1, '겹친 점검의 리마인더');
    await sleep(300); // 더 오는 메일이 없는지 잠시 본다
    expect(reminderMails()).toHaveLength(before + 1);

    // ----- 워커가 보내기 직전에 다시 확인하는 것 (메일 작업이 큐에 들어간 뒤 상태가 바뀐 경우) -----
    const sendsFor = async (stage: number) => {
      const n = reminderMails().length;
      await reminders.deliver({
        kind: 'REMINDER',
        deliveryId: d.id,
        userId: users.client.publicId,
        stage,
      });
      return reminderMails().length - n;
    };
    // 기준: 회차가 그 단계 그대로면 보낸다 (아래의 "보내지 않음"이 다른 이유로 막힌 것이 아님을 확인)
    expect(await sendsFor(1)).toBe(1);
    // 그 사이 더 늦은 단계가 나갔으면 앞 단계 작업은 보내지 않는다
    await prisma.delivery.update({ where: { id: row.id }, data: { reminderCount: 2 } });
    expect(await sendsFor(1)).toBe(0);
    expect(await sendsFor(2)).toBe(1);
    // 그 사이 이 프로젝트의 광고주에서 빠졌으면 보내지 않는다
    await prisma.projectMember.deleteMany({
      where: { projectId: row.projectId, userId: users.client.id, role: 'CLIENT' },
    });
    try {
      expect(await sendsFor(2)).toBe(0);
    } finally {
      await prisma.projectMember.create({
        data: { projectId: row.projectId, userId: users.client.id, role: 'CLIENT' },
      });
    }
    // 그 사이 광고주가 응답했으면(SENT가 아님) 보내지 않는다
    await finish(d.id);
    expect(await sendsFor(2)).toBe(0);
  });

  it('알림 작업을 큐에 넣지 못해도 리마인더 단계·자동 확정은 기록되고, 남은 알림은 대기열 점검이 넣어 보낸다', async () => {
    const reminders = app.get(DeliveryReminderService);
    const queue = app.get<Queue>(getQueueToken(DELIVERY_NOTICE_QUEUE));
    const d = await sentDelivery('큐 장애', [[await png('#0a0'), 'q.png']]);
    const row = await prisma.delivery.update({
      where: { publicId: d.id },
      data: { sentAt: new Date(Date.now() - 3.1 * DAY) },
    });
    const reminderMails = () =>
      mails.filter(
        (m) =>
          m.to.startsWith('dso-client') &&
          m.subject.includes('확인을 기다리고') &&
          m.text.includes('「큐 장애」'),
      );
    // 납품 알림이 끝나 이 회차의 대기열이 비기를 기다린다 (아래에서 남은 행이 리마인더뿐인지 보려고)
    await waitOutboxDrained(d.id);

    // 리마인더: 큐에 넣지 못해도 단계는 올라가고(다음 점검이 같은 단계를 다시 고르지 않는다), 알림은 대기열에 남는다
    const down = jest.spyOn(queue, 'addBulk').mockRejectedValueOnce(new Error('redis unavailable'));
    try {
      expect((await reminders.sweep()).reminded).toBeGreaterThanOrEqual(1);
      expect(down).toHaveBeenCalled();
    } finally {
      down.mockRestore();
    }
    expect((await prisma.delivery.findUniqueOrThrow({ where: { id: row.id } })).reminderCount).toBe(
      1,
    );
    expect(await outboxKinds(d.id)).toEqual(['REMINDER']);
    await sleep(300);
    expect(reminderMails()).toHaveLength(0);
    // Redis가 돌아온 뒤 대기열 점검이 넣어 보내고, 끝난 행은 지운다
    expect(await sweepOutboxFor(d.id)).toBeGreaterThanOrEqual(1);
    await waitFor(() => reminderMails().length === 1, '복구 뒤 리마인더');
    await waitOutboxDrained(d.id);
    // 같은 알림을 점검이 다시 넣어도 이미 끝난 알림이라 두 번 보내지 않는다
    await reminders.sweep();
    await sleep(300);
    expect(reminderMails()).toHaveLength(1);

    // 자동 확정: 큐에 넣지 못해도 확정·활동 기록은 남고, 안내 메일은 대기열 점검이 보낸다
    await prisma.delivery.update({
      where: { id: row.id },
      data: { autoAcceptAt: new Date(Date.now() - 60_000) },
    });
    const down2 = jest
      .spyOn(queue, 'addBulk')
      .mockRejectedValueOnce(new Error('redis unavailable'));
    try {
      expect((await reminders.sweep()).autoAccepted).toBe(1);
    } finally {
      down2.mockRestore();
    }
    expect((await prisma.delivery.findUniqueOrThrow({ where: { id: row.id } })).status).toBe(
      'ACCEPTED',
    );
    expect(await actions(row.id, 'delivery.auto_accepted')).toHaveLength(1);
    expect((await outboxKinds(d.id)).sort()).toEqual(['AUTO_ACCEPTED', 'AUTO_ACCEPTED']); // 광고주·제작자
    await sweepOutboxFor(d.id);
    await waitFor(
      () =>
        mails.some(
          (m) =>
            m.to.startsWith('dso-client') &&
            m.subject.includes('자동으로 수령') &&
            m.text.includes(`${d.round}회차`),
        ) &&
        mails.some(
          (m) =>
            m.to.startsWith('dso-member') &&
            m.subject.includes('자동으로 수령') &&
            m.text.includes(`${d.round}회차`),
        ),
      '복구 뒤 자동 확정 안내',
    );
  });

  // ---------- 납품·결정 알림 ----------

  /** 지연된 알림 작업을 계속 앞당기며(재시도 백오프로 다시 지연된 작업 포함) 기다린다 */
  const waitForNotice = async (check: () => boolean, what: string) => {
    for (let i = 0; i < 150; i++) {
      await runDelayedNotices();
      if (check()) return;
      await sleep(100);
    }
    throw new Error(`기다린 일이 일어나지 않음: ${what}`);
  };

  it('납품·결정 알림은 응답을 붙잡지 않고 큐로 나가며, 메일 서버가 잠깐 실패하면 다시 보낸다', async () => {
    const title = '알림 재시도';
    const arrived = `결과물 「${title}」이 도착했어요`;
    const sentMails = () =>
      mails.filter((m) => m.to.startsWith('dso-client') && m.text.includes(arrived));

    // 이 회차의 납품 알림 첫 시도는 메일 서버가 응답하지 않고 붙잡혀 있다가 오류로 끝나게 한다 → 워커가 다시 시도해 보낸다
    // beforeAll에서 만든 가짜 send를 그대로 받는다 (이미 가짜이면 spyOn은 그 가짜를 돌려준다). 끝나면 원래 동작으로 되돌린다
    const send = jest.spyOn(MailService.prototype, 'send');
    const first: { release?: () => void } = {};
    send.mockImplementation((m: Mail) => {
      if (m.text.includes(arrived) && !first.release) {
        return new Promise<void>((_, reject) => {
          first.release = () => reject(new Error('smtp unavailable'));
        });
      }
      mails.push(m);
      return Promise.resolve();
    });
    try {
      // 메일 서버가 응답하지 않는 동안에도 납품 응답은 나온다 (요청 안에서 메일 서버를 기다리지 않는다)
      const d = await sentDelivery(title, [[await png('#123'), 'n.png']]);
      expect(d.status).toBe('SENT');
      await waitFor(() => first.release !== undefined, '첫 발송 시도');
      expect(sentMails()).toHaveLength(0);
      first.release!();
      await waitForNotice(() => sentMails().length === 1, '다시 시도한 납품 알림');

      // 광고주의 결정 알림도 응답과 따로, 커밋된 회차 행(광고주가 쓴 내용 포함)으로 보낸다
      const decided = () =>
        mails.filter(
          (m) =>
            m.to.startsWith('dso-member') &&
            m.subject === `[Scenarié] "캔들 촬영" ${d.round}회차 납품 — 광고주가 수령을 확인했어요`,
        );
      await api('client').post(`/deliveries/${d.id}/accept`, { note: '잘 받았어요' }).expect(200);
      await waitForNotice(() => decided().length === 1, '수령 확인 알림');
      expect(decided()[0].text).toContain('잘 받았어요');
      await waitOutboxDrained(d.id); // 끝난 알림은 대기열에서 지운다
    } finally {
      send.mockImplementation((m: Mail) => {
        mails.push(m);
        return Promise.resolve();
      });
    }
    expect(sentMails()).toHaveLength(1);
  });

  it('알림 작업을 큐에 넣지 못해도 납품·결정은 저장되고, 남은 알림은 대기열 점검이 넣어 보낸다', async () => {
    const queue = app.get<Queue>(getQueueToken(DELIVERY_NOTICE_QUEUE));
    const d = data<Delivery>(
      await api('member')
        .post(`/projects/${pid}/deliveries`, { title: '큐 장애 납품' })
        .expect(201),
    );
    await api('member')
      .upload(`/deliveries/${d.id}/files`, await png('#321'), 'q.png')
      .expect(201);
    const row = await prisma.delivery.findUniqueOrThrow({ where: { publicId: d.id } });
    const sentMails = () =>
      mails.filter(
        (m) =>
          m.to.startsWith('dso-client') && m.text.includes('결과물 「큐 장애 납품」이 도착했어요'),
      );
    const decidedMails = () =>
      mails.filter(
        (m) =>
          m.to.startsWith('dso-member') &&
          m.subject === `[Scenarié] "캔들 촬영" ${d.round}회차 납품 — 광고주가 수령을 확인했어요`,
      );

    // 납품: Redis가 내려가 있어도 납품은 커밋되고(200), 알림은 대기열에 남는다
    const down = jest.spyOn(queue, 'addBulk').mockRejectedValueOnce(new Error('redis unavailable'));
    try {
      await api('member').post(`/deliveries/${d.id}/send`, {}).expect(200);
      expect(down).toHaveBeenCalled();
    } finally {
      down.mockRestore();
    }
    expect((await prisma.delivery.findUniqueOrThrow({ where: { id: row.id } })).status).toBe(
      'SENT',
    );
    expect(await actions(row.id, 'delivery.sent')).toHaveLength(1);
    expect(await outboxKinds(d.id)).toEqual(['SENT']);
    await sleep(300);
    expect(sentMails()).toHaveLength(0);
    // Redis가 돌아온 뒤 대기열 점검이 넣어 보낸다
    expect(await sweepOutboxFor(d.id)).toBe(1);
    await waitFor(() => sentMails().length === 1, '복구 뒤 납품 알림');
    await waitOutboxDrained(d.id);

    // 광고주의 결정도 같다
    const down2 = jest
      .spyOn(queue, 'addBulk')
      .mockRejectedValueOnce(new Error('redis unavailable'));
    try {
      await api('client').post(`/deliveries/${d.id}/accept`, {}).expect(200);
    } finally {
      down2.mockRestore();
    }
    expect((await prisma.delivery.findUniqueOrThrow({ where: { id: row.id } })).status).toBe(
      'ACCEPTED',
    );
    expect(await outboxKinds(d.id)).toEqual(['DECIDED']);
    await sweepOutboxFor(d.id);
    await waitFor(() => decidedMails().length === 1, '복구 뒤 수령 확인 알림');
    await waitOutboxDrained(d.id);
    // 끝난 알림을 점검이 다시 고르지 않고, 메일도 한 통씩이다
    expect(await sweepOutboxFor(d.id)).toBe(0);
    await sleep(300);
    expect(sentMails()).toHaveLength(1);
    expect(decidedMails()).toHaveLength(1);
  });

  it('커밋에 실패한 시도의 알림 작업이 다시 시도한 커밋보다 먼저 실행돼도, 커밋된 납품·결정·리마인더 알림은 한 번씩 나간다', async () => {
    const reminders = app.get(DeliveryReminderService);
    const queue = app.get<Queue>(getQueueToken(DELIVERY_NOTICE_QUEUE));
    type Row = { status: string; reminderCount: number };

    /**
     * 회차 deliveryId의 상태를 바꾸는 다음 트랜잭션 하나에 끼어든다: 트랜잭션 함수가 끝까지(알림 준비까지) 실행된 뒤,
     * 커밋 직전에 beforeCommit을 실행한다. beforeCommit이 던지면 그 트랜잭션은 롤백된다 (모든 문장을 마친 뒤 커밋이
     * 실패한 것과 같다). 다른 트랜잭션(다른 회차·다른 요청)은 그대로 둔다: 같은 트랜잭션 안에서 그 회차를 다시 읽어,
     * 커밋 전인 변경(changed)이 보이는 트랜잭션만 고른다.
     */
    const interceptCommit = (
      deliveryId: bigint,
      changed: (r: Row) => boolean,
      beforeCommit: () => Promise<void>,
    ) => {
      type Itx = (
        fn: (tx: Prisma.TransactionClient) => Promise<unknown>,
        opts?: unknown,
      ) => unknown;
      const original = prisma.$transaction.bind(prisma) as unknown as Itx;
      let fired = false;
      const intercepted: Itx = (fn, opts) => {
        // 배열 형태($transaction([...]))는 그대로 넘긴다
        if (typeof fn !== 'function') return original(fn, opts);
        return original(async (tx) => {
          const result = await fn(tx);
          if (!fired) {
            const r = await tx.delivery.findUniqueOrThrow({
              where: { id: deliveryId },
              select: { status: true, reminderCount: true },
            });
            if (changed(r)) {
              fired = true;
              await beforeCommit();
            }
          }
          return result;
        }, opts);
      };
      return jest.spyOn(prisma, '$transaction').mockImplementation(intercepted as never);
    };
    /** 회차의 아직 끝나지 않은 알림 작업 (대기·지연·실행 중) */
    const pendingJobs = async (did: string) =>
      (await queue.getJobs(['delayed', 'waiting', 'active', 'prioritized', 'paused'])).filter(
        (j) => (j?.data as { deliveryId?: string } | undefined)?.deliveryId === did,
      );
    /** 앞선 시도가 남긴 작업이 있으면 지금 실행시키고 끝날 때까지 기다린다 (다시 시도한 트랜잭션의 커밋 전에 부른다) */
    const runLeftovers = async (did: string) => {
      for (let i = 0; i < 100; i++) {
        const jobs = await pendingJobs(did);
        if (jobs.length === 0) return;
        for (const j of jobs) if (await j.isDelayed()) await j.promote();
        await sleep(50);
      }
      throw new Error('앞선 시도의 알림 작업이 끝나지 않음');
    };
    /**
     * 커밋에 실패하는 시도 → 다시 시도. 다시 시도한 트랜잭션은 커밋 직전에 앞선 시도가 남긴 작업을 먼저 실행시킨다
     * (앞선 시도의 작업이 다시 시도한 커밋보다 먼저 실행되는 순서를 그대로 만든다)
     */
    const failThenRetry = async (
      did: { id: string; row: bigint },
      changed: (r: Row) => boolean,
      attempt: () => Promise<unknown>,
      retry: () => Promise<unknown>,
    ) => {
      const failing = interceptCommit(did.row, changed, () =>
        Promise.reject(new Error('commit failed')),
      );
      try {
        await attempt();
      } finally {
        failing.mockRestore();
      }
      const racing = interceptCommit(did.row, changed, () => runLeftovers(did.id));
      try {
        await retry();
      } finally {
        racing.mockRestore();
      }
    };
    /** 준비 중 회차 + 파일 (납품 전) */
    const preparing = async (title: string) => {
      const created = data<Delivery>(
        await api('member').post(`/projects/${pid}/deliveries`, { title }).expect(201),
      );
      await api('member')
        .upload(`/deliveries/${created.id}/files`, await png('#9a9'), 'c.png')
        .expect(201);
      const r = await prisma.delivery.findUniqueOrThrow({ where: { publicId: created.id } });
      return { ...created, row: r.id };
    };

    // ----- 납품 (SENT) → 광고주의 결정 (DECIDED) -----
    const d = await preparing('커밋 실패 뒤 납품');
    const subject = `[Scenarié] "캔들 촬영" ${d.round}회차 납품`;
    const sentMails = () =>
      mails.filter((m) => m.to.startsWith('dso-client') && m.subject === subject);
    const decidedMails = () =>
      mails.filter(
        (m) =>
          m.to.startsWith('dso-member') && m.subject === `${subject} — 광고주가 수령을 확인했어요`,
      );

    await failThenRetry(
      d,
      (r) => r.status === 'SENT',
      async () => {
        const res = await api('member').post(`/deliveries/${d.id}/send`, {}).expect(500);
        expect(errorCode(res)).toBe('INTERNAL_ERROR');
        expect(await deliveryStatus(d.id)).toBe('PREPARING'); // 롤백됨
        // 롤백된 시도는 알림을 남기지 않는다. 혹시 남은 작업이 있다면 지우지 않고 그대로 두어, 아래 다시 시도한
        // 트랜잭션의 커밋 직전에 실행되게 한다 (같은 알림의 작업이 겹쳐도 커밋된 납품의 알림이 빠지지 않는지 본다)
        expect(await outboxKinds(d.id)).toEqual([]);
        expect(sentMails()).toHaveLength(0);
      },
      () => api('member').post(`/deliveries/${d.id}/send`, {}).expect(200),
    );
    expect(await deliveryStatus(d.id)).toBe('SENT');
    await waitForNotice(() => sentMails().length >= 1, '커밋된 납품의 알림');

    await failThenRetry(
      d,
      (r) => r.status === 'ACCEPTED',
      async () => {
        await api('client').post(`/deliveries/${d.id}/accept`, { note: '확인' }).expect(500);
        expect(await deliveryStatus(d.id)).toBe('SENT');
        expect(decidedMails()).toHaveLength(0);
      },
      () => api('client').post(`/deliveries/${d.id}/accept`, { note: '확인' }).expect(200),
    );
    expect(await deliveryStatus(d.id)).toBe('ACCEPTED');
    await waitForNotice(() => decidedMails().length >= 1, '커밋된 결정의 알림');

    // ----- 리마인더 (REMINDER): 점검의 단계 올리기가 커밋에 실패하면 다음 점검이 다시 올린다 -----
    const r = await preparing('커밋 실패 뒤 리마인더');
    await api('member').post(`/deliveries/${r.id}/send`, {}).expect(200);
    await waitOutboxDrained(r.id); // 납품 알림은 끝낸다
    await prisma.delivery.update({
      where: { id: r.row },
      data: { sentAt: new Date(Date.now() - 3.1 * DAY) },
    });
    const reminderMails = () =>
      mails.filter(
        (m) =>
          m.to.startsWith('dso-client') &&
          m.subject.includes('확인을 기다리고') &&
          m.text.includes('커밋 실패 뒤 리마인더'),
      );
    await failThenRetry(
      r,
      (x) => x.reminderCount === 1,
      async () => {
        await reminders.sweep(); // 이 회차의 단계 올리기는 롤백된다 (점검은 다른 회차를 계속 처리한다)
        expect(
          (await prisma.delivery.findUniqueOrThrow({ where: { id: r.row } })).reminderCount,
        ).toBe(0);
        expect(reminderMails()).toHaveLength(0);
      },
      async () => expect((await reminders.sweep()).reminded).toBeGreaterThanOrEqual(1),
    );
    expect((await prisma.delivery.findUniqueOrThrow({ where: { id: r.row } })).reminderCount).toBe(
      1,
    );
    await waitForNotice(() => reminderMails().length >= 1, '커밋된 리마인더');

    // 더 오는 메일이 없는지 잠시 본다: 커밋된 알림마다 한 통씩
    await sleep(300);
    await runDelayedNotices();
    await sleep(300);
    expect(sentMails()).toHaveLength(1);
    expect(decidedMails()).toHaveLength(1);
    expect(reminderMails()).toHaveLength(1);
    await finish(r.id);
  });

  it('납품하는 사이 커밋된 제목 수정은 납품 알림에도 반영된다', async () => {
    const reminders = app.get(DeliveryReminderService);
    const d = data<Delivery>(
      await api('member').post(`/projects/${pid}/deliveries`, { title: '예전 제목' }).expect(201),
    );
    await api('member')
      .upload(`/deliveries/${d.id}/files`, await png('#456'), 't.png')
      .expect(201);

    // send가 회차를 읽은 뒤, 상태를 바꾸는 트랜잭션 전에 제목 수정이 커밋되게 한다
    const original = reminders.sentNoticeJobs.bind(reminders);
    const between = jest.spyOn(reminders, 'sentNoticeJobs').mockImplementation(async (x) => {
      await api('member').patch(`/deliveries/${d.id}`, { title: '바뀐 제목' }).expect(200);
      return original(x);
    });
    try {
      const sent = data<Delivery>(
        await api('member').post(`/deliveries/${d.id}/send`, {}).expect(200),
      );
      expect(sent.title).toBe('바뀐 제목');
    } finally {
      between.mockRestore();
    }
    const subject = `[Scenarié] "캔들 촬영" ${d.round}회차 납품`;
    const sentMail = () =>
      mails.find((m) => m.to.startsWith('dso-client') && m.subject === subject);
    await waitForNotice(() => sentMail() !== undefined, '납품 알림');
    expect(sentMail()?.text).toContain('결과물 「바뀐 제목」이 도착했어요');
    expect(sentMail()?.text).not.toContain('예전 제목');
    await finish(d.id);
  });

  // ---------- 업로드 중 보관 ----------

  it('납품 파일을 받는 동안 프로젝트가 보관되면 파일을 추가하지 않는다 (409)', async () => {
    const d = data<Delivery>(
      await api('member')
        .post(`/projects/${pid}/deliveries`, { title: '업로드 중 보관' })
        .expect(201),
    );
    const row = await prisma.delivery.findUniqueOrThrow({ where: { publicId: d.id } });
    // 파일을 저장소에 쓰는 동안(보관 확인 이후) 다른 관리자가 프로젝트를 보관한 상황을 만든다
    const spy = jest
      .spyOn(FileService.prototype, 'storeDeliverable')
      .mockImplementationOnce(async function (this: FileService, params) {
        await prisma.project.update({ where: { publicId: pid }, data: { archivedAt: new Date() } });
        spy.mockRestore(); // 원래 메서드로 되돌린 뒤 이어서 실제로 저장한다
        return this.storeDeliverable(params);
      });
    try {
      const res = await api('member')
        .upload(`/deliveries/${d.id}/files`, await png('#a0a'), 'late.png')
        .expect(409);
      expect((res.body as { error: { code: string } }).error.code).toBe('PROJECT_ARCHIVED');
    } finally {
      spy.mockRestore();
      await prisma.project.update({ where: { publicId: pid }, data: { archivedAt: null } });
    }
    expect(await prisma.file.count({ where: { deliveryId: row.id } })).toBe(0);
    await api('member').del(`/deliveries/${d.id}`).expect(204); // 다음 테스트를 위해 폐기
  });

  // ---------- 종료된 프로젝트와 납품 ----------

  it('진행 중인 회차가 있으면 프로젝트를 종료할 수 없고, 종료된 프로젝트에는 새 회차를 만들 수 없다', async () => {
    const p = data<{ id: string }>(
      await api('owner')
        .post(`/workspaces/${wid}/projects`, {
          title: '종료 확인',
          clientName: '빛솔',
          assigneeIds: [users.member.publicId],
        })
        .expect(201),
    ).id;
    const row = await prisma.project.findUniqueOrThrow({ where: { publicId: p } });
    await prisma.projectMember.create({
      data: { projectId: row.id, userId: users.client.id, role: 'CLIENT' },
    });
    await prisma.project.update({ where: { id: row.id }, data: { status: 'APPROVED' } });
    const close = () => api('owner').post(`/projects/${p}/status`, { status: 'CLOSED' });
    const projectStatus = async () =>
      (await prisma.project.findUniqueOrThrow({ where: { id: row.id } })).status;

    // 납품한 회차(SENT)가 광고주의 확인을 기다리는 중이면 종료하지 않는다
    const d1 = data<Delivery>(
      await api('member').post(`/projects/${p}/deliveries`, { title: '1차' }).expect(201),
    );
    await api('member')
      .upload(`/deliveries/${d1.id}/files`, await png('#a11'), 'a.png')
      .expect(201);
    await api('member').post(`/deliveries/${d1.id}/send`, {}).expect(200);
    expect(await projectStatus()).toBe('DELIVERED');
    expect(errorCode(await close().expect(409))).toBe('INVALID_DELIVERY_STATE');
    expect(await projectStatus()).toBe('DELIVERED');
    await finish(d1.id);

    // 준비 중인 회차(PREPARING)가 있어도 종료하지 않는다 → 폐기하면 종료할 수 있다
    const d2 = data<Delivery>(
      await api('member').post(`/projects/${p}/deliveries`, { title: '추가분' }).expect(201),
    );
    expect(errorCode(await close().expect(409))).toBe('INVALID_DELIVERY_STATE');
    await api('member').del(`/deliveries/${d2.id}`).expect(204);
    await close().expect(200);
    expect(await projectStatus()).toBe('CLOSED');

    // 종료된 프로젝트에는 새 회차를 만들 수 없다
    expect(
      errorCode(
        await api('member').post(`/projects/${p}/deliveries`, { title: '종료 후' }).expect(409),
      ),
    ).toBe('PROJECT_CLOSED'); // 종료된 프로젝트는 읽기 전용 (access.service.ts 쓰기 공통 확인)
  });

  // ---------- 응답할 광고주가 남지 않은 회차 닫기 ----------

  /** 담당자(member)가 있고 납품할 수 있는(APPROVED) 새 프로젝트. clients는 광고주로 넣을 사용자 */
  const approvedProject = async (title: string, clients: bigint[]) => {
    const p = data<{ id: string }>(
      await api('owner')
        .post(`/workspaces/${wid}/projects`, {
          title,
          clientName: '빛솔',
          assigneeIds: [users.member.publicId],
        })
        .expect(201),
    ).id;
    const row = await prisma.project.findUniqueOrThrow({ where: { publicId: p } });
    if (clients.length > 0) {
      await prisma.projectMember.createMany({
        data: clients.map((userId) => ({ projectId: row.id, userId, role: 'CLIENT' as const })),
      });
    }
    await prisma.project.update({ where: { id: row.id }, data: { status: 'APPROVED' } });
    return { pid: p, row };
  };
  /** 담당자가 회차를 만들고 파일 하나를 올려 납품한다 */
  const sendIn = async (p: string, title: string) => {
    const d = data<Delivery>(
      await api('member').post(`/projects/${p}/deliveries`, { title }).expect(201),
    );
    await api('member')
      .upload(`/deliveries/${d.id}/files`, await png('#3a7'), 'a.png')
      .expect(201);
    await api('member').post(`/deliveries/${d.id}/send`, {}).expect(200);
    return d;
  };
  const deliveryStatus = async (did: string) =>
    (await prisma.delivery.findUniqueOrThrow({ where: { publicId: did } })).status;

  it('응답할 수 있는 광고주가 남지 않은 회차는 MANAGER가 닫고, 다음 회차·프로젝트 종료로 이어진다', async () => {
    // 응답할 수 없는 광고주(이메일 미인증, 탈퇴)는 프로젝트 광고주로 남아 있어도 닫기를 막지 않는다 (알림 받는 사람과 같은 기준)
    const unverified = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `dso-unverified.${run}@example.com`,
        name: 'unverified',
      },
    });
    const withdrawn = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `dso-withdrawn.${run}@example.com`,
        name: 'withdrawn',
        emailVerifiedAt: new Date(),
        status: 'WITHDRAWN',
        deletedAt: new Date(),
      },
    });
    const { pid: p } = await approvedProject('광고주가 떠난 납품', [
      users.client.id,
      unverified.id,
      withdrawn.id,
    ]);
    const d = await sendIn(p, '1차');
    const deliveryRow = await prisma.delivery.findUniqueOrThrow({ where: { publicId: d.id } });
    const close = (who: keyof typeof t, did = d.id) => api(who).post(`/deliveries/${did}/close`);

    // 응답할 수 있는 광고주가 있으면 팀이 광고주의 결정을 대신하지 않는다
    expect(errorCode(await close('owner').expect(409))).toBe('INVALID_DELIVERY_STATE');
    expect(await deliveryStatus(d.id)).toBe('SENT');
    // 권한은 MANAGER 이상: 담당자·광고주는 403
    expect(errorCode(await close('member').expect(403))).toBe('FORBIDDEN');
    expect(errorCode(await close('client').expect(403))).toBe('FORBIDDEN');

    // 광고주를 제외하면 응답할 수 있는 광고주가 없다. 제외된 사람에게는 회차가 보이지 않는다(404), 담당자는 여전히 403
    await api('owner').del(`/projects/${p}/clients/${users.client.publicId}`).expect(204);
    await close('client').expect(404);
    expect(errorCode(await close('member').expect(403))).toBe('FORBIDDEN');
    expect(await deliveryStatus(d.id)).toBe('SENT');

    // 보관된 프로젝트에서도 닫을 수 있다 (수령 확인·자동 확정과 같은 마무리 기록)
    await api('owner').post(`/projects/${p}/archive`).expect(200);
    const closed = data<Delivery & { closedByTeam: boolean; decidedAt: string | null }>(
      await close('owner').expect(200),
    );
    expect(closed).toMatchObject({
      status: 'ACCEPTED',
      closedByTeam: true,
      autoAccepted: false,
      decidedBy: null,
    });
    expect(closed.decidedAt).not.toBeNull();
    const logs = await actions(deliveryRow.id, 'delivery.closed');
    expect(logs).toHaveLength(1);
    expect(logs[0].actorId).toBe(users.owner.id);
    expect(logs[0].payload).toEqual({ deliveryId: d.id, round: 1, reason: 'no_eligible_client' });
    // 알림은 넣지 않는다: 이 회차의 메일 작업은 납품할 때의 납품 알림뿐이다
    const queue = app.get<Queue>(getQueueToken(DELIVERY_NOTICE_QUEUE));
    const jobs = await queue.getJobs(['delayed', 'waiting', 'active', 'completed', 'failed']);
    const kinds = jobs
      .filter((j) => (j?.data as { deliveryId?: string } | undefined)?.deliveryId === d.id)
      .map((j) => (j.data as { kind: string }).kind);
    expect(kinds.filter((k) => k !== 'SENT')).toEqual([]);

    // 이미 닫은 회차를 다시 닫으면(재전송) 같은 결과라 200, 기록은 하나뿐이다
    expect(data<{ closedByTeam: boolean }>(await close('owner').expect(200)).closedByTeam).toBe(
      true,
    );
    expect(await actions(deliveryRow.id, 'delivery.closed')).toHaveLength(1);

    // 닫은 회차는 진행 중이 아니므로 다음 회차를 만들 수 있다. 준비 중 회차는 닫을 수 없다 (409)
    await api('owner').post(`/projects/${p}/unarchive`).expect(200);
    const next = data<Delivery>(
      await api('member').post(`/projects/${p}/deliveries`, { title: '2차' }).expect(201),
    );
    expect(next.round).toBe(2);
    expect(errorCode(await close('owner', next.id).expect(409))).toBe('INVALID_DELIVERY_STATE');
    expect(await deliveryStatus(next.id)).toBe('PREPARING');
    // 준비 중 회차를 정리하면 프로젝트도 종료할 수 있다
    await api('member').del(`/deliveries/${next.id}`).expect(204);
    await api('owner').post(`/projects/${p}/status`, { status: 'CLOSED' }).expect(200);
  });

  it('닫기가 프로젝트 행을 기다리는 사이 광고주 초대 수락이 먼저 끝나면, 잠근 뒤 다시 확인해 409로 거절한다', async () => {
    const { pid: p, row } = await approvedProject('닫기와 수락 겹침', []);
    const d = await sendIn(p, '1차');
    const newcomer = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `dso-newcomer.${run}@example.com`,
        name: 'newcomer',
        emailVerifiedAt: new Date(),
      },
    });

    // 광고주 초대 수락(invitation.service.ts acceptInTx)과 같은 순서로 잠근다:
    //   워크스페이스 행(공유) → 받는 사람의 사용자 행(배타) → project_members INSERT
    // INSERT의 외래 키 확인이 프로젝트 행에 공유 잠금을 걸므로, 닫기의 프로젝트 행 배타 잠금이 여기서 기다린다.
    // 닫기가 잠금을 얻기 전에 광고주 확인을 했다면 이 수락을 보지 못하고 닫았을 것이다.
    const other = new PrismaClient({ adapter: prismaAdapter() });
    let closing: Promise<request.Response> | undefined;
    try {
      await other.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${row.workspaceId} FOR SHARE`;
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${newcomer.id} FOR UPDATE`;
          await tx.projectMember.create({
            data: { projectId: row.id, userId: newcomer.id, role: 'CLIENT' },
          });
          closing = api('owner')
            .post(`/deliveries/${d.id}/close`)
            .then((r) => r);
          // 닫기 요청이 권한 확인을 지나 이 트랜잭션의 잠금에서 기다리는 단계까지 온 것을 확인한다 (test/lock-wait.ts)
          await waitUntilBlocked(tx, closing);
        },
        { timeout: 15_000 },
      );
    } finally {
      await other.$disconnect();
    }
    const res = await closing!;
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('INVALID_DELIVERY_STATE');
    expect(await deliveryStatus(d.id)).toBe('SENT');
    const deliveryRow = await prisma.delivery.findUniqueOrThrow({ where: { publicId: d.id } });
    expect(await actions(deliveryRow.id, 'delivery.closed')).toHaveLength(0);

    // 새 광고주가 직접 결정할 수 있다
    const token = (await app.get(AuthService).startSession(newcomer, {})).accessToken;
    await request(http)
      .post(`/api/v1/deliveries/${d.id}/accept`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(200);
    expect(await deliveryStatus(d.id)).toBe('ACCEPTED');
  });

  // ---------- 제작자에게 가는 알림의 받는 사람 ----------

  it('회차를 만든 사람이 담당자에서 해제됐으면 광고주의 결정·자동 확정 안내 메일을 받지 않는다', async () => {
    const reminders = app.get(DeliveryReminderService);
    const auth = app.get(AuthService);
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { publicId: wid } });
    const project = await prisma.project.findUniqueOrThrow({ where: { publicId: pid } });
    const former = await prisma.user.create({
      data: {
        publicId: publicId(),
        email: `dso-former.${run}@example.com`,
        name: 'former',
        emailVerifiedAt: new Date(),
      },
    });
    await prisma.workspaceMember.create({
      data: { workspaceId: ws.id, userId: former.id, role: 'MEMBER' },
    });
    await api('owner').post(`/projects/${pid}/assignees`, { userId: former.publicId }).expect(201);
    const token = (await auth.startSession(former, {})).accessToken;
    const as = (path: string) =>
      request(http).post(`/api/v1${path}`).set('Authorization', `Bearer ${token}`);
    const formerMails = () => mails.filter((m) => m.to === former.email);

    /** 이 사람이 회차를 만들어 납품한다 */
    const sendAsFormer = async (title: string) => {
      const d = data<Delivery>(await as(`/projects/${pid}/deliveries`).send({ title }).expect(201));
      await as(`/deliveries/${d.id}/files`)
        .attach('file', await png('#5a5'), 'f.png')
        .expect(201);
      await as(`/deliveries/${d.id}/send`).send({}).expect(200);
      return d;
    };

    // 자동 확정된 회차 (점검이 확정한 것처럼 둔다)
    const auto = await sendAsFormer('자동 확정분');
    await prisma.delivery.update({
      where: { publicId: auto.id },
      data: { status: 'ACCEPTED', autoAccepted: true, decidedAt: new Date() },
    });
    const teamNotice = {
      kind: 'AUTO_ACCEPTED' as const,
      deliveryId: auto.id,
      userId: former.publicId,
      audience: 'TEAM' as const,
    };
    // 담당자인 동안에는 안내를 받는다
    await reminders.deliver(teamNotice);
    expect(formerMails()).toHaveLength(1);

    const pending = await sendAsFormer('수정 요청 받을 회차');

    // 담당자에서 해제된다 (워크스페이스 멤버로는 남는다)
    await api('owner').del(`/projects/${pid}/assignees/${former.publicId}`).expect(204);
    expect(
      await prisma.workspaceMember.count({ where: { workspaceId: ws.id, userId: former.id } }),
    ).toBe(1);

    await reminders.deliver(teamNotice);
    await api('client')
      .post(`/deliveries/${pending.id}/request-revision`, { note: '내부 검토 의견 전문' })
      .expect(200);
    // 결정 알림 작업은 워커가 보내기 직전에 받는 사람을 다시 확인한다. 그 확인을 바로 실행해 본다
    await reminders.deliver({ kind: 'DECIDED', deliveryId: pending.id, userId: former.publicId });
    expect(formerMails()).toHaveLength(1);
    // 결정 알림은 지금 담당자(member)에게는 가지만(teamRecipientIds), 해제된 사람에게는 가지 않는다
    expect(mails.some((m) => m.to === former.email && m.text.includes('내부 검토 의견 전문'))).toBe(
      false,
    );

    // 워크스페이스에서 나간 경우도 같다 (담당자 배정만 남아 있어도 보내지 않는다)
    await prisma.workspaceMember.deleteMany({ where: { workspaceId: ws.id, userId: former.id } });
    await prisma.projectMember.create({
      data: { projectId: project.id, userId: former.id, role: 'ASSIGNEE' },
    });
    await reminders.deliver(teamNotice);
    expect(formerMails()).toHaveLength(1);
    await prisma.projectMember.deleteMany({ where: { projectId: project.id, userId: former.id } });
  });

  // ---------- 주문: 운영자 취소·환불, 워크스페이스 삭제 ----------
});
