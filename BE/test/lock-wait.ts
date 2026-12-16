// 동시 요청 e2e 테스트에서 "앞선 요청"(테스트가 직접 연 트랜잭션)이 잡은 잠금을
// API 요청이 실제로 기다리고 있는지 확인하는 도우미.
//
// [왜 필요한가]
//   동시 요청 테스트는 "앞선 요청"이 행을 잠근 채 API 요청을 보내고, API가 그 잠금에서 기다리는 동안 커밋해
//   "API가 확인한 뒤, 실제로 바꾸기 직전에 다른 요청이 먼저 끝난" 순서를 만든다.
//   예전에는 요청을 보낸 뒤 정해진 시간(1초)만 기다리고 커밋했다. 그러면
//     - 요청이 느려(서버가 바쁜 CI 등) 커밋이 끝난 "뒤에" 도착하면, 겹치지 않은 평범한 순차 실행이 된다.
//       결과가 같으면 겹친 경우를 확인하지 못한 채 통과하고, 결과가 다르면 이유 없이 가끔 실패한다.
//     - 요청 문장을 PROCESSLIST에서 글자로 찾아 세는 방식은, 같은 테스트 DB를 함께 쓰는 다른 테스트 파일의
//       비슷한 문장까지 세어 너무 일찍 커밋할 수 있다.
//   그래서 "이 트랜잭션이 쥔 잠금을 기다리는 다른 트랜잭션"을 DB의 잠금 대기 정보(performance_schema.data_lock_waits)로
//   직접 확인한다. 기다리는 쪽을 "이 트랜잭션이 막고 있는가"로 고르므로 다른 파일의 요청은 섞이지 않는다.
//
// [막고 있는 쪽을 스레드가 아니라 트랜잭션 번호로 고르는 이유]
//   앞선 요청이 새로 넣기만 한 행(커밋 전 INSERT)은 처음에는 따로 잠금 기록 없이 "암묵적으로" 잠겨 있다.
//   API 요청이 같은 키로 넣으려다 그 행에 걸리면, 기다리는 쪽(API 요청)의 스레드가 그 암묵적 잠금을 앞선 요청 몫의
//   잠금 기록으로 바꿔 만든다. 이때 그 잠금 기록의 스레드 번호(BLOCKING_THREAD_ID)는 만든 쪽, 즉 기다리는 요청 자신이 된다.
//   (트랜잭션 번호 BLOCKING_ENGINE_TRANSACTION_ID는 앞선 요청의 것으로 맞게 남는다. MySQL 8.4에서 확인)
//   그래서 스레드 번호로만 고르면 "중복 INSERT가 앞선 INSERT를 기다리는" 경우(예: 같은 사람을 동시에 참여자로 넣기)를
//   0건으로 세어, 실제로 기다리고 있는데도 시간 초과로 실패한다.
//   앞선 요청의 트랜잭션 번호는 그 연결의 스레드가 직접 만든 잠금 기록(행을 바꾸거나 잠그면 반드시 생기는 테이블 잠금 등)에서 읽는다.
//
// [잠금 대기 정보를 읽을 권한이 없을 때]
//   CI(root 계정)는 읽을 수 있다. 로컬 개발 DB 계정은 권한이 없을 수 있다 (docker/mysql-init/01-databases.sql에서 권한을 준다.
//   이미 만든 볼륨이면 MySQL root로 아래 두 줄을 한 번 실행한다).
//     GRANT SELECT ON performance_schema.data_lock_waits TO 'scenarie'@'%';
//     GRANT SELECT ON performance_schema.data_locks TO 'scenarie'@'%';
//   권한이 없으면 확인할 수 없으므로 예전처럼 정해진 시간만 기다리고 넘어간다.
import { Prisma } from '../src/generated/prisma/client';

/** 잠금을 쥐고 있는 트랜잭션 (Prisma 대화형 트랜잭션의 tx) */
type Holder = Pick<Prisma.TransactionClient, '$queryRaw'>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 잠금 대기 정보를 읽을 수 있는지 (한 번 확인하면 이 프로세스에서는 다시 묻지 않는다)
let lockInfo: 'unknown' | 'available' | 'unavailable' = 'unknown';

/** 권한이 없어 읽지 못한 오류인지 (1142: 테이블 권한 없음, 1227: 필요한 권한 없음) */
const isPermissionError = (e: unknown) => /\b(1142|1227)\b|denied/i.test(String(e));

/**
 * holder가 쥔 잠금을 기다리는 다른 트랜잭션 수. 권한이 없어 알 수 없으면 null.
 * 같은 연결(holder)에서 물어야 PS_CURRENT_THREAD_ID()가 holder 자신을 가리킨다.
 * 막고 있는 쪽은 holder의 트랜잭션 번호로 고른다 (스레드 번호로는 암묵적 잠금을 놓친다, 파일 위 설명).
 */
async function waitersOf(holder: Holder): Promise<number | null> {
  if (lockInfo === 'unavailable') return null;
  try {
    const [row] = await holder.$queryRaw<{ n: bigint | number }[]>`
      SELECT COUNT(DISTINCT w.REQUESTING_ENGINE_TRANSACTION_ID) AS n
      FROM performance_schema.data_lock_waits w
      WHERE w.BLOCKING_ENGINE_TRANSACTION_ID IN (
        SELECT l.ENGINE_TRANSACTION_ID
        FROM performance_schema.data_locks l
        WHERE l.THREAD_ID = PS_CURRENT_THREAD_ID()
      )`;
    lockInfo = 'available';
    return Number(row.n);
  } catch (e) {
    if (!isPermissionError(e)) throw e;
    lockInfo = 'unavailable';
    return null;
  }
}

export interface WaitOptions {
  /** 기다리는 요청이 몇 개가 될 때까지 (기본 1) */
  count?: number;
  /** 이 시간 안에 그렇게 되지 않으면 실패 (기본 5초). 호출한 트랜잭션의 timeout보다 짧아야 한다 */
  timeoutMs?: number;
  /** 잠금 대기 정보를 읽을 수 없을 때 대신 기다리는 시간 (기본 1초, 예전 방식) */
  fallbackMs?: number;
}

/**
 * holder 트랜잭션이 쥔 잠금을 다른 트랜잭션(보낸 API 요청)이 count개 이상 기다리게 될 때까지 기다린다.
 * timeoutMs 안에 그렇게 되지 않으면 예외를 던져 테스트를 실패시킨다 ("의도한 겹침이 없었는데 통과"하지 않게).
 *
 * pending(보낸 요청들의 응답)을 주면, 잠금을 기다리기 전에 응답이 먼저 끝난 경우에도 바로 돌아온다.
 * 그 요청은 잠금을 기다리지 않고 끝난 것이므로 테스트가 응답·DB 값으로 판단한다 (기다리느라 시간을 버리지 않게).
 */
export async function waitUntilBlocked(
  holder: Holder,
  pending?: PromiseLike<unknown> | PromiseLike<unknown>[],
  opts: WaitOptions = {},
): Promise<void> {
  const { count = 1, timeoutMs = 5_000, fallbackMs = 1_000 } = opts;
  let settled = false;
  const requests = pending === undefined ? [] : Array.isArray(pending) ? pending : [pending];
  if (requests.length > 0) {
    // 실패한 요청도 "끝남"으로 본다 (결과·오류는 호출한 쪽이 pending으로 직접 받는다)
    void Promise.allSettled(requests).then(() => (settled = true));
  }

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const waiters = await waitersOf(holder);
    if (waiters === null) {
      // 확인할 수 없음 → 예전처럼 정해진 시간만 기다린다 (그 사이 응답이 끝나면 바로)
      const until = Date.now() + fallbackMs;
      while (!settled && Date.now() < until) await sleep(20);
      return;
    }
    if (waiters >= count || settled) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `보낸 요청이 ${timeoutMs}ms 안에 앞선 요청의 잠금을 기다리는 단계까지 오지 않았어요 ` +
          `(기다리는 요청 ${waiters}/${count}개). 겹친 순서를 만들지 못했으므로 결과를 판단하지 않아요.`,
      );
    }
    await sleep(20);
  }
}
