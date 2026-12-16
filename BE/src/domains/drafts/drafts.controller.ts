// AI 시안 API. (2차: 시안 생성·수정 시안·검토 요청·수정 요청·승인·의견)
//
// [프론트 기준 흐름]
//   0) GET /projects/:pid/drafts/estimate 로 예상 사용량·크레딧을 보여준다 (3차)
//   1) 브리프 저장 후 POST /projects/:pid/drafts → 버전(QUEUED)이 바로 돌아온다
//   2) GET /draft-versions/:vid 를 몇 초마다 조회 → status가 READY가 되면 images 표시
//      (이미지 내용은 images[].fileId로 GET /files/:fid/download?variant=thumbnail|original)
//   3) 마음에 들면 POST /draft-versions/:vid/review → 광고주에게 검토 요청 (메일 알림)
//   4) 광고주: 의견(comments), 수정 요청(request-changes) 또는 승인(approve)
//      (승인을 잘못 받았으면 MANAGER가 POST /draft-versions/:vid/unapprove 로 취소 → 다시 검토 중, 광고주에게 메일)
//   5) 수정 요청을 받으면 POST /drafts/:did/versions 로 수정 시안 → 다시 2)부터
//
// :pid 프로젝트, :did 시안 묶음, :vid 시안 버전, :cid 의견 (모두 public_id)
// [권한] 조회·의견: 참여자 (광고주는 검토 요청된 버전·공개 의견만) / 생성·검토 요청: MANAGER·담당자
//        생성 취소: 요청한 사람·MANAGER·담당자 / 수정 요청·승인: 광고주 / 승인 취소: 워크스페이스 MANAGER 이상
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../core/common/decorators/current-user.decorator';
import { Idempotent } from '../../core/common/idempotency/idempotent.decorator';
import { POLLING_READ_LIMIT } from '../../core/common/throttle-limits';
import { AuthUser } from '../../core/common/types/auth-user';
import {
  CommentView,
  DraftPage,
  DraftUsageEstimate,
  DraftView,
  VersionDetail,
} from './draft.model';
import {
  ApproveDto,
  CreateCommentDto,
  CreateDraftDto,
  CreateVersionDto,
  DEFAULT_IMAGE_COUNT,
  DraftListQuery,
  RequestChangesDto,
  UnapproveDto,
} from './draft.schema';
import { EstimateQuery } from '../usage/usage.schema';
import { DraftReviewService } from './draft-review.service';
import { DraftService } from './draft.service';

// AI 생성은 비용이 드는 작업이라 같은 IP에서 분당 10회로 제한한다
const GENERATION_LIMIT = { default: { limit: 10, ttl: 60_000 } };

@ApiTags('drafts')
@ApiBearerAuth()
@Controller()
export class DraftsController {
  constructor(
    private readonly drafts: DraftService,
    private readonly review: DraftReviewService,
  ) {}

  // ---------- 시안 묶음 ----------

  /**
   * 새 시안 묶음 + 첫 버전 생성 요청 [권한] MANAGER·담당자
   * 성공 201: 버전 상세 (status: QUEUED) / 실패: 409 BRIEF_REQUIRED, 429
   */
  @Throttle(GENERATION_LIMIT)
  @Idempotent() // Idempotency-Key 헤더로 같은 클릭의 재전송을 한 번만 처리 (사용량 중복 청구 방지)
  @Post('projects/:pid/drafts')
  create(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Body() dto: CreateDraftDto,
  ): Promise<VersionDetail> {
    return this.drafts.createDraft(user.id, pid, dto);
  }

  /**
   * 생성 전 예상 사용량 (?imageCount=2) [권한] MANAGER·담당자
   * 성공 200: { imageCount, unitPriceKrw, amountKrw, freeImages, quota: { month, used, reserved, free }, creditShort, creditKrw, weeklyCredit, upgrade, allowed, reason }
   * 프론트는 생성 버튼 옆에 예상 금액을 보여주고, allowed가 false면 reason에 맞는 안내를 띄운다
   * (reason: CREDIT_INSUFFICIENT 무료 크레딧 부족, PROJECT_ARCHIVED 보관됨, PROJECT_CLOSED 종료됨 — draft.model.ts DraftUsageEstimate)
   */
  @Get('projects/:pid/drafts/estimate')
  estimate(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Query() query: EstimateQuery,
  ): Promise<DraftUsageEstimate> {
    // imageCount를 생략하면 생성 요청과 같은 기본 장수로 계산한다
    return this.drafts.estimate(
      user.id,
      pid,
      query.imageCount ?? DEFAULT_IMAGE_COUNT,
      query.modelId,
      query.versionId,
    );
  }

  /**
   * 켜진 모델마다 1장 단가 (시안 만들기 창의 모델 드롭다운) [권한] MANAGER·담당자
   * 성공 200: [{ modelId, unitPriceKrw }]  담당자(MEMBER)는 unitPriceKrw가 null (estimate와 같은 규칙)
   */
  @Get('projects/:pid/drafts/model-prices')
  modelPrices(@CurrentUser() user: AuthUser, @Param('pid') pid: string) {
    return this.drafts.modelPrices(user.id, pid);
  }

  /**
   * 프로젝트의 시안 묶음 목록 (최근 변경 순, 각 묶음의 버전 요약 포함) [권한] 참여자
   * ?cursor=&limit= 커서 페이지. 성공 200: { items, nextCursor, archivedCount }
   */
  @Throttle(POLLING_READ_LIMIT) // 진행 상태 확인용 반복 조회라 분당 600회 (core/common/throttle-limits.ts)
  @Get('projects/:pid/drafts')
  list(
    @CurrentUser() user: AuthUser,
    @Param('pid') pid: string,
    @Query() q: DraftListQuery,
  ): Promise<DraftPage> {
    return this.drafts.listDrafts(user.id, pid, q);
  }

  /** 시안 묶음 하나 [권한] 참여자 */
  @Throttle(POLLING_READ_LIMIT) // 진행 상태 확인용 반복 조회라 분당 600회 (core/common/throttle-limits.ts)
  @Get('drafts/:did')
  get(@CurrentUser() user: AuthUser, @Param('did') did: string): Promise<DraftView> {
    return this.drafts.getDraft(user.id, did);
  }

  /**
   * 수정 시안(새 버전) 요청 [권한] MANAGER·담당자
   * 성공 201: 새 버전 상세 (QUEUED) / 실패: 409 INVALID_DRAFT_STATE (승인·보관된 묶음), 429
   */
  @Throttle(GENERATION_LIMIT)
  @Idempotent() // Idempotency-Key 헤더로 같은 클릭의 재전송을 한 번만 처리 (사용량 중복 청구 방지)
  @Post('drafts/:did/versions')
  createVersion(
    @CurrentUser() user: AuthUser,
    @Param('did') did: string,
    @Body() dto: CreateVersionDto,
  ): Promise<VersionDetail> {
    return this.drafts.createVersion(user.id, did, dto);
  }

  /** 시안 묶음 보관 (쓰지 않을 방향) [권한] MANAGER·담당자 */
  @Post('drafts/:did/archive')
  @HttpCode(HttpStatus.OK)
  archive(@CurrentUser() user: AuthUser, @Param('did') did: string): Promise<DraftView> {
    return this.drafts.archive(user.id, did);
  }

  // ---------- 시안 버전 ----------

  /**
   * 버전 상세 (이미지·생성 상태·승인) [권한] 참여자
   * 생성 진행 상황은 이 API를 다시 조회해서 확인한다 (status: QUEUED → GENERATING → READY | FAILED | CANCELLED)
   */
  @Throttle(POLLING_READ_LIMIT) // 진행 상태 확인용 반복 조회라 분당 600회 (core/common/throttle-limits.ts)
  @Get('draft-versions/:vid')
  getVersion(@CurrentUser() user: AuthUser, @Param('vid') vid: string): Promise<VersionDetail> {
    return this.drafts.getVersion(user.id, vid);
  }

  /**
   * 진행 중인 생성 취소 (QUEUED·GENERATING 버전) [권한] 요청한 사람, MANAGER·담당자
   * 성공 200: 버전 상세 (status: CANCELLED, job.status: CANCELLED). 예약한 사용량은 반환된다 (청구 없음)
   * 실패: 403 FORBIDDEN, 404, 409 INVALID_DRAFT_STATE (생성 중이 아님 · 그 사이 생성이 끝남)
   * 보관된 프로젝트에서도 된다 (비용을 멈추는 동작, draft.service.ts 상단 주석)
   */
  @Post('draft-versions/:vid/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(@CurrentUser() user: AuthUser, @Param('vid') vid: string): Promise<VersionDetail> {
    return this.drafts.cancel(user.id, vid);
  }

  /** 실패·취소된 버전 다시 생성 (작업 중인 묶음만, 승인·보관된 묶음이면 409) [권한] MANAGER·담당자 */
  @Throttle(GENERATION_LIMIT)
  @Idempotent() // Idempotency-Key 헤더로 같은 클릭의 재전송을 한 번만 처리 (사용량 중복 청구 방지)
  @Post('draft-versions/:vid/retry')
  @HttpCode(HttpStatus.OK)
  retry(@CurrentUser() user: AuthUser, @Param('vid') vid: string): Promise<VersionDetail> {
    return this.drafts.retry(user.id, vid);
  }

  /** 광고주에게 검토 요청 (작업 중인 묶음의 READY인 내부 버전만, 광고주에게 메일) [권한] MANAGER·담당자 */
  @Post('draft-versions/:vid/review')
  @HttpCode(HttpStatus.OK)
  requestReview(@CurrentUser() user: AuthUser, @Param('vid') vid: string): Promise<VersionDetail> {
    return this.review.requestReview(user.id, vid);
  }

  /** 수정 요청 (작업 중인 묶음의 검토 중인 버전) [권한] 광고주 */
  @Post('draft-versions/:vid/request-changes')
  @HttpCode(HttpStatus.OK)
  requestChanges(
    @CurrentUser() user: AuthUser,
    @Param('vid') vid: string,
    @Body() dto: RequestChangesDto,
  ): Promise<VersionDetail> {
    return this.review.requestChanges(user.id, vid, dto);
  }

  /**
   * 승인 (검토 중인 버전. 되돌리기는 MANAGER의 승인 취소로만) [권한] 광고주
   * 본문 { note?, imageIndex? } — imageIndex로 촬영 기준 이미지 한 장을 고를 수 있다 (없는 번호면 400)
   * 이미 승인된 버전에 같은 imageIndex로 다시 보내면 200 (두 번 누름), 다른 imageIndex면 409
   */
  @Post('draft-versions/:vid/approve')
  @HttpCode(HttpStatus.OK)
  approve(
    @CurrentUser() user: AuthUser,
    @Param('vid') vid: string,
    @Body() dto: ApproveDto,
  ): Promise<VersionDetail> {
    return this.review.approve(user.id, vid, dto);
  }

  /**
   * 승인 취소 (승인된 버전 → 다시 검토 중) [권한] 워크스페이스 MANAGER 이상
   * 묶음은 다시 작업 중(OPEN), 프로젝트는 APPROVED·PRODUCTION이면 REVIEW로 돌아가고, 광고주에게 메일로 알린다.
   * 본문 { note? } — 취소 이유 (활동 기록·메일에 들어간다)
   * 실패: 403 FORBIDDEN, 404, 409 INVALID_DRAFT_STATE (승인된 버전이 아님, 납품 회차가 이미 있음),
   *       409 PROJECT_ARCHIVED · PROJECT_CLOSED
   */
  @Post('draft-versions/:vid/unapprove')
  @HttpCode(HttpStatus.OK)
  unapprove(
    @CurrentUser() user: AuthUser,
    @Param('vid') vid: string,
    @Body() dto: UnapproveDto,
  ): Promise<VersionDetail> {
    return this.review.unapprove(user.id, vid, dto);
  }

  // ---------- 의견 ----------

  /** 의견 목록 (오래된 순) [권한] 참여자 */
  @Get('draft-versions/:vid/comments')
  listComments(@CurrentUser() user: AuthUser, @Param('vid') vid: string): Promise<CommentView[]> {
    return this.review.listComments(user.id, vid);
  }

  /**
   * 의견 남기기 (imageIndex로 특정 이미지 지정) [권한] 참여자. 공개 범위는 없다: 버전을 볼 수 있는 참여자 모두가 본다
   * 보관된 시안 묶음에는 남길 수 없다 (409 INVALID_DRAFT_STATE)
   */
  @Post('draft-versions/:vid/comments')
  createComment(
    @CurrentUser() user: AuthUser,
    @Param('vid') vid: string,
    @Body() dto: CreateCommentDto,
  ): Promise<CommentView> {
    return this.review.createComment(user.id, vid, dto);
  }

  /** 의견 삭제 (쓴 사람만) 성공 204 */
  @Delete('draft-comments/:cid')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteComment(@CurrentUser() user: AuthUser, @Param('cid') cid: string): Promise<void> {
    return this.review.deleteComment(user.id, cid);
  }
}
