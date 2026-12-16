// 파일 업로드 API(multipart/form-data 본문을 받는 API)에 붙이는 표시.
//
// [왜 필요한가?]
//   우리 API의 요청 본문은 JSON만 받는다 (core/common/request-input.ts). 파일 업로드만 multipart로 받는데,
//   Express 미들웨어는 라우팅 전에 돌아서 "이 경로가 업로드 API인지"를 알 수 없다.
//   그래서 미들웨어는 multipart를 일단 통과시키고, 컨트롤러 메서드를 아는 전역 인터셉터(multipart-route.interceptor.ts)가
//   이 표시가 없는 API로 온 multipart 본문을 415로 거절한다.
//   (표시가 없으면 multer가 본문을 읽지 않아 보낸 값이 조용히 무시된 채 200이 되기 때문)
//
// Swagger 문서의 @ApiConsumes('multipart/form-data')도 함께 붙인다. 문서와 실제로 받는 형식이 어긋나지 않게 하나로 묶었다.
//
// [사용 예]
//   @MultipartUpload()
//   @Post('projects/:pid/files')
//   @UseInterceptors(UploadLimitInterceptor, FileInterceptor('file'))
//   upload() { ... }
import { applyDecorators, SetMetadata } from '@nestjs/common';
import { ApiConsumes } from '@nestjs/swagger';

// 메타데이터 키. MultipartRouteInterceptor가 이 키로 "업로드 API인지" 조회한다
export const MULTIPART_UPLOAD_KEY = 'multipartUpload';

export const MultipartUpload = () =>
  applyDecorators(SetMetadata(MULTIPART_UPLOAD_KEY, true), ApiConsumes('multipart/form-data'));
