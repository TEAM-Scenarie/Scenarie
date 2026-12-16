// DB가 교착(deadlock)·쓰기 충돌로 트랜잭션을 취소해 "처음부터 다시 하면 되는" 오류인지 판단한다.
//
// [어디서 쓰나]
//   회원 탈퇴(users/user.service.ts withdraw)와 초대 수락·거절·취소(invitations/invitation.service.ts runInvitationTx)가
//   교착으로 취소된 트랜잭션을 몇 번까지 다시 실행할 때 쓴다. 두 곳이 같은 기준을 써야 하므로 한 곳에 둔다.
// [판단 기준]
//   P2034        : Prisma가 트랜잭션 충돌·교착에 붙이는 코드 (Prisma 쿼리가 교착으로 실패한 경우)
//   P2010 + 1213 : 직접 쓴 SQL($queryRaw — 워크스페이스·사용자 행 잠금 등)이 교착으로 실패한 경우 (어댑터는 meta.driverAdapterError.cause에)
//                  (1213 = MySQL ER_LOCK_DEADLOCK)
//   취소된 트랜잭션의 변경은 모두 롤백되므로 처음부터 다시 실행해도 안전하다.
import { Prisma } from '../../../generated/prisma/client';

export function isRetryableTxError(e: unknown): boolean {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (e.code === 'P2034') return true;
  if (e.code !== 'P2010') return false;
  // Prisma 7 드라이버 어댑터(mariadb)는 직접 쓴 SQL의 오류를 meta.driverAdapterError.cause에 담는다
  // ({ originalCode: '1213', kind: 'TransactionWriteConflict' }). 예전 엔진은 meta.code였다.
  // test/prisma-errors.e2e-spec.ts가 테스트 DB에서 실제 교착을 일으켜 이 모양을 확인한다
  const meta = e.meta as
    | {
        code?: unknown;
        driverAdapterError?: { cause?: { originalCode?: unknown; kind?: unknown } };
      }
    | undefined;
  const cause = meta?.driverAdapterError?.cause;
  return (
    String(meta?.code) === '1213' ||
    String(cause?.originalCode) === '1213' ||
    cause?.kind === 'TransactionWriteConflict'
  );
}

/**
 * UNIQUE 위반(P2002)이 걸린 인덱스 이름 (모르면 빈 문자열). 어느 UNIQUE인지 가려 다르게 답하는 곳이 쓴다 (users/uid.ts, oauth.service.ts).
 * Prisma 7 드라이버 어댑터는 meta.target 대신 meta.driverAdapterError.cause.constraint.index에 넣는다 (예전 엔진은 meta.target).
 * test/prisma-errors.e2e-spec.ts가 실제 DB로 이 모양을 확인한다
 */
export function uniqueIndexOf(e: Prisma.PrismaClientKnownRequestError): string {
  const meta = e.meta as
    | { target?: unknown; driverAdapterError?: { cause?: { constraint?: { index?: unknown } } } }
    | undefined;
  const index = meta?.driverAdapterError?.cause?.constraint?.index ?? meta?.target;
  if (typeof index === 'string') return index;
  return Array.isArray(index) ? index.join(',') : ''; // 예전 엔진은 칸 이름 배열일 때도 있었다
}
