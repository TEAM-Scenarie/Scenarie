// 공유 링크. 납품 결과물이나 승인된 시안을 로그인 없이 볼 수 있는 링크로 전달한다. (3차)
// 기능 명세: "공유 링크는 열람 전용이며 의견·승인 불가" → 공개 API는 열람(과 비밀번호 확인)뿐이다.
//
// [무엇을 공유할 수 있나]
//   납품 회차 : 납품한 뒤(SENT·ACCEPTED). 준비 중이거나 수정 요청된 회차는 공유하지 않는다
//   시안 버전 : 광고주가 승인한(APPROVED) 버전만. 내부 작업본이 밖으로 나가지 않게 한다
//
// [대상 상태가 바뀌면]  (share-link-cleanup.service.ts 상단 주석)
//   납품 회차가 수정 요청되면 그 회차의 링크를 같은 트랜잭션에서 취소한다(revokedReason: DELIVERY_REVISION_REQUESTED).
//   그리고 열람할 때마다 대상이 아직 공유할 수 있는 상태인지 다시 확인한다 (아니면 같은 404).
//   링크를 만들 때도 회차 행을 잠그고 다시 확인해서, 수정 요청과 거의 같은 순간에 만든 링크가 살아남지 않게 한다.
//
// [링크 토큰]
//   초대 링크와 같은 방식: 추측할 수 없는 랜덤 토큰을 URL에 넣고, DB에는 SHA-256 해시만 저장한다.
//   DB가 유출돼도 해시로는 링크를 만들 수 없다. 그래서 토큰(=URL)은 만들 때 한 번만 돌려준다.
//
// [선택적 비밀번호]
//   링크가 다른 사람에게 다시 전달될 수 있으므로, 만들 때 비밀번호를 걸 수 있다 (argon2id 해시만 저장, 응답에는 hasPassword만).
//   열람: GET /shared/:token → 403 SHARE_PASSWORD_REQUIRED → POST /shared/:token/unlock { password }
//         → 30분짜리 열람 토큰 → GET /shared/:token (X-Share-Access 헤더)  (토큰 형식은 share-access-token.ts)
//   비밀번호를 틀린 횟수는 링크마다 DB에 누적하고, 10번 틀릴 때마다 막는다 (429. 15분부터 두 배씩 늘려 최대 24시간,
//   규칙과 이유는 unlock-lockout.ts). 확인 중인(결과가 아직 안 나온) 시도도 횟수에 넣어, 동시에 여러 요청을 보내도
//   막기 전까지 10번을 넘게 검증하지 않는다. 누가 맞혀도 다른 사람이 틀린 기록은 지워지지 않는다.
//   다만 맞힌 시도가 미리 세어지며 10번째가 되어 만든 막힘은 맞힌 뒤 함께 거둔다 (9번 틀린 뒤 맞힌 사람 때문에
//   다음 사람이 맞는 비밀번호로도 막히지 않게. 이유는 unlock-lockout.ts [맞힌 시도가 만든 막힘]).
//   응답 시간: 맞든 틀리든 argon2 검증 한 번을 거치므로 걸리는 시간으로 비밀번호를 짐작할 수 없다.
//   없는 링크·비밀번호 없는 링크도 같은 검증 연산을 거친 뒤 응답한다 (verifyPassword의 가짜 해시).
//
// [보관된 프로젝트] (access.service.ts 상단 주석)
//   새 링크 만들기는 409 PROJECT_ARCHIVED. 목록·취소와, 이미 만든 링크의 열람은 그대로 된다
//   (보관은 삭제가 아니라 정리 표시라서, 전달한 결과물 링크를 만료 전에 끊지 않는다. 끊으려면 취소한다).
//
// [열람]  GET /shared/:token (로그인 불필요)
//   취소·만료된 링크, 대상이 더 이상 공유할 수 없는 상태인 링크, 프로젝트·워크스페이스가 삭제된 링크는 모두 같은 404로 응답한다.
//   파일은 10분짜리 서명 URL로 준다 (file.service.ts의 signedUrl). 링크가 살아 있는 동안 다시 조회하면 새로 받는다.
//   납품 회차면 파일 전체를 묶은 ZIP의 서명 URL(archiveUrl)도 준다 (delivery-archive.service.ts).
import { SystemSettingsService } from '../system-settings/system-settings.service';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeliveryStatus, Prisma } from '../../generated/prisma/client';
import { newPublicId, randomToken, sha256 } from '../../core/common/utils/crypto';
import { hashPassword, verifyPassword } from '../../core/common/utils/password';
import { webUrl } from '../../core/common/utils/web-url';
import { Env } from '../../core/config/env.validation';
import { assertSigningSecret, configuredFileUrlSecret } from '../../core/config/file-url-secret';
import { AppException } from '../../core/errors';
import { Db, PrismaService } from '../../core/infra/prisma/prisma.service';
import { hasThumbnail } from '../files/file.model';
import {
  CreatedShareLink,
  ShareAccessGrant,
  SharedFile,
  SharedView,
  shareTarget,
  ShareLinkView,
  toShareLinkView,
} from './share-link.model';
import { CreateShareLinkDto, DEFAULT_SHARE_DAYS } from './share-link.schema';
import { signShareAccess, verifyShareAccess } from './share-access-token';
import { finishUnlockAttempt, startUnlockAttempt } from './unlock-lockout';
import { AccessService, projectNotFound } from '../workspaces/access.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { DeliveryService } from '../deliveries/delivery.service';
import { DraftService } from '../drafts/draft.service';
import { FileService } from '../files/file.service';
import { PERSON_REF_SELECT } from '../projects/project.model';

const DAY_MS = 24 * 60 * 60 * 1000;

// 공유할 수 있는 납품 회차 상태 (만들 때·열람할 때 같은 기준)
const SHAREABLE_DELIVERY: DeliveryStatus[] = ['SENT', 'ACCEPTED'];

// 만든 사람은 응답에 이름만 쓰므로 필요한 열만 읽는다 (project.model.ts PERSON_REF_SELECT: 프로필 사진·배너 BLOB 제외)
const LINK_INCLUDE = {
  createdBy: { select: PERSON_REF_SELECT },
  delivery: { select: { publicId: true, round: true, title: true } },
  draftVersion: { select: { publicId: true, version: true, draft: { select: { title: true } } } },
} satisfies Prisma.ShareLinkInclude;

/**
 * 지금 열 수 있는 링크의 조건: 취소·만료 전, 프로젝트·워크스페이스가 살아 있음,
 * 대상이 아직 공유할 수 있는 상태 (납품 회차는 SENT·ACCEPTED, 시안은 승인된 버전)
 */
const openableLink = (token: string, now: Date): Prisma.ShareLinkWhereInput => ({
  tokenHash: sha256(token),
  revokedAt: null,
  expiresAt: { gt: now },
  project: { deletedAt: null, workspace: { deletedAt: null } },
  OR: [
    { delivery: { status: { in: SHAREABLE_DELIVERY } } },
    { draftVersion: { reviewStatus: 'APPROVED' } },
  ],
});

const linkNotFound = () => new AppException('NOT_FOUND', '링크가 만료됐거나 더 이상 쓸 수 없어요.');

@Injectable()
export class ShareLinkService {
  // 열람 토큰 서명 키. FILE_URL_SECRET(없으면 JWT 비밀키)에서 용도를 붙여 파생한다 (같은 키를 두 용도에 그대로 쓰지 않게)
  private readonly accessSecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly activity: ActivityLogService,
    private readonly deliveries: DeliveryService,
    private readonly drafts: DraftService,
    private readonly files: FileService,
    private readonly config: ConfigService<Env, true>,
    private readonly settings: SystemSettingsService,
  ) {
    // .env에 "FILE_URL_SECRET=" 처럼 빈 값으로 둔 경우도 "없음"으로 본다 (core/config/file-url-secret.ts 참고).
    // 빈 값이 그대로 base가 되면 아래 키가 누구나 아는 고정값(sha256("share-access:"))이 된다
    const base =
      configuredFileUrlSecret(this.config) ??
      this.config.get('JWT_ACCESS_SECRET', { infer: true }) ??
      '';
    assertSigningSecret('JWT_ACCESS_SECRET', base);
    this.accessSecret = sha256(`share-access:${base}`);
  }

  // ---------- 제작자 팀 ----------

  /**
   * 납품 회차 공유 링크. 최소 권한 MANAGER·담당자.
   * 실패: 409 INVALID_DELIVERY_STATE (납품 전·수정 요청됨), 409 PROJECT_ARCHIVED
   */
  async createForDelivery(
    userId: bigint,
    did: string,
    dto: CreateShareLinkDto,
  ): Promise<CreatedShareLink> {
    const { delivery } = await this.deliveries.requireDelivery(userId, did, 'EDIT', {
      write: true,
    });
    const assertShareable = (status: DeliveryStatus | undefined) => {
      if (!status || !SHAREABLE_DELIVERY.includes(status)) {
        throw new AppException(
          'INVALID_DELIVERY_STATE',
          '보낸 회차나 받은 회차만 공유할 수 있어요.',
        );
      }
    };
    assertShareable(delivery.status);
    return this.create(userId, delivery.project, { deliveryId: delivery.id }, dto, async (tx) => {
      // 회차 행을 잠그고 다시 확인한다. 광고주의 수정 요청(delivery.service.ts decide)도 같은 행을 먼저 잠그고
      // 그 트랜잭션 안에서 이 회차의 링크를 취소하므로, 둘은 순서대로 처리된다:
      //   수정 요청이 먼저면 여기서 REVISION_REQUESTED를 보고 409, 링크 생성이 먼저면 수정 요청이 이 링크까지 취소한다
      const [row] = await tx.$queryRaw<{ status: DeliveryStatus }[]>`
        SELECT status FROM deliveries WHERE id = ${delivery.id} FOR UPDATE`;
      assertShareable(row?.status);
    });
  }

  /**
   * 승인된 시안 버전 공유 링크. 최소 권한 MANAGER·담당자.
   * 실패: 409 INVALID_DRAFT_STATE (승인 전), 409 PROJECT_ARCHIVED
   */
  async createForVersion(
    userId: bigint,
    vid: string,
    dto: CreateShareLinkDto,
  ): Promise<CreatedShareLink> {
    const { version } = await this.drafts.requireVersion(userId, vid, 'EDIT', { write: true });
    const assertApproved = (reviewStatus: string | undefined) => {
      if (reviewStatus !== 'APPROVED') {
        throw new AppException('INVALID_DRAFT_STATE', '광고주가 승인한 시안만 공유할 수 있어요.');
      }
    };
    assertApproved(version.reviewStatus);
    return this.create(
      userId,
      version.draft.project,
      { draftVersionId: version.id },
      dto,
      async (tx) => {
        // 승인은 MANAGER가 취소할 수 있어서(draft-review.service.ts unapprove) 납품 회차처럼 버전 행을 잠그고 다시 확인한다.
        // 승인 취소는 같은 버전 행을 먼저 잠그고 그 트랜잭션에서 이 버전의 링크를 취소하므로 둘은 순서대로 처리된다:
        //   승인 취소가 먼저면 여기서 IN_REVIEW를 보고 409, 링크 생성이 먼저면 승인 취소가 이 링크까지 취소한다.
        // 잠금 순서는 승인 취소와 같은 "버전 행 → 워크스페이스 행 → 프로젝트 행"이다
        const [row] = await tx.$queryRaw<{ review_status: string }[]>`
        SELECT review_status FROM draft_versions WHERE id = ${version.id} FOR UPDATE`;
        assertApproved(row?.review_status);
      },
    );
  }

  /** 프로젝트의 공유 링크 (최신순, 취소·만료 포함). 최소 권한 MANAGER·담당자 */
  async list(userId: bigint, pid: string): Promise<ShareLinkView[]> {
    const { project } = await this.access.requireProject(userId, pid, 'EDIT');
    const links = await this.prisma.shareLink.findMany({
      where: { projectId: project.id },
      include: LINK_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    const now = new Date();
    return links.map((l) => toShareLinkView(l, now));
  }

  /**
   * 링크 취소. 최소 권한 MANAGER·담당자. 이미 취소된 링크를 다시 취소해도 성공으로 본다
   * 보관된 프로젝트에서도 된다: 밖으로 나간 링크를 거두는 동작이라, 보관 해제 없이 바로 막을 수 있어야 한다.
   */
  async revoke(userId: bigint, sid: string): Promise<void> {
    const link = await this.prisma.shareLink.findUnique({
      where: { publicId: sid },
      include: { project: { select: { publicId: true, workspaceId: true } } },
    });
    if (!link) throw new AppException('NOT_FOUND', '공유 링크를 찾을 수 없어요.');
    await this.access.requireProject(userId, link.project.publicId, 'EDIT');
    await this.prisma.$transaction(async (tx) => {
      // [잠금 순서: 워크스페이스 행 → 프로젝트 행 → 공유 링크 행]  (access.service.ts lockWorkspaceShared)
      // 아래 활동 기록 INSERT는 외래 키 확인으로 프로젝트 행에 공유 잠금을 건다. 링크 행을 먼저 바꾸면
      // "링크 → 프로젝트" 순서가 된다. 그런데 광고주의 수정 요청(delivery.service.ts decide)은 프로젝트 행을 바꾼 뒤
      // (DELIVERED → PRODUCTION) 그 회차의 링크 행을 잠가 취소하므로 "프로젝트 → 링크" 순서다.
      // 둘이 같은 링크에 동시에 오면 서로를 기다려 DB가 한쪽을 교착으로 취소한다.
      // 그래서 링크 행을 바꾸기 전에 워크스페이스 행, 프로젝트 행을 공유 잠금으로 먼저 잡아 같은 순서로 맞춘다.
      // 공유 잠금이라 같은 프로젝트의 다른 링크 취소끼리는 서로 기다리지 않는다.
      // 수정 요청이 먼저면 여기서 기다렸다가 이미 취소된 링크를 보고(count 0) 조용히 끝나고,
      // 이쪽이 먼저면 수정 요청이 이 링크를 이미 취소된 것으로 보고 건너뛴다 (share-link-cleanup.service.ts).
      await this.access.lockWorkspaceShared(tx, link.project.workspaceId);
      await tx.$queryRaw`SELECT id FROM projects WHERE id = ${link.projectId} FOR SHARE`;
      const { count } = await tx.shareLink.updateMany({
        where: { id: link.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (count === 0) return;
      await this.activity.record(tx, {
        workspaceId: link.project.workspaceId,
        projectId: link.projectId,
        actorId: userId,
        action: 'share_link.revoked',
        targetType: 'share_link',
        targetId: link.id,
        payload: { shareLinkId: link.publicId },
      });
    });
  }

  // ---------- 공개 (로그인 불필요) ----------

  /**
   * 공유 링크 열람.
   * @param accessToken 비밀번호가 있는 링크면 unlock이 준 열람 토큰 (X-Share-Access 헤더)
   * 실패: 404 (없음·취소·만료·공유할 수 없는 상태·삭제된 프로젝트 모두 같은 응답),
   *       403 SHARE_PASSWORD_REQUIRED (비밀번호가 있는데 열람 토큰이 없거나 만료됨)
   */
  async open(token: string, accessToken?: string): Promise<SharedView> {
    await this.settings.assertShareLinksOpen(); // 관리자 '긴급 설정'으로 멈춘 동안
    const link = await this.prisma.shareLink.findFirst({
      where: openableLink(token, new Date()),
      // LINK_INCLUDE를 펼치지 않는다: 그 안의 delivery·draftVersion은 아래에서 다시 정하고, 남는 createdBy(작성자 행 JOIN)는
      // 열람 응답(SharedView)에 쓰지 않는다. 로그인 없이 자주 불리는 공개 API라 필요한 관계만 읽는다
      include: {
        project: { include: { workspace: true } },
        delivery: {
          include: { files: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' } } },
        },
        draftVersion: {
          include: {
            draft: true,
            images: { where: { deletedAt: null }, orderBy: { sortOrder: 'asc' } },
            approval: { select: { imageIndex: true } },
          },
        },
      },
    });
    if (!link) throw linkNotFound();
    if (
      link.passwordHash &&
      !verifyShareAccess(
        this.accessSecret,
        { publicId: link.publicId, passwordHash: link.passwordHash },
        accessToken,
      )
    ) {
      // 이 응답은 토큰(링크)을 가진 사람만 받는다. 비밀번호가 있다는 사실은 입력 창을 띄우려면 알려야 한다
      throw new AppException(
        'SHARE_PASSWORD_REQUIRED',
        '이 링크는 비밀번호를 넣어야 볼 수 있어요.',
      );
    }

    // 열람 수·마지막 열람 시각 (제작자 팀이 "광고주 쪽에서 봤는지" 확인하는 용도)
    await this.prisma.shareLink.update({
      where: { id: link.id },
      data: { viewCount: { increment: 1 }, lastViewedAt: new Date() },
    });

    const fileRows = link.delivery?.files ?? link.draftVersion?.images ?? [];
    const signed = fileRows.map((f) => ({
      f,
      original: this.files.signedUrl(f.publicId, 'original'),
    }));
    const files: SharedFile[] = signed.map(({ f, original }) => ({
      id: f.publicId,
      name: f.originalName,
      mimeType: f.mimeType,
      sizeBytes: Number(f.sizeBytes),
      width: f.width,
      height: f.height,
      url: original.url,
      // 썸네일이 실제로 있는 파일만 (아주 큰 이미지는 없어서 URL을 주면 404로 깨진다. file.model.ts hasThumbnail)
      thumbnailUrl: hasThumbnail(f) ? this.files.signedUrl(f.publicId, 'thumbnail').url : null,
      // 크게 보기 창용 (긴 변 1600px). 크게 보기용을 못 만드는 형식은 원본 URL 그대로 (원본 수 MB를 받느라 느렸다)
      previewUrl: hasThumbnail(f) ? this.files.signedUrl(f.publicId, 'preview').url : original.url,
    }));
    const target = shareTarget(link);
    // 승인할 때 고른 이미지를 대표 이미지로 (공유 링크는 승인된 버전만 만들 수 있다)
    const coverIndex = link.draftVersion?.approval?.imageIndex ?? null;
    const cover =
      coverIndex === null
        ? undefined
        : link.draftVersion?.images.find((f) => f.sortOrder === coverIndex);
    return {
      type: target.type,
      title: target.title,
      note: link.delivery?.note ?? null,
      project: { title: link.project.title, workspaceName: link.project.workspace.name },
      files,
      coverFileId: cover?.publicId ?? null,
      // 납품 회차의 파일 전체 ZIP (파일 URL과 같은 10분 서명). 시안은 이미지가 몇 장뿐이라 개별 URL로 충분하다
      archiveUrl:
        link.delivery && link.delivery.files.length > 0
          ? this.files.signedArchiveUrl(link.delivery.publicId).url
          : null,
      expiresAt: link.expiresAt.toISOString(),
      // 같은 요청에서 만든 URL이라 만료 시각이 모두 같다 (파일이 없으면 링크 만료 시각)
      urlsExpireAt: signed[0]?.original.expiresAt ?? link.expiresAt.toISOString(),
    };
  }

  /**
   * 비밀번호 확인 → 30분짜리 열람 토큰. (비밀번호가 없는 링크도 토큰을 준다: 프론트가 따로 구분하지 않아도 되게)
   * 실패: 404 (open과 같은 기준), 400 INVALID_PASSWORD (틀림), 429 TOO_MANY_REQUESTS (이 링크에서 너무 많이 틀림)
   */
  async unlock(token: string, password: string): Promise<ShareAccessGrant> {
    await this.settings.assertShareLinksOpen();
    const link = await this.prisma.shareLink.findFirst({
      where: openableLink(token, new Date()),
      select: { id: true, publicId: true, passwordHash: true },
    });
    if (!link) {
      // 링크가 있을 때와 같은 시간이 걸리도록 가짜 해시로 같은 검증을 한 번 한다
      await verifyPassword(null, password);
      throw linkNotFound();
    }
    // 막혀 있으면 비밀번호를 확인하지 않는다 (맞는 비밀번호여도). 확인하면 제한이 의미가 없다.
    // 확인과 동시에 이 시도를 실패 1회로 먼저 기록한다 (규칙은 unlock-lockout.ts). argon2 검증을 기다리는 동안 같은 링크로
    // 들어온 다른 요청도 진행 중인 시도를 센 횟수를 보게 되어, 동시에 보내도 막기 전까지 10번을 넘게 검증하지 않는다.
    // 틀리면 이미 센 것이라 따로 기록하지 않고, 맞으면 아래에서 이 시도 1회만 뺀다(다른 사람의 실패 기록은 그대로).
    // 이 시도가 10번째로 세어져 막힘을 만들었는데 맞혔다면 그 막힘도 함께 거둔다 (finishUnlockAttempt).
    const retryAfterMs = await this.startUnlockAttempt(link.id);
    if (retryAfterMs > 0) {
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
      const wait =
        retryAfterMs > 60 * 60_000
          ? `${Math.ceil(retryAfterMs / (60 * 60_000))}시간`
          : `${Math.ceil(retryAfterMs / 60_000)}분`;
      throw new AppException(
        'TOO_MANY_REQUESTS',
        `비밀번호를 너무 많이 틀렸어요. ${wait} 뒤에 다시 해 주세요.`,
        [{ retryAfterSeconds }],
      );
    }
    const passwordHash = link.passwordHash ?? '';
    let ok = true;
    try {
      if (link.passwordHash) {
        ok = await verifyPassword(link.passwordHash, password);
      } else {
        // 비밀번호가 없는 링크도 가짜 해시로 같은 연산을 거친다 (verifyPassword(null)은 항상 false라 결과는 쓰지 않는다)
        await verifyPassword(null, password);
      }
    } catch (e) {
      // 검증 자체가 서버 쪽 오류로 끝났다 → 틀린 시도가 아니므로 미리 센 1회를 되돌리고 원래 오류(500)를 그대로 던진다
      await this.finishUnlockAttempt(link.id);
      throw e;
    }
    if (!ok) {
      // 실패 1회는 startUnlockAttempt에서 이미 기록했다
      throw new AppException('INVALID_PASSWORD', '비밀번호가 맞지 않아요.');
    }
    // 맞힌 시도는 실패가 아니므로 미리 센 1회를 뺀다. 정당한 열람자가 여러 번 열람 토큰을 받아도 횟수가 쌓이지 않는다.
    // 9번 틀린 링크에서 맞힌 경우처럼 이 시도가 세어지며 막힘을 만들었다면 그 막힘도 거둬,
    // 다음 사람이 맞는 비밀번호로 바로 열 수 있게 한다.
    await this.finishUnlockAttempt(link.id);
    return signShareAccess(this.accessSecret, { publicId: link.publicId, passwordHash });
  }

  // ---------- 내부 함수 ----------

  /**
   * 실패가 아닌 결과로 끝난 확인 하나를 정리한다 (맞힌 시도, 서버 오류로 끝난 시도. unlock-lockout.ts finishUnlockAttempt).
   * startUnlockAttempt가 미리 센 1회를 빼고, 빼고 난 횟수가 10의 배수가 아니면 걸려 있는 막힘을 거둔다.
   *
   * [막힘을 거둬도 되는 이유]
   *   막힌 동안에는 새 시도가 시작되지 않으므로, 막혀 있는 링크의 횟수는 막을 때 닿은 10의 배수 그대로다.
   *   거기서 이 시도를 빼면 "10번에 닿았다"는 막힘의 근거가 사라진다. 이 시도와 함께 세어진 다른 시도들(아직 검증 중인 것 포함)은
   *   횟수에 그대로 남아 있으므로, 다음에 시작하는 시도가 다시 10에 닿으면 곧바로 다시 막힌다. 그래서 거둬도
   *   "막기 전까지 검증까지 가는 틀린 시도는 10개를 넘지 않는다"는 보장은 그대로다.
   *   반대로 다른 사람들의 틀린 시도가 10번에 닿아 막힌 뒤에 온 맞는 비밀번호는 시작부터 429라 여기까지 오지 않으므로,
   *   그 막힘은 거두지 않는다.
   *
   * [링크 행을 잠그고 읽은 뒤 바꾸는 이유]
   *   "1회를 빼고, 뺀 값을 보고 막힘을 거둘지 정하기"가 한 번에 이뤄져야 한다. 잠그지 않고 읽으면 그 사이 다른 시도가
   *   시작해 횟수가 다시 10에 닿고 새 막힘을 정했는데, 그 막힘을 옛 값으로 판단해 지울 수 있다.
   *   startUnlockAttempt와 같은 행 잠금이라 같은 링크의 시작·정리가 모두 차례로 처리된다.
   *   이 트랜잭션도 링크 행 하나만 잠그고 바로 끝난다.
   */
  private async finishUnlockAttempt(linkId: bigint): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<
        { unlock_failures: number; unlock_blocked_until: Date | null }[]
      >`SELECT unlock_failures, unlock_blocked_until FROM share_links WHERE id = ${linkId} FOR UPDATE`;
      if (!row) return; // 그 사이 링크가 삭제됨 (프로젝트 삭제 등) → 정리할 횟수가 없다
      const next = finishUnlockAttempt(
        { failures: Number(row.unlock_failures), blockedUntil: row.unlock_blocked_until },
        new Date(),
      );
      await tx.shareLink.update({
        where: { id: linkId },
        data: { unlockFailures: next.failures, unlockBlockedUntil: next.blockedUntil },
      });
    });
  }

  /**
   * 비밀번호 확인 하나를 시작한다 (unlock-lockout.ts 규칙). 막혀 있으면 풀릴 때까지 남은 시간(ms), 아니면 0.
   * 링크 행을 잠그고 읽은 뒤 바꾸므로, 같은 링크로 동시에 들어온 요청·여러 서버의 요청도 차례로 센다.
   * 이 트랜잭션은 링크 행 하나만 잠그고 바로 끝난다 (argon2 검증은 트랜잭션 밖에서 한다).
   */
  private async startUnlockAttempt(linkId: bigint): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<
        { unlock_failures: number; unlock_blocked_until: Date | null }[]
      >`SELECT unlock_failures, unlock_blocked_until FROM share_links WHERE id = ${linkId} FOR UPDATE`;
      if (!row) throw linkNotFound(); // 방금 찾은 링크가 그 사이 삭제됨 (프로젝트 삭제 등)
      const r = startUnlockAttempt(
        { failures: Number(row.unlock_failures), blockedUntil: row.unlock_blocked_until },
        new Date(),
      );
      if ('blockedForMs' in r) return r.blockedForMs;
      await tx.shareLink.update({
        where: { id: linkId },
        data: { unlockFailures: r.next.failures, unlockBlockedUntil: r.next.blockedUntil },
      });
      return 0;
    });
  }

  /**
   * @param recheck 링크를 만드는 트랜잭션 안에서 대상 상태를 다시 확인할 때 (납품 회차: 행 잠금 후 확인)
   */
  private async create(
    userId: bigint,
    project: { id: bigint; workspaceId: bigint },
    target: { deliveryId: bigint } | { draftVersionId: bigint },
    dto: CreateShareLinkDto,
    recheck?: (tx: Db) => Promise<void>,
  ): Promise<CreatedShareLink> {
    await this.settings.assertShareLinksOpen(); // 멈춘 동안은 새 링크도 만들지 않는다
    const token = randomToken();
    // 해시는 트랜잭션 밖에서 만든다 (argon2는 일부러 느린 연산이라 잠금을 쥔 채 기다리지 않게)
    const passwordHash = dto.password ? await hashPassword(dto.password) : null;
    const link = await this.prisma.$transaction(async (tx) => {
      if (recheck) await recheck(tx);
      // [잠금 순서: (회차 행 →) 워크스페이스 행 → 프로젝트 행]  (access.service.ts lockWorkspaceShared, revoke와 같은 순서)
      // 아래 share_links INSERT는 외래 키 확인으로 프로젝트 행에, 이어지는 활동 기록 INSERT는 워크스페이스 행에 공유 잠금을 건다.
      // 그대로 두면 "프로젝트 → 워크스페이스" 순서가 되어, 워크스페이스 행을 먼저 잡고 프로젝트 행을 잠그는 요청
      // (시안 생성, 브리프 저장, 납품·수정 요청 등)과 같은 프로젝트에서 겹치면 서로를 기다려 DB가 한쪽을 교착으로 취소한다(500).
      // 납품 회차 링크는 위 recheck가 회차 행을 먼저 잠그므로 납품·수정 요청과 같은 "회차 → 워크스페이스 → 프로젝트" 순서다
      // 삭제 여부도 잠근 뒤 확인한다(lockLiveWorkspaceShared). 앞의 requireProject 확인 뒤 워크스페이스 삭제가 먼저 커밋됐다면
      // 여기서 404로 끝나, 삭제된 워크스페이스에 아무도 정리하지 않는 행·파일이 새로 생기지 않는다
      await this.access.lockLiveWorkspaceShared(tx, project.workspaceId, projectNotFound);
      const created = await tx.shareLink.create({
        data: {
          publicId: newPublicId(),
          projectId: project.id,
          ...target,
          tokenHash: sha256(token), // 원문은 저장하지 않는다
          passwordHash,
          // 생략·null 모두 기본 기간으로 (null을 그대로 곱하면 0이 되어 만들자마자 만료된다)
          expiresAt: new Date(Date.now() + (dto.expiresInDays ?? DEFAULT_SHARE_DAYS) * DAY_MS),
          createdById: userId,
        },
        include: LINK_INCLUDE,
      });
      await this.activity.record(tx, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        actorId: userId,
        action: 'share_link.created',
        targetType: 'share_link',
        targetId: created.id,
        payload: {
          shareLinkId: created.publicId,
          target: shareTarget(created),
          hasPassword: passwordHash !== null,
        },
      });
      return created;
    });
    return {
      ...toShareLinkView(link),
      url: webUrl(this.config.get('APP_WEB_URL', { infer: true }), `/shared/${token}`),
      token,
    };
  }
}
