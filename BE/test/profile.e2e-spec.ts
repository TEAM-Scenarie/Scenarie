// 프로필(별명·직함·소개·연락처)과 작업실 별명 e2e 테스트. 실제 앱·DB로 실행한다.
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { hashPassword } from '../src/core/common/utils/password';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';

const run = Date.now();
const PASSWORD = 'candle-sunset-42';
// 응답 본문 모양 (ResponseInterceptor·AllExceptionsFilter)
type Body<T> = { data: T; error: { code: string; message: string } };
type Profile = {
  name: string;
  nickname: string | null;
  title: string | null;
  bio: string | null;
  contacts: unknown[];
  workspaces: { id: string; nickname: string | null }[];
};
type Member = {
  userId: string;
  name: string;
  displayName: string;
  nickname: string | null;
  title: string | null;
  contacts: unknown[];
};

describe('프로필·작업실 별명 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let token: string;
  let wid: string;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    const prisma = app.get(PrismaService);
    const email = `profile.${run}@example.com`;
    await prisma.user.create({
      data: {
        publicId: `01PRO${String(run).slice(-12)}000000001`,
        email,
        name: '남지호',
        passwordHash: await hashPassword(PASSWORD),
        emailVerifiedAt: new Date(),
      },
    });
    const login = await request(http)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    token = (login.body as Body<{ accessToken: string }>).data.accessToken;
    const ws = await request(http)
      .post('/api/v1/workspaces')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '별명 스튜디오', businessType: 'STUDIO' })
      .expect(201);
    wid = (ws.body as Body<{ id: string }>).data.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
  /** 200을 기대하는 GET */
  const get = (path: string) => auth(request(http).get(path)).expect(200);
  const patch = (path: string, body: object) => auth(request(http).patch(path)).send(body);

  it('별명·직함·소개·연락처를 저장하고, 연락처는 저장할 모양으로 맞춘다', async () => {
    const res = await patch('/api/v1/me', {
      nickname: ' 지호 ',
      title: '촬영 감독',
      bio: '제품 촬영을 합니다.\n문의는 업무용 메일로.',
      contacts: [
        { kind: 'email', label: '업무용', value: 'Work@Studio.KR' },
        { kind: 'phone', label: '사무실', value: '(02) 123-4567' },
      ],
    }).expect(200);
    const me = (res.body as Body<Profile>).data;
    expect(me).toMatchObject({
      name: '남지호',
      nickname: '지호',
      title: '촬영 감독',
      bio: '제품 촬영을 합니다.\n문의는 업무용 메일로.',
    });
    expect(me.contacts).toEqual([
      { kind: 'email', label: '업무용', value: 'work@studio.kr' },
      { kind: 'phone', label: '사무실', value: '02-123-4567' },
    ]);
  });

  it('잘못된 연락처·너무 긴 별명은 400이고 아무것도 바뀌지 않는다', async () => {
    for (const body of [
      { contacts: [{ kind: 'email', value: 'nope' }] },
      { contacts: 'x' },
      { nickname: '가'.repeat(31) },
      { title: 'a\nb' },
    ]) {
      const res = await patch('/api/v1/me', body).expect(400);
      expect((res.body as Body<unknown>).error.code).toBe('VALIDATION_FAILED');
    }
    const me = (await get('/api/v1/me').then((r) => r.body as Body<Profile>)).data;
    expect(me.nickname).toBe('지호');
    expect(me.contacts).toHaveLength(2);
  });

  it('작업실 별명이 팀원 목록·기록·내 정보에 보이고, 지우면 계정 별명으로 돌아간다', async () => {
    const set = await patch(`/api/v1/workspaces/${wid}/me`, { nickname: '촬영팀 지호' }).expect(
      200,
    );
    expect((set.body as Body<Member>).data).toMatchObject({
      displayName: '촬영팀 지호',
      nickname: '촬영팀 지호',
      name: '남지호',
    });

    const members = (await get(`/api/v1/workspaces/${wid}/members`)).body as Body<Member[]>;
    expect(members.data[0]).toMatchObject({
      displayName: '촬영팀 지호',
      name: '남지호',
      title: '촬영 감독',
    });
    expect(members.data[0].contacts).toHaveLength(2);

    const feed = (await get(`/api/v1/workspaces/${wid}/activities`)).body as Body<
      { actor: { name: string } }[]
    >;
    expect(feed.data[0].actor.name).toBe('촬영팀 지호');

    const me = (await get('/api/v1/me')).body as Body<Profile>;
    expect(me.data.workspaces.find((w) => w.id === wid)?.nickname).toBe('촬영팀 지호');

    await patch(`/api/v1/workspaces/${wid}/me`, { nickname: '' }).expect(200);
    const after = (await get(`/api/v1/workspaces/${wid}/members`)).body as Body<Member[]>;
    expect(after.data[0]).toMatchObject({ displayName: '지호', nickname: null });
  });

  it('별명·직함·소개·연락처를 지울 수 있다', async () => {
    const res = await patch('/api/v1/me', {
      nickname: null,
      title: '',
      bio: null,
      contacts: [],
    }).expect(200);
    expect((res.body as Body<Profile>).data).toMatchObject({
      nickname: null,
      title: null,
      bio: null,
      contacts: [],
    });
  });

  it('멤버가 아닌 작업실의 별명은 바꿀 수 없다', async () => {
    await patch('/api/v1/workspaces/01NOTAWORKSPACE000000000000/me', { nickname: 'x' }).expect(404);
  });
});
