// 파일 업로드·목록·다운로드·삭제 API. (기능 명세 D-1 ~ D-3)
//
// [다운로드가 두 단계인 이유]
//   1) GET /files/:fid/download  (로그인 필요) → 권한 확인 후 10분짜리 서명 URL 발급
//   2) GET /files/:fid/content?…  (로그인 불필요) → 서명만 확인하고 파일 내용을 보낸다
//   <img src>나 브라우저 다운로드는 Authorization 헤더를 붙일 수 없어서 이렇게 나눈다.
//
// [업로드 형식]  multipart/form-data
//   file : 파일 (jpg, png, webp, heic, pdf / 최대 FILE_MAX_BYTES, 기본 20MB)
//   kind : PRODUCT_PHOTO | REFERENCE | ETC
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { MultipartUpload } from '../../core/common/decorators/multipart-upload.decorator';
import { Public } from '../../core/common/decorators/public.decorator';
import { AuthUser } from '../../core/common/types/auth-user';
import { parseByteRange } from '../../core/common/utils/byte-range';
import { pipeToResponse } from '../../core/common/utils/stream-response';
import { AppException } from '../../core/errors';
import { FileView } from './file.model';
import {
  ContentQuery,
  DownloadQuery,
  ListFilesQuery,
  UpdateFileDto,
  UploadFileDto,
} from './file.schema';
import { DownloadUrl, FileService, TrashedFileView } from './file.service';
import { ProjectUploadGuard, UploadLimitInterceptor } from './upload.guards';

// 서명 URL 발급은 같은 IP에서 분당 600회, 서명 URL로 파일 받기는 분당 1200회 (이유는 각 핸들러 주석)
const DOWNLOAD_URL_LIMIT = { default: { limit: 600, ttl: 60_000 } };
const CONTENT_LIMIT = { default: { limit: 1200, ttl: 60_000 } };

@ApiTags('files')
@Controller()
export class FilesController {
  private readonly logger = new Logger(FilesController.name);

  constructor(private readonly files: FileService) {}

  /**
   * 업로드 [권한] 참여자 (광고주 포함)
   * 성공 201: 파일 정보 / 실패: 400 (file 없음), 413 FILE_TOO_LARGE, 415 UNSUPPORTED_FILE_TYPE
   *
   * FileInterceptor('file'): multipart의 "file" 필드를 읽어 @UploadedFile()로 넘겨준다.
   *   메모리 저장·크기 제한 설정은 api.module.ts의 MulterModule에 있다.
   */
  @ApiBearerAuth()
  // multipart 본문을 받는 API 표시 (Swagger의 ApiConsumes 포함). 없으면 multipart 본문이 415로 거절된다
  @MultipartUpload()
  @ApiBody({
    // multipart는 Swagger 플러그인이 자동으로 그리지 못해서 직접 적는다
    schema: {
      type: 'object',
      required: ['file', 'kind'],
      properties: {
        file: { type: 'string', format: 'binary' },
        kind: { type: 'string', enum: ['PRODUCT_PHOTO', 'REFERENCE', 'ETC'] },
      },
    },
  })
  @Post('projects/:pid/files')
  // 본문을 받기 전에 권한·동시 처리 수부터 확인한다 (upload.guards.ts 참고)
  @UseGuards(ProjectUploadGuard)
  @UseInterceptors(UploadLimitInterceptor, FileInterceptor('file'))
  upload(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: UploadFileDto,
  ): Promise<FileView> {
    return this.files.upload(user.id, pid, file, dto.kind);
  }

  /** 파일 목록 (?kind=PRODUCT_PHOTO 로 종류 필터) [권한] 참여자 */
  @ApiBearerAuth()
  @Get('projects/:pid/files')
  list(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Query() query: ListFilesQuery,
  ): Promise<FileView[]> {
    return this.files.list(user.id, pid, query.kind);
  }

  /**
   * 다운로드용 서명 URL 발급 (?variant=original|thumbnail) [권한] 참여자
   * 성공 200: { data: { url, expiresAt } }  → url을 <img src>나 window.open에 그대로 쓴다 (10분 유효)
   * rate limit: 같은 IP에서 분당 600회 (DOWNLOAD_URL_LIMIT). 시안·납품 목록은 이미지마다 이 API를 한 번씩 불러
   *   URL을 받으므로(목록 응답에는 URL이 없다), 기본값(분당 120회)이면 이미지가 많은 화면 하나로도 429가 난다.
   */
  @ApiBearerAuth()
  @Throttle(DOWNLOAD_URL_LIMIT)
  @Get('files/:fid/download')
  download(
    @CurrentUser() user: AuthUser,
    @Param('fid') fid: string,
    @Query() query: DownloadQuery,
  ): Promise<DownloadUrl> {
    return this.files.createDownloadUrl(user.id, fid, query.variant);
  }

  /**
   * 파일 내용 (서명 URL 전용). 직접 호출하지 말고 download API가 준 url을 쓴다.
   * 성공: 200 전체, 206 일부 (Range: bytes=시작-끝 요청, 영상 재생·탐색·이어받기)
   * 실패: 404 (서명 불일치·만료·삭제됨), 416 RANGE_NOT_SATISFIABLE (요청 구간이 파일 밖)
   *
   * [응답을 직접 보내는 이유 (@Res, passthrough 아님)]
   *   1) 206: Nest는 핸들러가 돌려준 값을 보낼 때 상태 코드를 라우트 기본값(200)으로 다시 정해서, 206을 줄 수 없다.
   *   2) 받는 쪽이 중간에 끊으면(이미지 로드 취소, 영상 탐색, 다운로드 취소) 열어 둔 파일을 닫아야 한다.
   *      Nest의 StreamableFile은 연결만 풀고 파일은 열어 둔 채 남긴다 (core/common/utils/stream-response.ts).
   *   3) 읽기 오류를 Nest 기본 처리(400 + 서버 경로가 든 오류 원문)가 아니라 JSON 500·연결 끊기로 처리한다.
   *   그 전에 던지는 404·416은 평소처럼 공통 오류 필터가 JSON으로 답한다.
   *
   * [rate limit]  같은 IP에서 분당 1200회 (CONTENT_LIMIT)
   *   공유 페이지·납품 목록은 사진마다 썸네일·원본을 이 API로 한꺼번에 불러온다. 기본값(분당 120회)이면
   *   사진이 100장 넘는 회차나 사무실(같은 IP)에서 여럿이 볼 때 뒤쪽 이미지가 429로 깨진다.
   *   서명이 맞아야 파일을 읽으므로(서명이 틀리면 HMAC 계산 한 번으로 끝) 넉넉하게 둔다.
   */
  @Public() // 로그인 대신 서명으로 권한을 확인한다
  @Throttle(CONTENT_LIMIT)
  @Get('files/:fid/content')
  async content(
    @Param('fid') fid: string,
    @Query() query: ContentQuery,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const content = await this.files.openContent(fid, query.variant, query.exp, query.sig);
    // 저장된 파일은 바뀌지 않는다 (같은 파일 id·크기 종류 = 같은 바이트, 새로 올리면 새 id). 그래서 id+종류를 ETag로 두고,
    // 브라우저가 이미 가진 것(If-None-Match)이면 본문 없이 304로 끝낸다 (#20). 서명 확인(openContent)은 그 앞에서 끝났다
    const etag = `"${fid}-${query.variant ?? 'original'}"`;
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      res.setHeader('Cache-Control', `private, max-age=${content.maxAgeSec}, immutable`);
      res.status(HttpStatus.NOT_MODIFIED).end();
      return;
    }
    // If-Range(이어받기할 때 "그 사이 파일이 바뀌지 않았으면"이라는 조건)는 비교할 기준(ETag 등)을 주지 않으므로
    // 조건이 맞는지 알 수 없다. RFC 9110대로 그때는 Range를 무시하고 전체(200)를 보낸다
    const range = req.headers['if-range'] ? null : parseByteRange(req.headers.range, content.size);
    if (range === 'unsatisfiable') {
      res.setHeader('Content-Range', `bytes */${content.size}`);
      res.setHeader('Cache-Control', 'no-store');
      throw new AppException('RANGE_NOT_SATISFIABLE', '요청한 범위가 파일 크기를 벗어났어요.');
    }
    // 여기서 실패하면(그 사이 파일이 사라짐 404, fd 한도 등 500) 아직 헤더를 정하기 전이라 평소 오류 응답이 나간다
    const stream = await content.open(range ?? undefined);

    res.status(range ? HttpStatus.PARTIAL_CONTENT : HttpStatus.OK);
    res.setHeader('Content-Type', content.type);
    res.setHeader('Content-Disposition', content.disposition);
    // 그림이 아닌 파일(PDF 등)은 우리 사이트 주소에서 바로 열린다. 그 안의 스크립트·양식이 우리 출처의 권한으로 돌지 못하게
    // 응답 자체를 격리(sandbox)한다. 그림은 <img>로만 쓰여 스크립트가 돌지 않아 그대로 둔다
    if (!content.type.startsWith('image/')) res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Content-Length', range ? range.end - range.start + 1 : content.size);
    if (range) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${content.size}`);
    // 구간 요청을 받는다는 표시. Safari는 이 응답을 보고 영상을 구간 요청으로 재생한다
    res.setHeader('Accept-Ranges', 'bytes');
    // private: 브라우저에만 캐시 (공유 프록시 캐시 금지), 서명이 만료되는 시각까지만
    // immutable: 서명이 살아 있는 동안 다시 확인 요청도 보내지 않게 (내용이 바뀌지 않으므로)
    res.setHeader('Cache-Control', `private, max-age=${content.maxAgeSec}, immutable`);
    // helmet 기본값(same-origin)이면 다른 도메인의 프론트에서 <img>로 불러올 수 없어서 이 응답만 허용한다
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    pipeToResponse(res, stream, (err) =>
      this.logger.error(`파일 ${fid} 전송 실패: ${err.message}`),
    );
  }

  /**
   * 프로젝트 휴지통: 30일 안에 지운 자료 파일 (최근에 지운 순) [권한] 참여자
   * 성공 200: 파일 정보 + { deletedAt, deletedBy, daysLeft, canRestore }
   */
  @ApiBearerAuth()
  @Get('projects/:pid/trash')
  listTrash(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<TrashedFileView[]> {
    return this.files.listTrash(user.id, pid);
  }

  /**
   * 휴지통의 자료 파일 되살리기 [권한] 올린 사람 또는 워크스페이스 MANAGER
   * 성공 200: 되살린 파일 정보 / 실패: 403, 404 (없음·30일 지남), 409 PROJECT_ARCHIVED·PROJECT_CLOSED
   */
  @ApiBearerAuth()
  @Post('files/:fid/restore')
  @HttpCode(HttpStatus.OK)
  restore(@CurrentUser() user: AuthUser, @Param('fid') fid: string): Promise<FileView> {
    return this.files.restore(user.id, fid);
  }

  /**
   * 휴지통의 자료 파일 바로 지우기 (30일을 기다리지 않고 영구 삭제) [권한] 올린 사람 또는 워크스페이스 MANAGER (되살리기와 같다)
   * 성공 204 / 실패: 403, 404 (휴지통에 없음)
   */
  @ApiBearerAuth()
  @Delete('files/:fid/purge')
  @HttpCode(HttpStatus.NO_CONTENT)
  purge(@CurrentUser() user: AuthUser, @Param('fid') fid: string): Promise<void> {
    return this.files.purge(user.id, fid);
  }

  /**
   * 자료 종류 바꾸기 (제품 사진 ↔ 참고 사진 ↔ 문서) [권한] 올린 사람 또는 워크스페이스 MANAGER (지우기와 같다)
   * 사진 칸(제품·참고)으로는 사진 파일만 옮길 수 있다 (PDF는 문서에만). 성공 200: 바뀐 파일 / 실패: 400, 403, 404, 409 PROJECT_ARCHIVED
   */
  @ApiBearerAuth()
  @Patch('files/:fid')
  changeKind(
    @CurrentUser() user: AuthUser,
    @Param('fid') fid: string,
    @Body() dto: UpdateFileDto,
  ): Promise<FileView> {
    return this.files.changeKind(user.id, fid, dto.kind);
  }

  /** 삭제 (휴지통으로, 자료 파일은 30일 안에 되살릴 수 있음) [권한] 업로더 본인 또는 워크스페이스 MANAGER  성공 204 / 실패: 403, 404 */
  @ApiBearerAuth()
  @Delete('files/:fid')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@CurrentUser() user: AuthUser, @Param('fid') fid: string): Promise<void> {
    return this.files.remove(user.id, fid);
  }
}
