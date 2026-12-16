// 사진 칸 빠짐 검사 e2e. 사진(avatar·banner·icon)은 PrismaService에서 기본으로 읽지 않는다(omit, #15).
// 사진을 내보내는 API가 쿼리에서 다시 읽기를 빠뜨리면 오류 없이 사진만 사라진다(첫 글자 동그라미) →
// 사진이 있는 계정·작업실로 주요 화면 API를 불러, 사진 URL이 실제로 나오는지 확인한다.
// (빠뜨린 쿼리는 iconDataUrl이 테스트에서 던져 500이 되므로 여기서 바로 드러난다. workspace-icon.ts 참고)
// 새로 사진을 보여 주는 API를 만들면 여기에 한 줄 더한다.
// 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { hashPassword } from '../src/core/common/utils/password';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';

const run = Date.now();
const PASSWORD = 'candle-sunset-42';
type Body<T> = { data: T };
// 사진 내용은 무엇이든 된다 (data URL로 바꾸기만 확인). 1바이트 이상이면 iconDataUrl이 URL을 만든다
const PHOTO = new Uint8Array([1, 2, 3, 4]);

describe('사진 칸 빠짐 검사 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let token: string;
  let wid: string;
  let pid: string;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    const prisma = app.get(PrismaService);
    const email = `photo.${run}@example.com`;
    await prisma.user.create({
      data: {
        publicId: `01PHO${String(run).slice(-12)}000000001`,
        email,
        name: '사진',
        passwordHash: await hashPassword(PASSWORD),
        emailVerifiedAt: new Date(),
        avatar: PHOTO,
        banner: PHOTO,
      },
    });
    const login = await request(http)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    token = (login.body as Body<{ accessToken: string }>).data.accessToken;
    const ws = await auth(request(http).post('/api/v1/workspaces'))
      .send({ name: '사진 스튜디오', businessType: 'STUDIO' })
      .expect(201);
    wid = (ws.body as Body<{ id: string }>).data.id;
    await prisma.workspace.update({ where: { publicId: wid }, data: { icon: PHOTO } });
    const p = await auth(request(http).post(`/api/v1/workspaces/${wid}/projects`))
      .send({ title: '사진 확인', clientName: '광고주' })
      .expect(201);
    pid = (p.body as Body<{ id: string }>).data.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${token}`);
  const isPhoto = (v: unknown) => typeof v === 'string' && v.startsWith('data:image/webp;base64,');

  it('내 정보: 프로필 사진·배경', async () => {
    const res = await auth(request(http).get('/api/v1/me')).expect(200);
    const me = (res.body as Body<{ avatar: unknown; banner: unknown }>).data;
    expect(isPhoto(me.avatar)).toBe(true);
    expect(isPhoto(me.banner)).toBe(true);
  });

  it('작업실 목록·하나: 작업실 아이콘', async () => {
    const list = await auth(request(http).get('/api/v1/workspaces')).expect(200);
    const mine = (list.body as Body<{ id: string; icon: unknown }[]>).data.find(
      (w) => w.id === wid,
    );
    expect(isPhoto(mine?.icon)).toBe(true);
    const one = await auth(request(http).get(`/api/v1/workspaces/${wid}`)).expect(200);
    expect(isPhoto((one.body as Body<{ icon: unknown }>).data.icon)).toBe(true);
  });

  it('작업실 팀원 목록: 사진·배경', async () => {
    const res = await auth(request(http).get(`/api/v1/workspaces/${wid}/members`)).expect(200);
    const m = (res.body as Body<{ avatar: unknown; banner: unknown }[]>).data[0];
    expect(isPhoto(m.avatar)).toBe(true);
    expect(isPhoto(m.banner)).toBe(true);
  });

  it('프로젝트 참여자: 사진', async () => {
    // 나를 담당자로 배정해 참여자 목록에 사진 있는 사람이 나오게 한다
    const me = await auth(request(http).get('/api/v1/me')).expect(200);
    const added = await auth(request(http).post(`/api/v1/projects/${pid}/assignees`))
      .send({ userId: (me.body as Body<{ id: string }>).data.id })
      .expect(201);
    expect(isPhoto((added.body as Body<{ avatar: unknown }>).data.avatar)).toBe(true);
    const res = await auth(request(http).get(`/api/v1/projects/${pid}/members`)).expect(200);
    const body = (res.body as Body<unknown>).data;
    // 응답 모양(배열 또는 묶음)과 관계없이 어딘가에 사진 URL이 있어야 한다
    expect(JSON.stringify(body)).toContain('data:image/webp;base64,');
  });

  it('홈 모아 보기·프로젝트 하나·알림: 사진을 빠뜨려 500이 나지 않는다', async () => {
    await auth(request(http).get('/api/v1/me/home')).expect(200);
    await auth(request(http).get(`/api/v1/projects/${pid}`)).expect(200);
    await auth(request(http).get('/api/v1/me/notifications')).expect(200);
  });
});
