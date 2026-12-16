// DB 접근 객체. (Flask-SQLAlchemy의 db 역할)
//
// PrismaClient를 상속했기 때문에 서비스에서
//     this.prisma.user.findUnique({ where: { email } })
// 처럼 바로 쓸 수 있다. 테이블 정의는 prisma/schema.prisma에 있고,
// 스키마를 바꾸면 `npm run prisma:migrate`로 마이그레이션 + 타입 재생성을 한다.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { Prisma, PrismaClient } from '../../../generated/prisma/client';

/**
 * DB 연결(드라이버 어댑터). Prisma 7은 자체 엔진 대신 Node 드라이버(mariadb, MySQL 8과도 통한다)로 접속한다.
 * 주소는 지금과 같은 DATABASE_URL(mysql://사용자:비밀번호@호스트:포트/DB)을 풀어 넘긴다.
 *   allowPublicKeyRetrieval: MySQL 8 기본 인증(caching_sha2_password)을 TLS 없이 쓰려면 필요하다.
 *     DB는 같은 컴퓨터·도커 내부망에서만 닿으므로(compose.yml) 공개키를 받아 오는 길이 밖으로 드러나지 않는다.
 *   connectionLimit: 20. API 요청·큐 워커(동시 처리 합 약 20)·정리 작업·실시간 확인이 한 프로세스의 풀을 나눠 쓴다 (#17).
 *     10이면 몰릴 때 연결을 기다리느라 오류 없이 느려졌다. MySQL max_connections 기본값 151 안에서 넉넉하다.
 *     주소에 connection_limit가 있으면 그 값 (관리자 서버처럼 작게 쓰는 곳)
 *   [어댑터 기본값을 직접 정하는 이유] (#26) Prisma 7 mariadb 어댑터는 Prisma 6과 다른 기본값을 쓴다.
 *     prepareCacheLength: 어댑터가 주지 않으면 0(prepare 캐시 꺼짐) → binary protocol 쿼리마다 PREPARE·EXECUTE·CLOSE
 *       왕복이 더 생긴다. 자주 쓰는 쿼리 모양을 연결마다 256개까지 기억해 두 번째부터는 EXECUTE만 보낸다.
 *       (MySQL max_prepared_stmt_count 기본 16382 ≥ 연결 20 × 256)
 *     connectTimeout 5초·idleTimeout 300초: Prisma 6과 같은 값 (어댑터 기본 1초는 DB가 잠깐 바쁠 때 연결 실패가 잦다)
 *     acquireTimeout 9초: 트랜잭션 maxWait(10초)보다 짧게 해, 풀이 모자랄 때 어느 오류가 먼저 날지 정해 둔다
 * 테스트·스크립트도 같은 함수로 접속한다 (new PrismaClient({ adapter: prismaAdapter(url) }))
 */
export function prismaAdapter(url = process.env.DATABASE_URL ?? '') {
  const u = new URL(url);
  return new PrismaMariaDb({
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.slice(1),
    connectionLimit: Number(u.searchParams.get('connection_limit') ?? 20),
    allowPublicKeyRetrieval: true,
    prepareCacheLength: 256,
    connectTimeout: 5_000,
    idleTimeout: 300,
    acquireTimeout: 9_000,
  });
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  constructor() {
    super({
      adapter: prismaAdapter(),
      // [대화형 트랜잭션($transaction(async (tx) => ...))의 기본 대기 시간]
      //   maxWait: 연결 풀에서 연결을 얻어 트랜잭션을 시작할 때까지 기다리는 최대 시간. Prisma 기본값은 2초다.
      //   요청이 몰려 풀의 연결이 모두 쓰이는 동안에는 2초 안에 연결을 얻지 못할 수 있고, 그러면
      //   "Unable to start a transaction in the given time" 오류로 요청이 500이 되거나 큐 작업이 재시도(30초 뒤~)로 밀린다.
      //   연결을 기다리는 동안에는 DB 잠금을 잡고 있지 않아 다른 요청을 막지 않으므로, 조금 길게(10초) 기다리는 편이 낫다.
      //   (세션 트랜잭션 SESSION_TX_OPTIONS와 같은 값. 호출할 때 maxWait를 따로 넘기면 그 값이 우선한다)
      //   timeout(트랜잭션이 시작된 뒤 끝날 때까지의 상한, 기본 5초)은 그대로 둔다. 잠금을 쥔 채 오래 걸리는 트랜잭션은
      //   길게 기다려 주기보다 실패시키는 편이 다른 요청에 덜 해롭다.
      transactionOptions: { maxWait: 10_000 },
      // [사진 칸은 기본으로 읽지 않는다] (#15)
      //   users.avatar(BLOB)·banner(MEDIUMBLOB, 최대 16MB), workspaces.icon(BLOB)은 사진 바이트 그대로다.
      //   include: { user: true }나 select 없는 findUnique로 행을 통째로 읽는 곳이 수십 곳이라, 쓰지도 않는 사진을
      //   로그인·토큰 갱신(잠금을 쥔 채)·목록마다 DB에서 복사해 왔다. 여기서 기본으로 빼 두고, 사진을 실제로 내보내는 곳만
      //   select: { avatar: true } 또는 omit: { avatar: false }로 다시 읽는다. 새로 짜는 코드도 실수로 사진을 읽지 않는다.
      //   ⚠ 사진을 응답에 담는 새 쿼리는 꼭 다시 읽을 것. 빠뜨리면 iconDataUrl(workspace-icon.ts)이 개발·테스트에서 바로 던진다
      //     (운영은 경고 로그 한 번). 사진을 보여 주는 주요 API는 test/photo-omit.e2e-spec.ts가 사진 있는 계정으로 확인한다
      omit: {
        user: { avatar: true, banner: true },
        workspace: { icon: true },
      },
    });

    // [대화형 트랜잭션을 감싸 커밋 뒤 할 일을 받는다]  afterCommit 참고.
    //   PrismaClient의 $transaction을 이 인스턴스에서만 바꿔 끼운다. 콜백 형태($transaction(async (tx) => ...))만 감싸고,
    //   배열 형태($transaction([q1, q2]))는 그대로 넘긴다 (그 안에서는 afterCommit을 부를 곳이 없다).
    //   AsyncLocalStorage(Node 내장)는 콜백 안에서 이어지는 모든 await에 같은 저장소를 넘겨 준다. 그래서 tx를 받은 함수가
    //   몇 단계 아래에서 afterCommit을 불러도 그 트랜잭션의 목록에 쌓이고, 롤백(예외)되면 목록은 버려진다.
    //   isRetryableTxError로 다시 시도하는 곳은 시도마다 $transaction을 새로 부르므로, 실패한 시도의 할 일은 남지 않는다.
    const original = this.$transaction.bind(this) as (...args: unknown[]) => Promise<unknown>;
    const wrapped = async (...args: unknown[]): Promise<unknown> => {
      if (typeof args[0] !== 'function') return original(...args);
      const hooks: (() => void | Promise<void>)[] = [];
      const result = await this.commitHooks.run(hooks, () => original(...args));
      // afterCommit 할 일은 기다리지 않고(void), afterCommitAwait 할 일은 응답 전에 끝날 때까지 기다린다 (이때는 이미 커밋돼 잠금이 없다)
      await Promise.all(hooks.map(async (hook) => hook()));
      return result;
    };
    this.$transaction = wrapped as PrismaClient['$transaction'];
  }

  private readonly logger = new Logger(PrismaService.name);
  private readonly commitHooks = new AsyncLocalStorage<(() => void | Promise<void>)[]>();

  /**
   * 지금 트랜잭션이 커밋된 뒤에 fn을 부른다. 트랜잭션 밖에서 부르면 바로 부른다.
   *
   * [왜 필요한가]  실시간 신호(SSE)처럼 DB 밖으로 나가는 일은 트랜잭션 안에서 바로 하면 안 된다.
   *   롤백된 변경을 다른 사람 화면에 알리게 되고, 커밋 전에 신호를 받은 화면이 다시 읽으면 아직 바뀌지 않은 값을 본다.
   *   메일은 알림 대기열(queue/notice-outbox.service.ts)로 같은 문제를 푼다. 실시간 신호는 놓쳐도 화면이 다음에 다시 읽으면
   *   되는 "빠른 길"이라 대기열까지 두지 않고, 커밋된 뒤 한 번만 보낸다 (서버가 그 사이 죽으면 그 신호는 빠진다).
   * fn은 기다리지 않는다 (요청 응답을 늦추지 않게). 오류는 로그만 남긴다.
   * [Promise.resolve().then(fn)으로 부르는 이유]  fn이 await 전에 동기로 throw하면 fn().catch까지 가지 못하고
   *   예외가 그대로 튀어 나온다. 그러면 이미 커밋된 요청이 500으로 끝나고, 같은 트랜잭션에 쌓인 뒤쪽 할 일도 건너뛴다.
   *   then 안에서 부르면 동기 예외도 거부된 Promise가 되어 로그만 남고, 할 일은 넣은 순서대로 하나씩 시작된다.
   */
  afterCommit(fn: () => Promise<void>): void {
    const run = () =>
      void Promise.resolve()
        .then(fn)
        .catch((e: unknown) => this.logger.error(`커밋 뒤 작업 실패: ${String(e)}`));
    const hooks = this.commitHooks.getStore();
    if (hooks) hooks.push(run);
    else run();
  }

  /** 지금 이 인스턴스의 대화형 트랜잭션($transaction(async (tx) => ...)) 안에서 도는 중인지 */
  inTransaction(): boolean {
    return this.commitHooks.getStore() !== undefined;
  }

  /**
   * 지금 트랜잭션이 커밋된 뒤에 fn을 부르고, $transaction이 끝나기 전에 그 결과를 기다린다. 트랜잭션 밖이면 바로 부르고 기다린다.
   * [afterCommit과 다른 점]  afterCommit은 응답을 늦추지 않으려 기다리지 않는다. 이쪽은 "커밋 뒤에 하되 응답 전에는 끝나 있어야"
   *   하는 일에 쓴다 (예: 활동 기록의 알림 나누기, #16 — 잠금을 쥔 트랜잭션 밖으로 빼되, 요청이 끝났을 때 알림이 이미 보여야 한다).
   *   fn의 오류는 로그만 남긴다 (이미 커밋된 요청을 실패로 돌리지 않는다). 놓친 일은 부르는 쪽의 주기 점검이 다시 한다.
   */
  async afterCommitAwait(fn: () => Promise<void>): Promise<void> {
    const run = () =>
      Promise.resolve()
        .then(fn)
        .catch((e: unknown) => this.logger.error(`커밋 뒤 작업 실패: ${String(e)}`));
    const hooks = this.commitHooks.getStore();
    if (hooks) hooks.push(run);
    else await run();
  }

  // 앱이 뜰 때 DB에 미리 연결한다. (첫 요청이 느려지는 것 방지, DB가 꺼져 있으면 기동 시점에 바로 실패)
  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  /**
   * 앱 종료(SIGTERM 등) 시 커넥션을 정리한다. main.ts의 enableShutdownHooks()가 이걸 호출해 준다.
   * [onModuleDestroy가 아니라 onApplicationShutdown인 이유]  Nest는 onModuleDestroy → (HTTP 연결 정리) → onApplicationShutdown 순서로 부른다.
   *   onModuleDestroy에서 닫으면 아직 진행 중인 요청과, onApplicationShutdown에서 끝나길 기다리는 BullMQ 워커 작업(AI 생성은 2분 넘게도 걸린다)이
   *   닫힌 풀을 만나 실패했다. onApplicationShutdown은 모듈 역순이라 워커(BullModule)가 먼저 닫힌 뒤 이 풀이 닫힌다 (mail.service.ts와 같은 이유)
   */
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}

/**
 * PrismaService 또는 $transaction 콜백이 넘겨주는 tx. 둘 다 같은 방식으로 쿼리할 수 있다.
 * 트랜잭션 안에서도 밖에서도 쓰는 함수는 이 타입을 인자로 받는다. 예) record(db, ...)
 */
export type Db = PrismaService | Prisma.TransactionClient;
