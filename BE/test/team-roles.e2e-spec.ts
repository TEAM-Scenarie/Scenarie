// 팀 역할(GET·POST·PATCH·DELETE /workspaces/:wid/team-roles, PUT /workspaces/:wid/members/:uid/team-roles) e2e 테스트.
// 실제 앱·DB로 실행한다. 실행: npm run test:e2e   (MySQL 필요)
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { hashPassword } from '../src/core/common/utils/password';
import { PrismaService } from '../src/core/infra/prisma/prisma.service';

const run = Date.now();
const PASSWORD = 'candle-sunset-42';
type Body<T> = { data: T; error: { code: string } };
type Role = { id: string; name: string; color: string; position: number; memberCount: number };
type Member = { userId: string; teamRoles: { id: string; name: string; color: string }[] };

describe('팀 역할 (e2e)', () => {
  let app: NestExpressApplication;
  let http: App;
  let prisma: PrismaService;
  let owner: string;
  let member: string;
  let memberUid: string;
  let wid: string;
  let otherWid: string;

  /** 가입·로그인한 사용자 하나 (토큰, 공개 ID, 내부 ID) */
  const signUp = async (n: number) => {
    const email = `trole${n}.${run}@example.com`;
    const user = await prisma.user.create({
      data: {
        publicId: `01TRL${String(run).slice(-12)}00000000${n}`,
        email,
        name: `역할${n}`,
        passwordHash: await hashPassword(PASSWORD),
        emailVerifiedAt: new Date(),
      },
    });
    const res = await request(http)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return { token: (res.body as Body<{ accessToken: string }>).data.accessToken, user };
  };

  /** /api/v1 아래 경로로 이 토큰의 요청을 만든다 (body가 있으면 함께 보낸다) */
  const call = (
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
    token: string,
    path: string,
    body?: object,
  ) => {
    const req = request(http)[method](`/api/v1${path}`).set('Authorization', `Bearer ${token}`);
    return body ? req.send(body) : req;
  };

  const createWorkspace = async (token: string, name: string) => {
    const ws = await call('post', token, '/workspaces', { name, businessType: 'STUDIO' }).expect(
      201,
    );
    return (ws.body as Body<{ id: string }>).data.id;
  };

  /** 팀원(member)의 멤버 목록 행 */
  const memberRow = async () => (await members()).find((x) => x.userId === memberUid)!;

  const members = async () => {
    const res = await call('get', owner, `/workspaces/${wid}/members`).expect(200);
    return (res.body as Body<Member[]>).data;
  };

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module');
    const { setupApp } = await import('../src/app.setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    setupApp(app);
    await app.init();
    http = app.getHttpServer();
    prisma = app.get(PrismaService);
    const o = await signUp(1);
    const m = await signUp(2);
    owner = o.token;
    member = m.token;
    memberUid = m.user.publicId;
    wid = await createWorkspace(owner, '역할 스튜디오');
    otherWid = await createWorkspace(owner, '다른 스튜디오');
    // 초대 흐름은 다른 테스트가 본다: 여기서는 MEMBER 멤버십을 바로 넣는다
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { publicId: wid } });
    await prisma.workspaceMember.create({
      data: { workspaceId: ws.id, userId: m.user.id, role: 'MEMBER' },
    });
  });

  afterAll(async () => {
    await app?.close();
  });

  let shooter: Role;

  it('MANAGER 이상은 만들 수 있고(이름 앞뒤 공백 제거), 같은 이름은 409', async () => {
    const res = await call('post', owner, `/workspaces/${wid}/team-roles`, {
      name: '  촬영 감독 ',
      color: '#0090ff',
    }).expect(201);
    shooter = (res.body as Body<Role>).data;
    expect(shooter).toMatchObject({
      name: '촬영 감독',
      color: '#0090ff',
      position: 0,
      memberCount: 0,
    });

    const dup = await call('post', owner, `/workspaces/${wid}/team-roles`, {
      name: '촬영 감독',
      color: '#e5484d',
    }).expect(409);
    expect((dup.body as Body<unknown>).error.code).toBe('TEAM_ROLE_NAME_TAKEN');
  });

  it('팔레트 밖의 색·21자 이름은 400', async () => {
    await call('post', owner, `/workspaces/${wid}/team-roles`, {
      name: '편집',
      color: '#123456',
    }).expect(400);
    await call('post', owner, `/workspaces/${wid}/team-roles`, {
      name: '가'.repeat(21),
      color: '#0090ff',
    }).expect(400);
  });

  it('MEMBER는 만들 수 없고(403) 목록은 볼 수 있다', async () => {
    await call('post', member, `/workspaces/${wid}/team-roles`, {
      name: '편집',
      color: '#30a46c',
    }).expect(403);
    const list = await call('get', member, `/workspaces/${wid}/team-roles`).expect(200);
    expect((list.body as Body<Role[]>).data.map((r) => r.name)).toEqual(['촬영 감독']);
  });

  it('팀원에게 붙이면 멤버 목록에 순서대로 보이고, 역할 목록의 memberCount가 는다', async () => {
    const edit = await call('post', owner, `/workspaces/${wid}/team-roles`, {
      name: '편집',
      color: '#30a46c',
    }).expect(201);
    const editor = (edit.body as Body<Role>).data;
    // 편집을 맨 앞으로 옮긴다
    await call('patch', owner, `/workspaces/${wid}/team-roles/${editor.id}`, {
      position: 0,
    }).expect(200);

    const res = await call('put', owner, `/workspaces/${wid}/members/${memberUid}/team-roles`, {
      roleIds: [shooter.id, editor.id, shooter.id],
    }).expect(200);
    expect((res.body as Body<Member>).data.teamRoles.map((r) => r.name)).toEqual([
      '편집',
      '촬영 감독',
    ]);
    const m = await memberRow();
    expect(m.teamRoles).toEqual([
      { id: editor.id, name: '편집', color: '#30a46c' },
      { id: shooter.id, name: '촬영 감독', color: '#0090ff' },
    ]);
    const list = await call('get', owner, `/workspaces/${wid}/team-roles`).expect(200);
    expect(
      (list.body as Body<Role[]>).data.map((r) => [r.name, r.position, r.memberCount]),
    ).toEqual([
      ['편집', 0, 1],
      ['촬영 감독', 1, 1],
    ]);
  });

  it('다른 작업실의 역할은 붙일 수 없고(404), 붙은 역할은 그대로', async () => {
    // 다른 작업실이면 같은 이름도 된다
    const other = await call('post', owner, `/workspaces/${otherWid}/team-roles`, {
      name: '촬영 감독',
      color: '#0090ff',
    }).expect(201);
    await call('put', owner, `/workspaces/${wid}/members/${memberUid}/team-roles`, {
      roleIds: [shooter.id, (other.body as Body<Role>).data.id],
    }).expect(404);
    const m = await memberRow();
    expect(m.teamRoles).toHaveLength(2);
  });

  it('MEMBER는 붙일 수 없다(403)', async () => {
    await call('put', member, `/workspaces/${wid}/members/${memberUid}/team-roles`, {
      roleIds: [],
    }).expect(403);
  });

  it('역할을 지우면 팀원에게서도 빠진다', async () => {
    await call('delete', owner, `/workspaces/${wid}/team-roles/${shooter.id}`).expect(204);
    const m = await memberRow();
    expect(m.teamRoles.map((r) => r.name)).toEqual(['편집']);
    await call('delete', owner, `/workspaces/${wid}/team-roles/${shooter.id}`).expect(404);
  });
});
