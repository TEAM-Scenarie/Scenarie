// 생성 작업 실패를 고객에게 보여줄 문구. (generation_jobs.error_message → 버전 상세의 job.errorMessage)
//
// [왜 오류 원문을 그대로 저장하지 않나?]
//   job.errorMessage는 워크스페이스 MANAGER·담당자에게 API 응답으로 그대로 내려간다.
//   그런데 생성 중에 나는 오류의 원문에는 서버 내부 정보가 섞인다.
//     - 저장소 오류: 서버의 파일 경로 (예: ENOENT ... '/var/app/uploads/...')
//     - DB 오류: Prisma가 만든 쿼리 내용
//     - 공급사 오류: 공급사 주소, 공급사가 돌려준 원문 (형식·내용을 우리가 정하지 않는다)
//   전역 예외 필터(core/errors)가 API 오류에서 내부 정보를 숨기는 것과 같은 원칙으로,
//   DB에는 오류 코드(error_code)별로 정해 둔 문구만 저장하고 원문은 서버 로그에만 남긴다.
//   (원인 추적은 로그의 job 공개 ID·코드·원문으로 한다: generation.service.ts)

/** 생성 이외의 단계(이미지 저장·DB 기록 등)에서 난 알 수 없는 오류 */
export const INTERNAL_GENERATION_MESSAGE = '만든 시안을 저장하지 못했어요. 다시 시도해 주세요.';

/** 작업 큐가 작업을 끝내지 못하고 멈춘 경우 (generation.service.ts failUnfinished) */
export const ABORTED_GENERATION_MESSAGE = '시안을 만들다 멈췄어요. 다시 만들어 주세요.';

/**
 * 오류 코드 → 고객에게 보여줄 문구.
 *   INTERNAL              저장소·DB 등 서버 내부 오류
 *   PROVIDER_UNREACHABLE  공급사 연결 실패·시간 초과
 *   PROVIDER_BAD_RESPONSE 공급사 응답 형식 오류
 *   PROVIDER_<HTTP 상태>   공급사가 오류 상태로 응답 (429·5xx는 일시 오류, 401·403은 설정 문제, 그 외 4xx는 요청 거부)
 *   그 밖의 코드(mock 등)  일반 실패 문구
 */
export function publicGenerationMessage(code: string): string {
  if (code === 'INTERNAL') return INTERNAL_GENERATION_MESSAGE;
  if (code === 'PROVIDER_UNREACHABLE') {
    return 'AI 서비스에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.';
  }
  if (code === 'PROVIDER_BAD_RESPONSE') {
    return 'AI 서비스의 응답을 처리하지 못했어요. 다시 시도해 주세요.';
  }
  const http = /^PROVIDER_(\d{3})$/.exec(code);
  if (http) {
    const status = Number(http[1]);
    if (status === 429) {
      return 'AI 서비스 요청이 많아 처리하지 못했어요. 잠시 후 다시 시도해 주세요.';
    }
    if (status >= 500) {
      return 'AI 서비스에 일시적인 오류가 있었어요. 잠시 후 다시 시도해 주세요.';
    }
    if (status === 401 || status === 403) {
      return 'AI 서비스 설정 문제로 시안을 만들지 못했어요. 관리자에게 문의해 주세요.';
    }
    return 'AI 서비스가 이 요청을 처리하지 않았어요. 지시 내용을 바꿔 다시 시도해 주세요.';
  }
  return 'AI 시안을 만들지 못했어요. 다시 시도해 주세요.';
}
