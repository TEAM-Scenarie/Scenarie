// 공유 링크 비밀번호 확인의 실패 횟수 제한 규칙. (share-link.service.ts unlock이 링크 행에 저장하며 쓴다)
//
// [규칙]  링크마다 틀린 횟수를 링크가 살아 있는 동안 누적한다(share_links.unlock_failures).
//   10번 틀릴 때마다 비밀번호 확인을 잠시 막는다(share_links.unlock_blocked_until). 막는 시간은 15분에서 시작해
//   막을 때마다 두 배(15분 → 30분 → 1시간 → …), 최대 24시간. 막힌 동안은 맞는 비밀번호여도 확인하지 않는다(429).
//   맞힌 시도는 횟수에서 뺀다 (확인을 시작할 때 미리 1회로 세기 때문. 아래 [미리 센다]).
//   맞힌 시도가 미리 세어지면서 막힘을 만들었다면 그 막힘도 함께 거둔다 (아래 [맞힌 시도가 만든 막힘]).
//
// [왜 15분마다 처음부터 세지 않나]
//   비밀번호는 숫자 4자리처럼 짧을 수 있다(share-link.schema.ts). "15분에 10번"을 계속 허용하면 하루 960번,
//   기본 유효 기간 30일이면 28,800번을 시도할 수 있어 4자리(1만 가지)를 열흘 안에 모두 시도해 볼 수 있다.
//   누적해서 막는 시간을 늘리면 첫날 이후에는 하루 10번 정도로 줄어, 최대 유효 기간(90일) 동안 시도할 수 있는 수가
//   1천 번 안팎에 머문다 (4자리의 1할 정도). 링크 토큰(256비트)이 있어야 시도할 수 있다는 점과 함께 비밀번호가 제 역할을 한다.
//
// [왜 DB에 두나]  서버 메모리에 두면 재시작할 때마다, 그리고 서버가 여러 대면 대수만큼 횟수가 새로 생긴다.
// [왜 맞혀도 지우지 않나]  횟수는 링크 단위라, 다른 사람이 맞힌다고 지우면 틀리고 있던 쪽의 기록까지 사라진다.
// [영구히 잠그지 않는다]  토큰을 가진 누군가가 일부러 틀려 정당한 열람자를 계속 막지 못하게, 막는 시간에 상한(24시간)을 둔다.
//   더 길게 막혀야 할 상황이면 만든 사람이 링크를 취소하고 새로 만든다 (새 토큰).
// [미리 센다]  argon2 검증은 오래 걸리므로, 확인을 시작할 때 1회로 먼저 센다. 동시에 보낸 요청도 차례로 세어져
//   10번째 시도가 시작되는 순간 막히므로, 동시에 몇 개를 보내도 막기 전까지 검증까지 가는 시도는 10개를 넘지 않는다.
//
// [맞힌 시도가 만든 막힘]  (finishUnlockAttempt)
//   미리 세기 때문에, 9번 틀린 링크에서 10번째로 "맞는" 비밀번호를 보내도 시작하는 순간 10이 되어 막는 시각이 정해진다.
//   맞힌 뒤 횟수만 9로 되돌리고 막는 시각을 남겨 두면, 그 사람은 열람 토큰을 받는데 그 뒤에 오는 사람은 맞는 비밀번호를
//   알아도 15분 동안 막힌다. 풀린 뒤에도 횟수가 9라서 다음에 맞히는 사람이 또 같은 막힘을 만든다.
//   막힘은 "센 횟수가 10의 배수에 닿았다"는 사실 하나로만 생긴다. 그런데 막힌 동안에는 새 시도가 시작되지 않아
//   횟수가 늘지 않으므로, 막혀 있는 동안의 횟수는 막을 때 닿은 그 10의 배수 그대로이거나 되돌려져 그보다 작다.
//   그래서 되돌린 뒤의 횟수가 10의 배수가 아니면 그 막힘을 정한 근거(10번에 닿음)가 사라진 것이므로 막힘을 거둔다.
//     - 맞힌 사람 혼자 10번째였다면: 9로 돌아가며 막힘도 사라진다 (다음 사람이 바로 맞는 비밀번호로 열 수 있다)
//     - 다른 사람들의 틀린 시도가 10번에 닿아 막혔다면: 그 뒤에 들어온 맞는 비밀번호는 시작부터 막혀(429) 횟수에
//       들어가지 않으므로 아무것도 되돌리지 않는다. 막힘은 그대로 남는다.
//       (맞힌 시도가 막히기 전에 함께 세어졌다면, 그 10번 안에 맞힌 시도가 들어 있어 틀린 시도는 9번 이하다 → 규칙상 막지 않는다)
//   막힘을 거둬도 동시에 검증 중인 다른 시도들은 여전히 횟수에 들어 있으므로, 다음에 시작하는 시도가 다시 10에 닿으면
//   곧바로 다시 막힌다. 그래서 "막기 전까지 검증까지 가는 틀린 시도는 10개를 넘지 않는다"는 [미리 센다]의 보장은 그대로다.
//   막는 시간의 단계(15분, 30분, …)도 횟수/10으로 정하므로, 되돌린 시도 때문에 단계가 올라가지 않는다.

/** 이 횟수만큼 틀릴 때마다 막는다 */
export const UNLOCK_FAILURES_PER_BLOCK = 10;
const FIRST_BLOCK_MS = 15 * 60_000;
const MAX_BLOCK_MS = 24 * 60 * 60_000;

/** 링크 행에 저장하는 상태 */
export interface UnlockState {
  failures: number; // 누적 실패 횟수 (확인 중인 시도 포함)
  blockedUntil: Date | null; // 이 시각까지 막힘
}

/** round번째로 막을 때(10번째·20번째 … 실패)의 막는 시간(ms). 15분부터 두 배씩, 최대 24시간 */
export function unlockBlockMs(round: number): number {
  return Math.min(FIRST_BLOCK_MS * 2 ** Math.max(0, round - 1), MAX_BLOCK_MS);
}

/**
 * 센 횟수가 막힘을 정하는 지점(10의 배수)에 있는지. 막힘은 이 지점에서만 생기고(startUnlockAttempt),
 * 되돌린 뒤 이 지점을 벗어나면 거둔다(finishUnlockAttempt). 그래서 막는 시각이 아직 남아 있으면 횟수는 늘 이 지점에 있다.
 */
function atBlockPoint(failures: number): boolean {
  return failures > 0 && failures % UNLOCK_FAILURES_PER_BLOCK === 0;
}

/**
 * 확인 하나를 시작한다.
 *   막혀 있으면 { blockedForMs }: 풀릴 때까지 남은 시간 (상태는 바꾸지 않는다)
 *   아니면 { next }: 이 시도를 실패 1회로 미리 센 새 상태 (10의 배수가 되면 막는 시각도 정한다)
 * 막는 시각이 지났으면(풀림) 그 값은 결과에 영향이 없다. 다음 막힘을 정할 때 새 시각으로 바뀐다.
 */
export function startUnlockAttempt(
  state: UnlockState,
  now: Date,
): { blockedForMs: number } | { next: UnlockState } {
  const left = state.blockedUntil ? state.blockedUntil.getTime() - now.getTime() : 0;
  if (left > 0) return { blockedForMs: left };
  const failures = state.failures + 1;
  const blockedUntil = atBlockPoint(failures)
    ? new Date(now.getTime() + unlockBlockMs(failures / UNLOCK_FAILURES_PER_BLOCK))
    : state.blockedUntil;
  return { next: { failures, blockedUntil } };
}

/**
 * 실패가 아닌 결과로 끝난 확인 하나를 정리한다 (맞힌 시도, 서버 오류로 끝난 시도).
 * startUnlockAttempt가 미리 센 1회를 빼고, 빼고 난 횟수가 10의 배수가 아니면 지금 걸려 있는 막힘을 거둔다
 * (그 막힘은 이 시도가 세어지며 만든 것이다. 이유는 파일 위 [맞힌 시도가 만든 막힘]).
 * 이미 지난 막는 시각은 결과에 영향이 없으므로 그대로 둔다.
 */
export function finishUnlockAttempt(state: UnlockState, now: Date): UnlockState {
  const failures = Math.max(0, state.failures - 1);
  const active = state.blockedUntil !== null && state.blockedUntil.getTime() > now.getTime();
  return { failures, blockedUntil: active && !atBlockPoint(failures) ? null : state.blockedUntil };
}
