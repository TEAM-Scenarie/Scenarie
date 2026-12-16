// 납품 API. (3차: 납품 회차·파일·수령 확인·수정 요청)
//
// [프론트 기준 흐름]
//   1) 시안 승인 후 POST /projects/:pid/deliveries → 회차(PREPARING) 생성
//   2) POST /deliveries/:did/files (multipart, 파일마다 한 번씩) → 파일 추가
//      잘못 올린 파일은 DELETE /files/:fid 로 뺀다 (납품 전까지만)
//      제목·설명을 고치려면 PATCH /deliveries/:did, 회차를 통째로 버리려면 DELETE /deliveries/:did (납품 전까지만)
//   3) POST /deliveries/:did/send → 광고주에게 납품 (메일 알림)
//   4) 광고주: POST /deliveries/:did/accept (수령 확인) 또는 /request-revision (수정 요청)
//   언제든: 회차 의견 GET·POST /deliveries/:did/comments, DELETE /delivery-comments/:cid (시안 의견과 같은 공개 범위 규칙)
//   5) 수정 요청을 받으면 1)부터 다음 회차로
//   광고주가 응답하지 않으면 리마인더 메일이 가고, 기한(autoAcceptAt)이 지나면 시스템이 수령 확정한다
//   응답할 수 있는 광고주가 한 명도 남지 않았으면 MANAGER가 POST /deliveries/:did/close 로 닫는다
//   회차 파일 전체: GET /deliveries/:did/download → { url } (10분) → url로 ZIP 다운로드 (GET /deliveries/:did/content, Range 이어받기 가능)
//   회차의 note는 광고주에게 보이는 설명, internalNote는 팀 전용 메모 (광고주 응답·공유 페이지에는 없음)
//
// :pid 프로젝트, :did 납품 회차 (모두 public_id)
// [권한] 조회·ZIP: 참여자 (광고주는 납품한 회차만) / 생성·수정·폐기·파일·납품: MANAGER·담당자 / 수령 확인·수정 요청: 광고주
//        광고주가 남지 않은 회차 닫기: MANAGER (이유는 delivery.service.ts close)
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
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
import { ApiBearerAuth, ApiBody, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { MultipartUpload } from '../../core/common/decorators/multipart-upload.decorator';
import { Public } from '../../core/common/decorators/public.decorator';
import { POLLING_READ_LIMIT } from '../../core/common/throttle-limits';
import { AuthUser } from '../../core/common/types/auth-user';
import { parseByteRange } from '../../core/common/utils/byte-range';
import { pipeToResponse } from '../../core/common/utils/stream-response';
import { AppException } from '../../core/errors';
import { DeliveryCommentView, DeliveryView } from './delivery.model';
import { DeliveryCommentService } from './delivery-comment.service';
import { FileView } from '../files/file.model';
import {
  AcceptDeliveryDto,
  ArchiveContentQuery,
  CreateDeliveryCommentDto,
  CreateDeliveryDto,
  RequestRevisionDto,
  SendDeliveryDto,
  UpdateDeliveryDto,
} from './delivery.schema';
import { DeliveryService } from './delivery.service';
import { DeliveryArchiveService } from './delivery-archive.service';
import { DownloadUrl } from '../files/file.service';
import { DiskUploadLimitInterceptor } from '../files/upload.guards';
import { DeliveryFileInterceptor, DeliveryUploadGuard } from './delivery-upload';

// ZIP 내용(로그인 불필요)은 같은 IP에서 분당 20회. 수 GB가 될 수 있는 응답이라 반복 요청을 줄인다
const ARCHIVE_LIMIT = { default: { limit: 20, ttl: 60_000 } };

@ApiTags('deliveries')
@ApiBearerAuth()
@Controller()
export class DeliveriesController {
  constructor(
    private readonly deliveries: DeliveryService,
    private readonly archives: DeliveryArchiveService,
    private readonly comments: DeliveryCommentService,
  ) {}

  /**
   * 새 납품 회차 [권한] MANAGER·담당자
   * 성공 201: 회차 (status: PREPARING) / 실패: 409 INVALID_DELIVERY_STATE (승인 전, 진행 중인 회차 있음)
   */
  @Post('projects/:pid/deliveries')
  create(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Body() dto: CreateDeliveryDto,
  ): Promise<DeliveryView> {
    return this.deliveries.create(user.id, pid, dto);
  }

  /** 프로젝트의 납품 회차 (최신 회차부터, 파일 포함) [권한] 참여자 */
  @Get('projects/:pid/deliveries')
  list(@CurrentUser() user: AuthUser, @Param('pid') pid: string): Promise<DeliveryView[]> {
    return this.deliveries.list(user.id, pid);
  }

  /** 납품 회차 하나 [권한] 참여자 */
  @Throttle(POLLING_READ_LIMIT) // 진행 상태 확인용 반복 조회라 분당 600회 (core/common/throttle-limits.ts)
  @Get('deliveries/:did')
  get(@CurrentUser() user: AuthUser, @Param('did') did: string): Promise<DeliveryView> {
    return this.deliveries.get(user.id, did);
  }

  /**
   * 회차의 제목·설명·팀 전용 메모 수정 [권한] MANAGER·담당자  본문: { title?, note?, internalNote? } (note·internalNote: null이면 지움)
   *   title·note(광고주에게 보이는 값)는 준비 중인 회차만, internalNote(팀 전용)는 납품 뒤에도 바꿀 수 있다
   * 성공 200: 회차 / 실패: 404, 403, 409 INVALID_DELIVERY_STATE (준비 중이 아닌데 제목·설명을 바꿈), 409 PROJECT_ARCHIVED
   */
  @Patch('deliveries/:did')
  update(
    @CurrentUser() user: AuthUser,
    @Param('did') did: string,
    @Body() dto: UpdateDeliveryDto,
  ): Promise<DeliveryView> {
    return this.deliveries.update(user.id, did, dto);
  }

  /**
   * 준비 중 회차 폐기 (PREPARING → DISCARDED, 파일은 소프트 삭제) [권한] MANAGER·담당자
   * 성공 204 (이미 폐기한 회차도 204) / 실패: 404, 403, 409 INVALID_DELIVERY_STATE (이미 납품함), 409 PROJECT_ARCHIVED
   */
  @Delete('deliveries/:did')
  @HttpCode(HttpStatus.NO_CONTENT)
  discard(@CurrentUser() user: AuthUser, @Param('did') did: string): Promise<void> {
    return this.deliveries.discard(user.id, did);
  }

  /**
   * 회차 파일 전체 ZIP의 서명 URL (10분) [권한] 참여자 (광고주는 납품한 회차만)
   * 성공 200: { url, expiresAt } → url을 그대로 다운로드 링크로 쓴다
   * 실패: 404, 409 INVALID_DELIVERY_STATE (파일 없음, 폐기한 회차)
   */
  @Get('deliveries/:did/download')
  download(@CurrentUser() user: AuthUser, @Param('did') did: string): Promise<DownloadUrl> {
    return this.archives.createDownloadUrl(user.id, did);
  }

  /**
   * 회차 ZIP 내용 (서명 URL 전용, 로그인 불필요). 직접 호출하지 말고 download API·공유 링크가 준 url을 쓴다
   * 성공: 200 전체, 206 일부 (Range: bytes=시작-끝, 끊긴 다운로드 이어받기). Accept-Ranges: bytes, ETag 포함
   * 실패: 404 (서명 불일치·만료·삭제됨), 416 RANGE_NOT_SATISFIABLE (구간이 ZIP 밖), 429
   * 같은 회차 ZIP은 바이트까지 같게 만들어져 구간을 줄 수 있다 (이유와 비용은 delivery-archive.service.ts [이어받기])
   *
   * [응답을 직접 보내는 이유 (@Res, passthrough 아님)]  파일 content API(files.controller.ts content)와 같다:
   *   206은 Nest가 핸들러의 반환값을 보낼 때 라우트 기본값(200)으로 바뀌고, 끊긴 연결의 ZIP 스트림 정리·보내는 도중의 오류 처리를
   *   pipeToResponse로 한 곳에서 한다 (core/common/utils/stream-response.ts). 그 전에 던지는 404·416은 공통 오류 필터가 JSON으로 답한다.
   */
  @Public() // 로그인 대신 서명으로 권한을 확인한다
  @Throttle(ARCHIVE_LIMIT)
  @Get('deliveries/:did/content')
  async content(
    @Param('did') did: string,
    @Query() query: ArchiveContentQuery,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const archive = await this.archives.openArchive(did, query.exp, query.sig);
    // If-Range가 있으면 그 값이 지금 ZIP의 ETag와 같을 때만 구간을 준다. 다르면(그 사이 파일이 바뀜) Range를 무시하고 전체(200)
    // (RFC 9110 13.1.5. 약한 ETag(W/...)·날짜는 같은 바이트를 보장하지 않으므로 같다고 보지 않는다)
    const ifRange = req.headers['if-range'];
    const range =
      ifRange === undefined || ifRange === archive.etag
        ? parseByteRange(req.headers.range, archive.size)
        : null;
    if (range === 'unsatisfiable') {
      res.setHeader('Content-Range', `bytes */${archive.size}`);
      throw new AppException('RANGE_NOT_SATISFIABLE', '요청한 범위가 파일 크기를 벗어났어요.');
    }
    res.status(range ? HttpStatus.PARTIAL_CONTENT : HttpStatus.OK);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', archive.disposition);
    res.setHeader('Content-Length', range ? range.end - range.start + 1 : archive.size);
    if (range) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${archive.size}`);
    // 구간 요청을 받는다는 표시와, 이어받을 때 If-Range로 돌려보낼 값
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', archive.etag);
    // 큰 파일이라 브라우저·프록시 어디에도 저장해 두지 않는다
    res.setHeader('Cache-Control', 'private, no-store');
    // 받는 쪽이 중간에 끊으면 ZIP 스트림을 닫고(읽던 파일도 닫힌다), 보내는 도중의 오류는 헤더 전이면 JSON 500, 뒤면 연결 끊기
    pipeToResponse(res, archive.open(range ?? undefined), (err) =>
      this.archives.logSendError(did, err),
    );
  }

  /**
   * 납품 파일 추가 (multipart: file) [권한] MANAGER·담당자, 납품 전(PREPARING) 회차만
   * 형식: jpg, png, webp, heic, pdf, mp4, mov, zip / 최대 DELIVERY_FILE_MAX_BYTES (기본 500MB)
   * 성공 201: 파일 정보 / 실패: 400, 409 INVALID_DELIVERY_STATE, 413 FILE_TOO_LARGE, 415, 429
   */
  // multipart 본문을 받는 API 표시 (Swagger의 ApiConsumes 포함). 없으면 multipart 본문이 415로 거절된다
  @MultipartUpload()
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @Post('deliveries/:did/files')
  @UseGuards(DeliveryUploadGuard)
  @UseInterceptors(DiskUploadLimitInterceptor, DeliveryFileInterceptor)
  addFile(
    @CurrentUser() user: AuthUser,
    @Param('did') did: string,
    @UploadedFile() file: Express.Multer.File | undefined,
  ): Promise<FileView> {
    return this.deliveries.addFile(user.id, did, file);
  }

  /** 납품 (PREPARING → SENT, 광고주에게 메일) [권한] MANAGER·담당자 / 실패: 409 (파일 없음, 이미 납품) */
  @Post('deliveries/:did/send')
  @HttpCode(HttpStatus.OK)
  send(
    @CurrentUser() user: AuthUser,
    @Param('did') did: string,
    @Body() dto: SendDeliveryDto,
  ): Promise<DeliveryView> {
    return this.deliveries.send(user.id, did, dto);
  }

  /**
   * 응답할 수 있는 광고주가 남지 않은 납품 회차 닫기 (SENT → ACCEPTED, closedByTeam: true) [권한] MANAGER
   * 광고주가 모두 제외·탈퇴해 아무도 수령 확인·수정 요청을 할 수 없는 회차가 다음 회차·프로젝트 종료를 계속 막지 않게 한다.
   * 성공 200: 회차 / 실패: 404, 403 (담당자·광고주), 409 INVALID_DELIVERY_STATE (확인을 기다리는 회차가 아님, 응답할 수 있는 광고주가 있음)
   */
  @Post('deliveries/:did/close')
  @HttpCode(HttpStatus.OK)
  close(@CurrentUser() user: AuthUser, @Param('did') did: string): Promise<DeliveryView> {
    return this.deliveries.close(user.id, did);
  }

  /** 수령 확인 (SENT → ACCEPTED) [권한] 광고주. 같은 광고주·같은 메모로 다시 보내면 200 (이미 끝난 회차는 409로 사유 안내) */
  @Post('deliveries/:did/accept')
  @HttpCode(HttpStatus.OK)
  accept(
    @CurrentUser() user: AuthUser,
    @Param('did') did: string,
    @Body() dto: AcceptDeliveryDto,
  ): Promise<DeliveryView> {
    return this.deliveries.accept(user.id, did, dto);
  }

  /**
   * 수정 요청 (SENT → REVISION_REQUESTED, 프로젝트는 PRODUCTION으로) [권한] 광고주
   * 같은 광고주·같은 내용으로 다시 보내면 200. 그 밖에 이미 끝난 회차는 409 ("이미 수정을 요청한 회차입니다" 등)
   */
  @Post('deliveries/:did/request-revision')
  @HttpCode(HttpStatus.OK)
  requestRevision(
    @CurrentUser() user: AuthUser,
    @Param('did') did: string,
    @Body() dto: RequestRevisionDto,
  ): Promise<DeliveryView> {
    return this.deliveries.requestRevision(user.id, did, dto);
  }

  // ---------- 의견 (규칙: delivery-comment.service.ts) ----------

  /** 회차 의견 목록 (오래된 순) [권한] 참여자 (광고주는 납품한 회차의 의견) */
  @Get('deliveries/:did/comments')
  listComments(
    @CurrentUser() user: AuthUser,
    @Param('did') did: string,
  ): Promise<DeliveryCommentView[]> {
    return this.comments.list(user.id, did);
  }

  /**
   * 회차 의견 남기기 (fileId로 이 회차의 파일 지정) [권한] 참여자. 회차를 볼 수 있는 참여자 모두가 본다. 폐기한 회차는 409 INVALID_DELIVERY_STATE
   */
  @Post('deliveries/:did/comments')
  createComment(
    @CurrentUser() user: AuthUser,
    @Param('did') did: string,
    @Body() dto: CreateDeliveryCommentDto,
  ): Promise<DeliveryCommentView> {
    return this.comments.create(user.id, did, dto);
  }

  /** 회차 의견 삭제 (쓴 사람만) 성공 204 */
  @Delete('delivery-comments/:cid')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteComment(@CurrentUser() user: AuthUser, @Param('cid') cid: string): Promise<void> {
    return this.comments.remove(user.id, cid);
  }
}
