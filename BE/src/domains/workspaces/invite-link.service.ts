// 작업실 초대 링크 (디스코드의 서버 초대 링크). 규칙: ban.ts, 응답 모양: workspace.model.ts
//
// [이메일·UID 초대와 무엇이 다른가]
//   이메일·UID 초대(invitations/invitation.service.ts)는 받는 사람이 정해진 1회용이다. 초대 링크는 코드만 알면 로그인한 누구나 쓸 수 있고,
//   여러 번 쓸 수 있다 (maxUses, 비우면 제한 없음). 그래서 링크로 들어온 사람은 늘 MEMBER다: 링크가 새도 관리자가 생기지 않게.
//   MANAGER로 맞으려면 들어온 뒤 역할을 바꾸거나, 사람이 정해진 이메일·UID 초대를 쓴다.
//
// [만들기·취소 권한] MANAGER 이상 (이메일 초대 발송과 같다). 취소된 링크는 지우지 않고 revoked_at을 남겨 목록에 "취소됨"으로 보인다
//   (누가 어떤 링크로 들어왔는지 활동 기록이 가리키는 링크가 남도록).
//
// [미리보기는 로그인 없이] 받은 사람이 아직 로그인 전이어도 "어느 작업실로 가는 링크인지"를 보고 로그인하게 한다.
//   작업실 이름·아이콘·인원 수만 보이고, 쓸 수 없는 링크도 200으로 이유(reason)만 준다 (이유마다 다른 화면을 보이려고).
//   코드는 base64url 12글자(72비트)라 맞혀서 찾아낼 수 없다.
//
// [들어오기] 트랜잭션 잠금 순서: 작업실 행(공유) → 들어오는 사람의 사용자 행(배타) → 링크 행(배타).
//   작업실·사용자 행 순서는 이메일 초대 수락(acceptInTx)과 같아 서로 엇갈리지 않는다. 링크 행을 잠근 뒤 uses를 다시 읽어
//   동시에 여러 사람이 들어와도 maxUses를 넘지 않는다.
//   - 이미 멤버면 아무것도 바꾸지 않고 같은 응답 (횟수도 쓰지 않는다. 링크를 두 번 눌러도 실패로 보이지 않게)
//   - 차단된 사람은 403 BANNED_FROM_WORKSPACE (ban.ts)
//   - 이 작업실 프로젝트의 광고주는 409 ALREADY_MEMBER (멤버와 광고주는 겹치지 않는다, invitation.service.ts 상단과 같은 규칙)
//   - 기록: member.joined (targetType member, payload { userId, name, role, linkId }) — 그 기록으로 관리자에게 알림이 간다
// [요금제 인원 한도] 지금 요금제에는 작업실 인원 한도가 없어 확인하지 않는다 (이메일 초대 수락도 같다). 생기면 여기와 acceptInTx에 함께 넣는다
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthUser } from '../../core/common/types/auth-user';
import { newPublicId, randomToken } from '../../core/common/utils/crypto';
import { webUrl } from '../../core/common/utils/web-url';
import { Env } from '../../core/config/env.validation';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { AccessService } from './access.service';
import { assertNotBanned, inviteLinkGoneReason } from './ban';
import { iconDataUrl } from './workspace-icon';
import { InviteLinkPreview, InviteLinkView } from './workspace.model';
import { CreateInviteLinkDto } from './workspace.schema';

/** 작업실 하나에 살아 있는(취소되지 않은) 링크 수 상한. 목록이 끝없이 쌓이지 않게 */
export const INVITE_LINK_MAX = 50;

const CREATOR = { select: { publicId: true, name: true, nickname: true } } as const;

@Injectable()
export class InviteLinkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly activity: ActivityLogService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** 링크 만들기 [권한] MANAGER. 실패: 400 VALIDATION_FAILED (기한이 지난 시각, 살아 있는 링크 50개) */
  async create(userId: bigint, wid: string, dto: CreateInviteLinkDto): Promise<InviteLinkView> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    if (expiresAt && expiresAt <= new Date())
      throw new AppException('VALIDATION_FAILED', '기한은 지금보다 뒤여야 해요.');
    const link = await this.prisma.$transaction(async (tx) => {
      // 작업실 행을 잠가 삭제와 순서를 정하고, 상한을 한 번에 하나씩 센다
      const [ws] = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
        SELECT deleted_at FROM workspaces WHERE id = ${me.workspaceId} FOR UPDATE`;
      if (!ws || ws.deleted_at) throw new AppException('NOT_FOUND', '작업실을 찾을 수 없어요.');
      const live = await tx.workspaceInviteLink.count({
        where: { workspaceId: me.workspaceId, revokedAt: null },
      });
      if (live >= INVITE_LINK_MAX)
        throw new AppException(
          'VALIDATION_FAILED',
          `초대 링크는 ${INVITE_LINK_MAX}개까지 둘 수 있어요. 안 쓰는 링크를 취소해 주세요.`,
        );
      const created = await tx.workspaceInviteLink.create({
        data: {
          publicId: newPublicId(),
          workspaceId: me.workspaceId,
          code: randomToken(9), // 9바이트 → base64url 12글자
          createdById: userId,
          expiresAt,
          maxUses: dto.maxUses ?? null,
        },
        include: { createdBy: CREATOR },
      });
      await this.activity.record(tx, {
        workspaceId: me.workspaceId,
        actorId: userId,
        action: 'invite_link.created',
        targetType: 'invite_link',
        targetId: created.id,
        payload: { linkId: created.publicId, expiresAt, maxUses: created.maxUses },
      });
      return created;
    });
    return this.view(link);
  }

  /** 링크 목록 (최근 순, 취소·만료 포함) [권한] MANAGER */
  async list(userId: bigint, wid: string): Promise<InviteLinkView[]> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    const links = await this.prisma.workspaceInviteLink.findMany({
      where: { workspaceId: me.workspaceId },
      orderBy: { createdAt: 'desc' },
      include: { createdBy: CREATOR },
    });
    return links.map((l) => this.view(l));
  }

  /** 링크 취소 [권한] MANAGER. 이미 취소된 링크도 204 (두 번 눌러도 실패로 보이지 않게). 없으면 404 */
  async revoke(userId: bigint, wid: string, lid: string): Promise<void> {
    const me = await this.access.requireWorkspaceRole(userId, wid, 'MANAGER');
    await this.prisma.$transaction(async (tx) => {
      const link = await tx.workspaceInviteLink.findFirst({
        where: { publicId: lid, workspaceId: me.workspaceId },
        select: { id: true, revokedAt: true },
      });
      if (!link) throw new AppException('NOT_FOUND', '초대 링크를 찾을 수 없어요.');
      if (link.revokedAt) return;
      await tx.workspaceInviteLink.update({
        where: { id: link.id },
        data: { revokedAt: new Date() },
      });
      await this.activity.record(tx, {
        workspaceId: me.workspaceId,
        actorId: userId,
        action: 'invite_link.revoked',
        targetType: 'invite_link',
        targetId: link.id,
        payload: { linkId: lid },
      });
    });
  }

  /** 미리보기 (로그인 없이). 쓸 수 없어도 200 + reason */
  async preview(code: string): Promise<InviteLinkPreview> {
    const link = await this.prisma.workspaceInviteLink.findUnique({
      where: { code },
      include: {
        workspace: { select: { publicId: true, name: true, icon: true, deletedAt: true } },
      },
    });
    if (!link || link.workspace.deletedAt)
      return { valid: false, reason: 'not_found', workspace: null };
    const reason = inviteLinkGoneReason(link, new Date());
    // 쓸 수 없는 링크는 작업실도 보이지 않는다 (취소한 링크로 작업실 이름을 계속 알아내지 못하게)
    if (reason) return { valid: false, reason, workspace: null };
    const memberCount = await this.prisma.workspaceMember.count({
      where: { workspaceId: link.workspaceId },
    });
    return {
      valid: true,
      reason: null,
      workspace: {
        id: link.workspace.publicId,
        name: link.workspace.name,
        icon: iconDataUrl(link.workspace.icon),
        memberCount,
      },
    };
  }

  /**
   * 링크로 들어오기 [권한] 로그인. 성공 200: { workspaceId, alreadyMember }
   * 실패: 400 INVALID_INVITE_LINK (details[0].reason), 403 BANNED_FROM_WORKSPACE, 409 ALREADY_MEMBER (이 작업실의 광고주)
   */
  async join(
    user: AuthUser,
    code: string,
  ): Promise<{ workspaceId: string; alreadyMember: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.workspaceInviteLink.findUnique({
        where: { code },
        select: {
          id: true,
          publicId: true,
          workspaceId: true,
          workspace: { select: { publicId: true } },
        },
      });
      if (!found) throw gone('not_found');
      // 잠금 순서: 작업실 행(공유) → 사용자 행(배타) → 링크 행(배타). 파일 상단 [들어오기]
      await this.access.lockWorkspaceShared(tx, found.workspaceId);
      await this.access.assertActiveUser(tx, user.id, { forUpdate: true });
      const [link] = await tx.$queryRaw<
        {
          revoked_at: Date | null;
          expires_at: Date | null;
          max_uses: number | null;
          uses: number;
        }[]
      >`SELECT revoked_at, expires_at, max_uses, uses FROM workspace_invite_links WHERE id = ${found.id} FOR UPDATE`;
      const ws = await tx.workspace.findUnique({
        where: { id: found.workspaceId },
        select: { deletedAt: true },
      });
      if (!link || !ws || ws.deletedAt) throw gone('not_found');
      const workspaceId = found.workspace.publicId;

      // 이미 멤버면 기한·횟수와 관계없이 그대로 (같은 링크를 다시 눌러도 그 작업실로 가면 된다)
      const member = await tx.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId: found.workspaceId, userId: user.id } },
        select: { id: true },
      });
      if (member) return { workspaceId, alreadyMember: true };

      const reason = inviteLinkGoneReason(
        {
          revokedAt: link.revoked_at,
          expiresAt: link.expires_at,
          maxUses: link.max_uses === null ? null : Number(link.max_uses),
          uses: Number(link.uses),
        },
        new Date(),
      );
      if (reason) throw gone(reason);
      await assertNotBanned(tx, found.workspaceId, user.id);
      const asClient = await tx.projectMember.findFirst({
        where: { userId: user.id, role: 'CLIENT', project: { workspaceId: found.workspaceId } },
        select: { id: true },
      });
      if (asClient)
        throw new AppException(
          'ALREADY_MEMBER',
          '이 작업실 프로젝트에 광고주로 참여 중이라 멤버로 들어갈 수 없어요.',
        );

      await tx.workspaceMember.create({
        data: { workspaceId: found.workspaceId, userId: user.id, role: 'MEMBER' },
      });
      await tx.workspaceInviteLink.update({
        where: { id: found.id },
        data: { uses: { increment: 1 } },
      });
      const me = await tx.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { publicId: true, name: true },
      });
      await this.activity.record(tx, {
        workspaceId: found.workspaceId,
        actorId: user.id,
        action: 'member.joined',
        targetType: 'member',
        targetId: user.id,
        payload: { userId: me.publicId, name: me.name, role: 'MEMBER', linkId: found.publicId },
      });
      return { workspaceId, alreadyMember: false };
    });
  }

  private view(l: {
    publicId: string;
    code: string;
    expiresAt: Date | null;
    maxUses: number | null;
    uses: number;
    revokedAt: Date | null;
    createdAt: Date;
    createdBy: { publicId: string; name: string; nickname: string | null };
  }): InviteLinkView {
    const reason = inviteLinkGoneReason(l, new Date());
    return {
      id: l.publicId,
      code: l.code,
      url: webUrl(this.config.get('APP_WEB_URL', { infer: true }), `/invite/${l.code}`),
      expiresAt: l.expiresAt,
      maxUses: l.maxUses,
      uses: l.uses,
      valid: reason === null,
      reason,
      createdBy: { id: l.createdBy.publicId, name: l.createdBy.nickname ?? l.createdBy.name },
      createdAt: l.createdAt,
    };
  }
}

const gone = (reason: 'not_found' | 'revoked' | 'expired' | 'used_up') =>
  new AppException('INVALID_INVITE_LINK', '쓸 수 없는 초대 링크예요.', [{ reason }]);
