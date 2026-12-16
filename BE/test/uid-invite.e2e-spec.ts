// UID(9자리 숫자)로 찾고 초대하기 e2e 테스트. 실제 앱·DB로 실행하고, 메일 발송만 가짜로 바꾼다.
//   가입하면 /me에 uid, UID 찾기 응답 모양(이메일 없음)·404·400, UID로 팀원·광고주 초대 → /me/invitations에서 수락,
//   초대한 쪽 응답·목록·활동 기록에 받는 사람 이메일이 없음, email+uid 동시 400
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import type { App } from 'supertest/types';
import { hashPassword } from '../src/core/common/utils/password';
import { MailService } from '../src/core/infra/mail/mail.service';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';
import { InvitationService } from '../src/domains/invitations/invitation.service';

const run = Date.now();
const PASSWORD = 'candle-sunset-42';
const UID = /^[1-9][0-9]{8}$/;
type Body<T> = { data: T; error: { code: string } };
type Invitee = { userId: string; uid: string; displayName: string; avatar: string | null };
type InvitationView = { id: string; email: string | null; invitee: Invitee | null };

describe('UID 찾기·초대 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let seq = 0;

  /** 인증된 계정을 DB에 바로 만들고 로그인한다 (uid는 DB 기본값이 채운다) */
  const makeUser = async (name: string, nickname: string | null = null) => {
    const email = `uid-${++seq}.${run}@example.com`; // 이메일 @ 앞은 ASCII만 받는다
    const user = await prisma.user.create({
      data: {
        publicId: `01UID${String(run).slice(-12)}${String(seq).padStart(9, '0')}`,
        email,
        name,
        nickname,
        passwordHash: await hashPassword(PASSWORD),
        emailVerifiedAt: new Date(),
      },
    });
    const res = await request(http)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return { ...user, token: (res.body as Body<{ accessToken: string }>).data.accessToken };
  };
  const as = (token: string) => ({
    get: (path: string) =>
      request(http).get(`/api/v1${path}`).set('Authorization', `Bearer ${token}`),
    post: (path: string, body?: object) =>
      request(http)
        .post(`/api/v1${path}`)
        .set('Authorization', `Bearer ${token}`)
        .send(body ?? {}),
  });

  let owner: Awaited<ReturnType<typeof makeUser>>;
  let wid: string;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    jest.spyOn(MailService.prototype, 'send').mockResolvedValue(undefined);

    owner = await makeUser('주인');
    const ws = await as(owner.token)
      .post('/workspaces', { name: 'UID 스튜디오', businessType: 'STUDIO' })
      .expect(201);
    wid = (ws.body as Body<{ id: string }>).data.id;
  });

  // 로그인은 IP당 분당 5회라(auth.controller.ts STRICT) 테스트마다 요청 횟수 기록을 비운다 (account-withdraw.e2e-spec.ts와 같은 방법)
  beforeEach(() => app.get<ThrottlerStorageService>(ThrottlerStorage).onApplicationShutdown());

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  it('이메일로 가입하면 9자리 UID가 생기고 /me에 보인다', async () => {
    const email = `uid-signup.${run}@example.com`;
    await request(http)
      .post('/api/v1/auth/signup')
      .send({ email, password: PASSWORD, name: '가입자', agreeTerms: true, agreePrivacy: true })
      .expect(201);
    await prisma.user.update({ where: { email }, data: { emailVerifiedAt: new Date() } });
    const login = await request(http)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    const token = (login.body as Body<{ accessToken: string }>).data.accessToken;
    const me = await as(token).get('/me').expect(200);
    expect((me.body as Body<{ uid: string }>).data.uid).toMatch(UID);
  });

  it('UID 찾기: uid·보이는 이름·사진만 (이메일·실명 없음), 없으면 404, 형식이 틀리면 400', async () => {
    const target = await makeUser('김실명', '별명이');
    const found = await as(owner.token).get(`/users/by-uid/${target.uid}`).expect(200);
    expect((found.body as Body<Invitee>).data).toEqual({
      userId: target.publicId,
      uid: target.uid,
      displayName: '별명이',
      avatar: null,
    });
    expect(JSON.stringify(found.body)).not.toContain(target.email);
    expect(JSON.stringify(found.body)).not.toContain('김실명');

    // 아무도 쓰지 않는 UID를 고른다 (DB에 없을 때까지)
    let missing = 100000000;
    while (await prisma.user.findUnique({ where: { uid: String(missing) } })) missing++;
    const notFound = await as(owner.token).get(`/users/by-uid/${missing}`).expect(404);
    expect((notFound.body as Body<never>).error.code).toBe('USER_NOT_FOUND');

    for (const bad of ['012345678', '12345678', 'abcdefghi']) {
      await as(owner.token).get(`/users/by-uid/${bad}`).expect(400);
    }

    // 탈퇴·정지 계정은 찾을 수 없다
    await prisma.user.update({ where: { id: target.id }, data: { status: 'SUSPENDED' } });
    await as(owner.token).get(`/users/by-uid/${target.uid}`).expect(404);
  });

  it('email과 uid를 함께 보내거나 둘 다 없으면 400', async () => {
    const target = await makeUser('둘다');
    const both = await as(owner.token)
      .post(`/workspaces/${wid}/invitations`, {
        email: target.email,
        uid: target.uid,
        role: 'MEMBER',
      })
      .expect(400);
    expect((both.body as Body<never>).error.code).toBe('VALIDATION_FAILED');
    await as(owner.token).post(`/workspaces/${wid}/invitations`, { role: 'MEMBER' }).expect(400);
    await as(owner.token)
      .post(`/workspaces/${wid}/invitations`, { uid: '012345678', role: 'MEMBER' })
      .expect(400);
  });

  it('UID로 팀원 초대 → 초대한 쪽에는 이메일이 없고, 받는 사람은 /me/invitations에서 수락해 멤버가 된다', async () => {
    const target = await makeUser('팀원', '새팀원');
    const created = await as(owner.token)
      .post(`/workspaces/${wid}/invitations`, { uid: target.uid, role: 'MEMBER' })
      .expect(201);
    const inv = (created.body as Body<InvitationView>).data;
    expect(inv.email).toBeNull();
    expect(inv.invitee).toEqual({
      userId: target.publicId,
      uid: target.uid,
      displayName: '새팀원',
      avatar: null,
    });
    expect(JSON.stringify(created.body)).not.toContain(target.email);

    // 초대 목록·활동 기록에도 이메일이 없다
    const list = await as(owner.token).get(`/workspaces/${wid}/invitations`).expect(200);
    const listed = (list.body as Body<InvitationView[]>).data.find((i) => i.id === inv.id)!;
    expect(listed.email).toBeNull();
    expect(listed.invitee?.uid).toBe(target.uid);
    expect(JSON.stringify(list.body)).not.toContain(target.email);
    const acts = await as(owner.token).get(`/workspaces/${wid}/activities`).expect(200);
    expect(JSON.stringify(acts.body)).not.toContain(target.email);

    // 받는 사람 쪽에는 자기 이메일이 보인다
    const mine = await as(target.token).get('/me/invitations').expect(200);
    const received = (mine.body as Body<InvitationView[]>).data.find((i) => i.id === inv.id)!;
    expect(received.email).toBe(target.email);

    await as(target.token).post(`/me/invitations/${inv.id}/accept`).expect(200);
    const members = await as(owner.token).get(`/workspaces/${wid}/members`).expect(200);
    const member = (members.body as Body<{ uid: string; role: string }[]>).data.find(
      (m) => m.uid === target.uid,
    );
    expect(member?.role).toBe('MEMBER');

    // 이미 멤버면 UID 초대도 이메일 초대와 같이 409
    const again = await as(owner.token)
      .post(`/workspaces/${wid}/invitations`, { uid: target.uid, role: 'MEMBER' })
      .expect(409);
    expect((again.body as Body<never>).error.code).toBe('ALREADY_MEMBER');
  });

  it('UID 초대 직후 그 사람의 이메일로 이메일 초대를 보내도 201이고, 메일이 나간 뒤에도 UID 초대는 대기 중이다', async () => {
    // 이메일 초대와 UID 초대는 재발송 간격·교체를 따로 본다. 합쳐 보면 429나 UID 초대 취소로 초대한 쪽이 그 사람의 이메일을 알아낸다
    const target = await makeUser('겹침');
    // replaceOlderAfterSend는 private이라 필요한 모양만 적어 꺼낸다
    const svc = app.get<
      InvitationService,
      {
        replaceOlderAfterSend: (inv: {
          email: string;
          inviteeUserId: bigint | null;
        }) => Promise<void>;
      }
    >(InvitationService);
    const original = svc.replaceOlderAfterSend.bind(svc);
    // 이메일 초대의 메일이 나가고 이전 초대 교체까지 끝나기를 기다린다
    const emailInviteDelivered = new Promise<void>((resolve) => {
      jest.spyOn(svc, 'replaceOlderAfterSend').mockImplementation(async (inv) => {
        await original(inv);
        if (inv.email === target.email && inv.inviteeUserId === null) resolve();
      });
    });

    const uidRes = await as(owner.token)
      .post(`/workspaces/${wid}/invitations`, { uid: target.uid, role: 'MEMBER' })
      .expect(201);
    await as(owner.token)
      .post(`/workspaces/${wid}/invitations`, { email: target.email, role: 'MEMBER' })
      .expect(201);
    await emailInviteDelivered;

    const uidInv = await prisma.invitation.findUnique({
      where: { publicId: (uidRes.body as Body<InvitationView>).data.id },
      select: { status: true },
    });
    expect(uidInv?.status).toBe('PENDING');
  });

  it('없는 UID로 초대하면 404 USER_NOT_FOUND', async () => {
    let missing = 999999999;
    while (await prisma.user.findUnique({ where: { uid: String(missing) } })) missing--;
    const res = await as(owner.token)
      .post(`/workspaces/${wid}/invitations`, { uid: String(missing), role: 'MEMBER' })
      .expect(404);
    expect((res.body as Body<never>).error.code).toBe('USER_NOT_FOUND');
  });

  it('UID로 광고주 초대 → 수락하면 프로젝트 광고주가 되고, 초대 목록에 이메일이 없다', async () => {
    const client = await makeUser('광고주');
    const project = await as(owner.token)
      .post(`/workspaces/${wid}/projects`, { title: 'UID 광고', clientName: '노을향' })
      .expect(201);
    const pid = (project.body as Body<{ id: string }>).data.id;

    const created = await as(owner.token)
      .post(`/projects/${pid}/clients/invitations`, { uid: client.uid })
      .expect(201);
    const inv = (created.body as Body<InvitationView>).data;
    expect(inv.email).toBeNull();
    expect(inv.invitee?.uid).toBe(client.uid);

    const list = await as(owner.token).get(`/projects/${pid}/clients/invitations`).expect(200);
    expect(JSON.stringify(list.body)).not.toContain(client.email);

    await as(client.token).post(`/me/invitations/${inv.id}/accept`).expect(200);
    const members = await as(owner.token).get(`/projects/${pid}/members`).expect(200);
    const row = (members.body as Body<{ uid: string; role: string }[]>).data.find(
      (m) => m.uid === client.uid,
    );
    expect(row?.role).toBe('CLIENT');
  });
});
