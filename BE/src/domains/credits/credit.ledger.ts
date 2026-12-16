// 크레딧(원) 잔액을 바꾸는 단 하나의 길. 잔액(users.credit_krw)과 원장(credit_ledger)을 같은 트랜잭션에서 함께 쓴다.
//
// [왜 서비스가 아니라 함수인가?]  잔액은 여러 도메인이 바꾼다: 첫 작업실 생성(가입 크레딧), 코드 등록(CREDIT 혜택),
//   AI 생성 확정(usage.service.ts settle), 운영자(관리자 화면). 서비스로 두면 usage ↔ redeem-codes ↔ workspaces 사이에
//   모듈 순환이 생긴다. 이 함수는 DB 핸들만 받으므로 누구나 자기 트랜잭션 안에서 부른다.
//
// [잔액이 0 아래로 가지 않게]  더하기는 늘 된다. 빼기는 "credit_krw >= 뺄 금액"을 조건으로 한 UPDATE 한 문장으로 한다.
//   UPDATE는 가장 최근에 커밋된 값을 보고 그 행을 잠그므로, 동시에 두 곳이 빼도 함께 0 아래로 내려가지 않는다.
//   조건이 맞지 않으면 아무것도 쓰지 않고 null을 돌려준다 (부르는 쪽이 오류로 바꾸거나 남은 만큼만 다시 뺀다).
import { CreditSource, Prisma } from '../../generated/prisma/client';
import { Db } from '../../core/infra/prisma/prisma.service';

export interface CreditChange {
  source: CreditSource;
  reason?: string | null;
  actor?: string | null; // 운영자 이메일 (ADMIN)
  generationJobId?: bigint | null; // GENERATION: 같은 작업을 두 번 빼지 않게 UNIQUE
}

/**
 * 잔액에 amount(+ 넣기, - 빼기)를 적용하고 원장에 한 줄 쓴다.
 * @returns 적용한 뒤 잔액. 빼기인데 잔액이 모자라면 아무것도 바꾸지 않고 null
 */
export async function applyCredit(
  db: Db,
  userId: bigint,
  amount: Prisma.Decimal | number,
  change: CreditChange,
): Promise<Prisma.Decimal | null> {
  const delta = new Prisma.Decimal(amount);
  if (delta.isZero()) return null;
  const { count } = await db.user.updateMany({
    where: delta.isNegative() ? { id: userId, creditKrw: { gte: delta.neg() } } : { id: userId },
    data: { creditKrw: { increment: delta } },
  });
  if (count === 0) return null;
  // 같은 트랜잭션이 방금 바꾼 행이라(행 잠금을 쥐고 있다) 다시 읽은 값이 이 변경 직후 잔액이다
  const { creditKrw } = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: { creditKrw: true },
  });
  await db.creditEntry.create({
    data: {
      userId,
      source: change.source,
      amountKrw: delta,
      balanceKrw: creditKrw,
      reason: change.reason ?? null,
      actor: change.actor ?? null,
      generationJobId: change.generationJobId ?? null,
    },
  });
  return creditKrw;
}

/** 크레딧 내역 한 줄 (사용자 GET /me/credits, 관리자 사용자 상세) */
export interface CreditEntryView {
  source: CreditSource;
  amountKrw: number;
  balanceKrw: number;
  reason: string | null;
  createdAt: string;
}

/** 잔액 + 최근 내역 (최근 순 limit줄) */
export async function creditSummary(
  db: Db,
  userId: bigint,
  limit = 50,
): Promise<{ balanceKrw: number; entries: CreditEntryView[] }> {
  const [u, rows] = await Promise.all([
    db.user.findUniqueOrThrow({ where: { id: userId }, select: { creditKrw: true } }),
    db.creditEntry.findMany({ where: { userId }, orderBy: { id: 'desc' }, take: limit }),
  ]);
  return {
    balanceKrw: u.creditKrw.toNumber(),
    entries: rows.map((r) => ({
      source: r.source,
      amountKrw: r.amountKrw.toNumber(),
      balanceKrw: r.balanceKrw.toNumber(),
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}
