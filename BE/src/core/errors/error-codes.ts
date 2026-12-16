// 서비스 전체에서 쓰는 오류 코드 목록. (Scenarie_Plan/04_api_spec.md "공통 응답" 표 기준)
//
// [작성 규칙]
//   오류 이름: HTTP 상태코드
//
//   - 키 이름(예: EMAIL_ALREADY_EXISTS)이 그대로 프론트에 내려가는 error.code 문자열이 된다.
//     그래서 AUTH_001 같은 번호식이 아니라, 이름만 봐도 무슨 오류인지 알 수 있게 짓는다.
//   - 상태코드를 여기에 같이 두는 이유: 예외 클래스는 AppException 하나뿐이라서
//     "이 오류가 몇 번 상태코드로 응답돼야 하는지"를 클래스가 아니라 이 표가 들고 있어야 한다.
//     새 도메인이 생겨도 예외 클래스를 새로 만들 필요 없이 여기에 한 줄만 추가하면 된다.
//   - 메시지는 여기 두지 않고 던지는 쪽에서 상황에 맞게 쓴다.
//     (같은 NOT_FOUND라도 "프로젝트를…", "파일을…"처럼 문장이 달라야 하기 때문)
//
// [사용 예]
//   throw new AppException('EMAIL_ALREADY_EXISTS', '이미 가입한 이메일이에요.');
//   → 409 { "error": { "code": "EMAIL_ALREADY_EXISTS", "message": "이미 가입한 이메일이에요.", "details": [] } }
import { HttpStatus } from '@nestjs/common';

export const ErrorCode = {
  // --- 400 요청 값 오류 ---
  // DTO(domains/*/*.schema.ts) 검증 실패. 어떤 필드가 틀렸는지는 details 배열에 담긴다.
  VALIDATION_FAILED: HttpStatus.BAD_REQUEST,
  // 메일로 보낸 토큰(이메일 인증·비밀번호 재설정)이 없거나, 만료됐거나, 이미 사용됨
  INVALID_TOKEN: HttpStatus.BAD_REQUEST,
  // 작업실 초대 링크가 없거나·취소됐거나·기한이 지났거나·횟수를 다 씀 (details[0].reason: not_found | revoked | expired | used_up)
  INVALID_INVITE_LINK: HttpStatus.BAD_REQUEST,
  // 비밀번호 변경 시 현재 비밀번호가 틀림. 공유 링크 열람 비밀번호가 틀림 (POST /shared/:token/unlock)
  // 401이 아닌 400인 이유: 401을 받은 프론트가 "세션 만료"로 착각해 로그아웃시키지 않도록
  INVALID_PASSWORD: HttpStatus.BAD_REQUEST,
  // 코드 등록(POST /me/codes)의 코드가 없거나, 사용 중지됐거나, 기한이 지났거나, 종류(프로모션·제품 키)가 다름.
  // 어느 쪽인지는 일부러 나누지 않는다: 나누면 "있긴 한데 막힌 코드"가 드러나 제품 키를 맞혀 보는 데 단서가 된다 (domains/redeem-codes)
  INVALID_CODE: HttpStatus.BAD_REQUEST,

  // --- 401 인증 실패 → 프론트는 로그인 화면으로 ---
  // Authorization 헤더가 없거나, 위조된 토큰이거나, 세션(refresh)이 끝남
  UNAUTHORIZED: HttpStatus.UNAUTHORIZED,
  // Access Token 만료 → 프론트는 POST /auth/refresh 로 재발급 후 원래 요청을 다시 보낸다
  TOKEN_EXPIRED: HttpStatus.UNAUTHORIZED,
  // 이메일 또는 비밀번호 불일치. 어느 쪽이 틀렸는지는 일부러 알려주지 않는다 (계정 존재 여부 노출 방지)
  INVALID_CREDENTIALS: HttpStatus.UNAUTHORIZED,

  // --- 403 권한 부족 ---
  // 비밀번호는 맞았지만 이메일 인증을 아직 안 함 → 프론트는 "인증 메일 재발송" 안내
  EMAIL_NOT_VERIFIED: HttpStatus.FORBIDDEN,
  FORBIDDEN: HttpStatus.FORBIDDEN,
  // 이 작업실에서 차단된 사람이 초대·초대 링크로 들어오려 함 (workspace_bans)
  BANNED_FROM_WORKSPACE: HttpStatus.FORBIDDEN,
  // 계정 소유를 다시 확인해야 하는 작업인데, 지금 세션이 로그인한 지 오래됨 (비밀번호 없는 계정의 비밀번호 설정·이메일 변경)
  // → 프론트는 다시 로그인(구글 로그인)시킨 뒤 같은 요청을 보낸다. 401이 아닌 이유: 세션 자체는 유효하므로 로그아웃시키지 않게
  RECENT_LOGIN_REQUIRED: HttpStatus.FORBIDDEN,
  // 비밀번호가 걸린 공유 링크를 열람 토큰 없이(또는 만료된 토큰으로) 열려고 함
  // → 프론트는 비밀번호 입력 창을 띄우고 POST /shared/:token/unlock 으로 받은 토큰을 X-Share-Access 헤더에 넣어 다시 연다.
  //   401이 아닌 이유: 로그인과 관계없는 공개 페이지라, 로그인 만료 처리(재발급·로그아웃)가 끼어들지 않게
  SHARE_PASSWORD_REQUIRED: HttpStatus.FORBIDDEN,
  // 로컬 관리자 서버: 임시 비밀번호로 만든 관리자 계정이 아직 비밀번호를 바꾸지 않았다 → 화면은 비밀번호 바꾸기만 보인다 (src/admin)
  PASSWORD_CHANGE_REQUIRED: HttpStatus.FORBIDDEN,
  // 로컬 관리자 서버: 2단계 인증(TOTP)을 아직 등록하지 않았다 → 화면은 2단계 인증 등록만 보인다 (2단계 인증은 필수)
  TOTP_SETUP_REQUIRED: HttpStatus.FORBIDDEN,

  // --- 404 없음 ---
  // 권한이 없는 리소스도 404로 응답한다. (403을 주면 "있긴 있다"는 사실이 새어 나감)
  NOT_FOUND: HttpStatus.NOT_FOUND,
  // UID로 찾거나 초대한 사람이 없음 (없는 UID, 탈퇴·정지, 이메일 미인증 계정 — 이유는 일부러 나누지 않는다, users/uid.ts).
  // NOT_FOUND와 나눈 이유: UID 초대에서 404가 "작업실·프로젝트가 없음"인지 "UID가 틀림"인지 프론트가 구분해 입력 칸에 표시하게
  USER_NOT_FOUND: HttpStatus.NOT_FOUND,

  // --- 409 현재 상태와 충돌 ---
  EMAIL_ALREADY_EXISTS: HttpStatus.CONFLICT,
  // 관리자 아이디(또는 연락용 이메일)가 이미 다른 관리자 것 (관리자 만들기·내 정보 바꾸기)
  USERNAME_TAKEN: HttpStatus.CONFLICT,
  // 프로젝트 상태 흐름(DRAFT → BRIEFING → …)에 맞지 않는 전이 요청
  INVALID_STATUS_TRANSITION: HttpStatus.CONFLICT,
  ALREADY_MEMBER: HttpStatus.CONFLICT,
  // 관리자: 이미 누군가 등록한 코드는 지울 수 없다 (등록 기록·받은 혜택·라이선스의 근거). 사용 중지로 막는다
  CODE_IN_USE: HttpStatus.CONFLICT,
  // 마지막 남은 로그인 수단(비밀번호 또는 소셜 계정)은 연결 해제할 수 없음
  LAST_LOGIN_METHOD: HttpStatus.CONFLICT,
  // 이미 그 제공자(구글) 계정이 연결되어 있음. 내 계정에 이미 연결됐거나, 그 구글 계정이 다른 사용자에게 연결됨
  // (연결 콜백에서는 프론트 /oauth/callback?mode=link&error=PROVIDER_ALREADY_LINKED 로 전달된다)
  PROVIDER_ALREADY_LINKED: HttpStatus.CONFLICT,
  // 이미 비밀번호가 있는 계정에 "비밀번호 설정"을 요청함 → 비밀번호 변경(PATCH /me/password)을 쓴다
  PASSWORD_ALREADY_SET: HttpStatus.CONFLICT,
  // 같은 세션이 방금(10초 안에) 비밀번호를 바꿔서, 이 요청의 Access Token이 낡음 (비밀번호 변경·설정 버튼을 두 번 누름)
  // → 첫 요청의 응답으로 받은 새 accessToken을 그대로 쓰면 된다. 401이 아닌 이유: 로그아웃시키지 않게.
  //   PATCH·POST /me/password에서만 나온다. 낡은 토큰은 그대로 거절되고, 다른 API에서는 지금처럼 401이다
  //   (domains/users/recent-password-change.ts)
  PASSWORD_ALREADY_CHANGED: HttpStatus.CONFLICT,
  // 내가 유일한 OWNER인 워크스페이스가 있어서 탈퇴 불가 → 다른 멤버에게 OWNER를 넘기거나 워크스페이스 삭제
  SOLE_WORKSPACE_OWNER: HttpStatus.CONFLICT,
  // 워크스페이스의 마지막 OWNER를 강등·제거하려 함 (OWNER는 최소 1명 유지, 기능 명세 B-5)
  LAST_OWNER: HttpStatus.CONFLICT,
  // 보관된 프로젝트에 쓰기 요청을 함 (수정·상태 변경·브리프 저장·시안 생성·업로드 등)
  // → 프론트는 "보관된 프로젝트입니다" 안내와 함께 보관 해제(POST /projects/:pid/unarchive, MANAGER)를 안내한다
  //   어떤 동작이 막히고 무엇이 허용되는지는 API 문서 "보관된 프로젝트" 표 참고
  PROJECT_ARCHIVED: HttpStatus.CONFLICT,
  // 종료(CLOSED)된 프로젝트에 쓰기 요청을 함. 막히는 동작·허용되는 동작은 보관(PROJECT_ARCHIVED)과 같다
  // → 프론트는 "종료된 프로젝트입니다" 안내만 보여 준다 (종료는 되돌릴 수 없어 보관 해제 같은 안내를 띄우지 않는다).
  //   보관과 코드를 나눈 이유: 같은 코드면 프론트가 종료된 프로젝트에도 "보관 해제" 버튼을 띄우게 된다
  //   (access.service.ts 상단 [보관·종료된 프로젝트의 쓰기 잠금], API 문서 "보관된 프로젝트" 표)
  PROJECT_CLOSED: HttpStatus.CONFLICT,
  // 브리프를 한 번도 저장하지 않은 프로젝트에서 AI 시안을 요청함 (시안은 브리프를 바탕으로 만든다)
  BRIEF_REQUIRED: HttpStatus.CONFLICT,
  // 최신이 아닌 브리프 버전을 광고주가 확인(합의)하려 함 → 프론트는 최신 브리프를 다시 불러와 보여준다
  // (details: [{ latestVersion }])
  BRIEF_NOT_LATEST: HttpStatus.CONFLICT,
  // 시안 묶음·버전의 지금 상태에서는 할 수 없는 동작 (예: 생성 중인 버전 검토 요청, 승인된 묶음에 새 버전,
  //   이미 끝난 생성 취소)
  INVALID_DRAFT_STATE: HttpStatus.CONFLICT,
  // 건별 결제의 지금 상태에서는 할 수 없는 동작 (예: 견적 전 확정, 결제 끝난 주문 취소, 진행 중 주문이 이미 있음,
  //   입금 확인 전 환불)
  // 납품 회차의 지금 상태에서는 할 수 없는 동작 (예: 납품한 회차에 파일 추가, 파일 없이 납품, 승인 전 납품,
  //   준비 중이 아닌 회차의 수정·폐기, 파일 없는 회차의 ZIP)
  INVALID_DELIVERY_STATE: HttpStatus.CONFLICT,
  // 같은 작업실에 같은 이름의 팀 역할이 이미 있다 (domains/workspaces/team-role.service.ts)
  TEAM_ROLE_NAME_TAKEN: HttpStatus.CONFLICT,
  // 작업실 하나의 팀 역할 수 상한(TEAM_ROLE_MAX, 30개)에 닿아 더 만들 수 없다
  TEAM_ROLE_LIMIT_EXCEEDED: HttpStatus.CONFLICT,
  // 같은 Idempotency-Key의 첫 요청이 아직 처리 중이다 (잠시 기다려도 끝나지 않음) → 프론트는 잠시 뒤 같은 키로 다시 보낸다
  // (core/common/idempotency/idempotency.interceptor.ts)
  IDEMPOTENCY_IN_PROGRESS: HttpStatus.CONFLICT,
  // 이미 내 계정에 등록한 코드를 다시 등록함 (한 계정은 같은 코드를 한 번만 쓴다, code_redemptions UNIQUE(code_id, user_id))
  CODE_ALREADY_REDEEMED: HttpStatus.CONFLICT,
  // 코드의 사용 횟수(max_uses)를 다 써서 더는 등록할 수 없음 (제품 키는 보통 1회)
  CODE_USED_UP: HttpStatus.CONFLICT,
  // 계정에 더 높은 판의 라이선스가 남아 있어 낮은 판의 제품 키를 등록할 수 없다 (예: 기업용 쓰는 중에 PRO 키)
  LICENSE_ACTIVE: HttpStatus.CONFLICT,
  // 무료 요금제의 만들기 한도(작업실 1개·작업실마다 프로젝트 2개, plans/plan.rules.ts FREE_LIMITS)에 닿음. 화면은 PRO 안내를 보인다
  PLAN_LIMIT_REACHED: HttpStatus.FORBIDDEN,
  // 무료 계정의 크레딧이 모자라 AI 시안을 만들 수 없다 (credits/credit.ledger.ts, usage.service.ts reserve [크레딧])
  CREDIT_INSUFFICIENT: HttpStatus.CONFLICT,
  // 운영자가 관리자 화면 '긴급 설정'으로 잠시 멈춘 기능 (AI 시안 만들기·공유 링크, domains/system-settings)
  SERVICE_PAUSED: HttpStatus.SERVICE_UNAVAILABLE,
  // 자동결제 구독(domains/billing): 이미 구독 중(ACTIVE·PAST_DUE)인데 다시 구독, 구독이 없는데 해지·해지 취소·카드 바꾸기,
  //   PAID가 아닌 청구서 환불처럼 지금 상태에서 할 수 없는 동작
  INVALID_SUBSCRIPTION_STATE: HttpStatus.CONFLICT,
  // 제품 키·운영자로 구독하려는 판보다 높은 판(PRO 위 MAX, ENTERPRISE)을 쓰는 중이라 그 판을 스스로 결제할 수 없다.
  // 결제되면 구독 판 라이선스가 높은 판을 지금 끝내 버리기 때문이다 (billing.service.ts heldEdition)
  HIGHER_EDITION_ACTIVE: HttpStatus.CONFLICT,
  // 그 판은 지금 팔지 않는다 (월 가격이 정해지지 않음, plan_entitlements.monthly_price_krw NULL)
  NOT_FOR_SALE: HttpStatus.CONFLICT,
  // 같은 작업실의 결제 결과를 아직 기다리는 중 (결제사 응답이 늦거나 끊김). 점검이 결제사에 물어 곧 정리한다 → 잠시 뒤 다시 보기
  PAYMENT_IN_PROGRESS: HttpStatus.CONFLICT,
  // 같은 Idempotency-Key를 다른 요청(경로·본문이 다름)에 다시 씀 → 요청마다(클릭마다) 새 키를 만들어 보낸다
  // 422인 이유: 서버 상태와의 충돌(409)이 아니라, 요청 자체가 키의 약속(같은 키 = 같은 요청)을 어겼다는 뜻이라서
  IDEMPOTENCY_KEY_MISMATCH: HttpStatus.UNPROCESSABLE_ENTITY,

  // --- 402 결제 실패 ---
  // 카드사·결제사가 결제를 거절함 (한도 초과·정지 카드 등). message에 결제사가 준 이유. 다른 카드로 다시 시도하면 된다
  PAYMENT_FAILED: HttpStatus.PAYMENT_REQUIRED,

  // --- 파일 업로드 ---
  // 업로드 본문이 UPLOAD_IDLE_TIMEOUT_SEC 동안 한 바이트도 오지 않아 끊음 (files/upload.guards.ts). 같은 파일을 다시 올리면 된다
  REQUEST_TIMEOUT: HttpStatus.REQUEST_TIMEOUT, // 408
  FILE_TOO_LARGE: HttpStatus.PAYLOAD_TOO_LARGE, // 413
  UNSUPPORTED_FILE_TYPE: HttpStatus.UNSUPPORTED_MEDIA_TYPE, // 415
  // 파일 content API의 Range 요청 구간이 파일 안에 없음 (시작 위치가 파일 크기 이상 등). Content-Range: bytes */<전체 크기>
  RANGE_NOT_SATISFIABLE: HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE, // 416

  // --- 기타 ---
  // @nestjs/throttler의 rate limit 초과 (로그인·메일 발송 등)
  TOO_MANY_REQUESTS: HttpStatus.TOO_MANY_REQUESTS,
  // AI 시안 생성 작업을 작업 큐(Redis)에 넣지 못함. 묶음·버전은 이미 저장돼 버전이 FAILED로 남는다
  // → details[0]의 { draftId, versionId }로 잠시 뒤 재시도(POST /draft-versions/:vid/retry). 같은 생성 요청을 다시 보내지 않게
  QUEUE_UNAVAILABLE: HttpStatus.SERVICE_UNAVAILABLE,
  // 결제를 쓸 수 없음: 운영 서버에 결제사 키가 없음(가맹 계약 전) 또는 결제사가 응답하지 않음 (domains/billing)
  BILLING_UNAVAILABLE: HttpStatus.SERVICE_UNAVAILABLE,
  // 예상하지 못한 예외. 원인은 서버 로그에만 남기고 프론트에는 일반 메시지만 보낸다
  INTERNAL_ERROR: HttpStatus.INTERNAL_SERVER_ERROR,
} as const;

// 'VALIDATION_FAILED' | 'INVALID_TOKEN' | ... 처럼 키 이름만 모은 타입.
// AppException 첫 번째 인자에 오타를 내면 컴파일 단계에서 바로 잡힌다.
export type ErrorCodeKey = keyof typeof ErrorCode;
