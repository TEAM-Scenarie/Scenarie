// 내 정보(/me) 조회·수정, 비밀번호 변경·설정, 이메일 주소 변경 요청, 소셜 계정 연결 해제, 탈퇴 로직. (기능 명세 A-7)
//
// 모든 함수는 userId(로그인 사용자의 내부 PK)를 받는다.
// 이 값은 JwtAuthGuard가 검증한 토큰에서 나온 것이라, 여기서 "본인이 맞는지"를 다시 확인할 필요가 없다.
//
// [계정 소유를 다시 확인하는 작업]
//   로그인된 채로 자리를 비운 사이 다른 사람이 계정을 가져가지 못하도록, 로그인 수단·아이디를 바꾸는 작업은 한 번 더 확인한다.
//     비밀번호가 있는 계정 : 현재 비밀번호 (비밀번호 변경, 이메일 변경, 로그인 중 구글 연결)
//     비밀번호가 없는 계정 : 최근 로그인 — 지금 세션이 RECENT_LOGIN_WINDOW_MS(10분) 안에 로그인한 세션인지
//                         (비밀번호 설정, 이메일 변경, 로그인 중 구글 연결)
//                         확인할 비밀번호가 없으므로, 방금 구글로 다시 로그인했다는 사실을 본인 확인으로 쓴다.
//   회원 탈퇴도 같은 확인을 거친다 (withdraw). 탈퇴는 비밀번호·소셜 연결을 지우고 이메일을 바꾸므로 로그인 수단·아이디를
//   모두 없애는 작업이고, 되돌릴 수 없다. 비밀번호 변경보다 결과가 큰 작업이 Access Token만으로 되면 안 된다.
//   구글 연결도 여기에 들어가는 이유: 연결된 구글 계정은 그 뒤로 언제든 새 로그인 세션을 만들 수 있는 로그인 수단이고,
//   비밀번호를 바꿔도 지워지지 않는다. Access Token만으로 연결할 수 있으면 토큰 수명(15분)이 끝난 뒤에도 쓸 수 있는
//   로그인 수단이 생기므로, 비밀번호 설정·이메일 변경과 같은 확인을 거친다. (confirmOwner)
//
// [로그인 수단이 바뀌면 진행 중인 이메일 변경 요청을 취소한다]
//   비밀번호 변경·설정(그리고 재설정, 기기 로그아웃)은 "계정을 다시 정리하는" 동작이다.
//   그 전에 만들어진 이메일 변경 확인 링크가 살아 있으면, 정리 뒤에도 그 링크로 로그인 아이디가 바뀔 수 있다.
//   그래서 같은 트랜잭션에서 쓰지 않은 이메일 변경 링크를 무효로 한다 (auth.service.ts의 cancelEmailChange).
//   새 주소로 바꾸려면 정리한 뒤에 다시 요청하면 된다.
//   비밀번호 변경·설정은 그 전에 받은 비밀번호 재설정 링크도 함께 무효로 한다 (auth.service.ts의 cancelLinksOnPasswordChange).
//   재설정 링크는 현재 비밀번호 없이 비밀번호를 다시 정할 수 있는 수단이라, 남겨 두면 바꾼 비밀번호가 그 링크로 다시 덮어써진다.
//   다시 재설정해야 하면 비밀번호 찾기로 새 링크를 받으면 된다. (어느 링크를 언제 무효로 하는지는 그 함수 주석의 표)
import { Injectable } from '@nestjs/common';
import { AuthProviderType, Prisma } from '../../generated/prisma/client';
import { AuthUser } from '../../core/common/types/auth-user';
import { MUTED_PROJECTS_MAX, readPreferences, UserPreferences } from './preferences';
import { parseContacts } from './profile';
import { iconDataUrl, makeIcon } from '../workspaces/workspace-icon';
import { hashPassword, verifyPassword } from '../../core/common/utils/password';
import { withdrawnEmail } from '../../core/common/utils/reserved-email';
import { AppException } from '../../core/errors';
import { PrismaService } from '../../core/infra/prisma/prisma.service';
import {
  LinkedProvider,
  MyProfile,
  toLinkedProvider,
  toMyProfile,
  toUserCard,
  User,
  UserCard,
} from './user.model';
import { findableUserWhere } from './uid';
import {
  ChangeEmailDto,
  ChangePasswordDto,
  SetPasswordDto,
  UpdateMeDto,
  UpdatePreferencesDto,
  WithdrawDto,
} from './user.schema';
import { AuthResult, AuthService } from '../auth/auth.service';
import { LoginAttemptService } from '../auth/login-attempt.service';
import { ClientInfo, SESSION_TX_OPTIONS, TokenService } from '../auth/token.service';
import { isRetryableTxError } from '../../core/common/utils/retryable-tx';
import { InvitationCleanupService } from '../invitations/invitation-cleanup.service';
import { ActivityLogService } from '../activities/activity-log.service';
import { RecentPasswordChanges } from './recent-password-change';
import { NotificationService } from '../notifications/notification.service';
import { piiIndex, sealPii } from '../../core/common/utils/pii';

// 탈퇴한 계정에 남기는 표시용 이름 (작성한 브리프·파일 등에 작성자로 계속 보이기 때문)
const WITHDRAWN_NAME = '탈퇴한 사용자';

// 받는 사람 이메일을 payload.email로 남기는 초대 활동 (탈퇴하면 그 이메일을 익명화한다, anonymizeInvitationEmails)
const INVITATION_ACTIONS_WITH_EMAIL = [
  'invitation.created',
  'invitation.accepted',
  'invitation.declined',
  'invitation.revoked',
];

// 탈퇴 활동 기록(member.withdrawn·project.assignee_removed)의 actor·대상. name은 탈퇴 표시 이름(WITHDRAWN_NAME)
type WithdrawnActor = { userId: bigint; publicId: string; name: string };

// 탈퇴 처리 중 "내가 OWNER인 워크스페이스" 목록이 바뀌었을 때 처음부터 다시 하는 최대 횟수 (withdraw 참고)
const WITHDRAW_MAX_ATTEMPTS = 3;

// "최근 로그인"으로 인정하는 시간: 지금 세션이 10분 안에 시작됐으면 본인 확인을 마친 것으로 본다 (파일 상단 주석)
const RECENT_LOGIN_WINDOW_MS = 10 * 60 * 1000;

@Injectable()
export class UserService {
  // 방금 비밀번호를 바꾼 세션 기록 (같은 세션의 반복 요청을 로그아웃과 구분, recent-password-change.ts)
  private readonly passwordChanges = new RecentPasswordChanges();

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly tokens: TokenService,
    private readonly attempts: LoginAttemptService,
    private readonly invitationCleanup: InvitationCleanupService,
    private readonly activity: ActivityLogService,
    private readonly notifications: NotificationService,
  ) {}

  /**
   * UID로 사람 찾기 (GET /users/by-uid/:uid). 초대하기 전에 "이 사람이 맞는지" 이름·사진으로 확인하는 용도다.
   * 실패: 404 USER_NOT_FOUND (없음, 탈퇴·정지, 이메일 미인증 — uid.ts findableUserWhere).
   *   이유를 나누지 않는다: 나누면 "이 UID는 탈퇴한 계정"처럼 찾을 수 없는 사람에 대한 정보가 새어 나간다.
   * 모든 UID를 차례로 넣어 보는 것은 경로의 요청 횟수 제한으로 늦춘다 (users.controller.ts UID_LOOKUP_LIMIT)
   */
  async findByUid(uid: string): Promise<UserCard> {
    const user = await this.prisma.user.findFirst({
      where: findableUserWhere(uid),
      select: { publicId: true, uid: true, name: true, nickname: true, avatar: true },
    });
    if (!user) throw new AppException('USER_NOT_FOUND', '해당 UID의 사용자를 찾을 수 없어요.');
    return toUserCard(user);
  }

  /** 내 정보 + 소속 워크스페이스·역할 (삭제된 워크스페이스는 제외) */
  async getMe(userId: bigint): Promise<MyProfile> {
    // include: 관계 테이블(workspace_members → workspaces)을 JOIN해서 한 번에 가져온다
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      // 사진 칸은 기본으로 빼 두었다(prisma.service.ts omit). 내 정보는 내 사진·배너·작업실 아이콘을 내보내므로 여기서만 다시 읽는다
      omit: { avatar: false, banner: false },
      include: {
        workspaceMembers: {
          where: { workspace: { deletedAt: null } },
          include: { workspace: { omit: { icon: false } } },
          orderBy: { createdAt: 'asc' }, // 먼저 가입한 워크스페이스부터
        },
      },
    });
    return toMyProfile(
      user,
      user.workspaceMembers.map((m) => ({
        id: m.workspace.publicId,
        name: m.workspace.name,
        businessType: m.workspace.businessType,
        role: m.role,
        nickname: m.nickname,
        icon: iconDataUrl(m.workspace.icon),
      })),
    );
  }

  /**
   * 이름·전화번호 수정. 보내지 않은 필드(undefined)는 Prisma가 무시하므로 그대로 유지된다.
   * 앞뒤 공백은 검증 전에 DTO(user.schema.ts)에서 이미 제거됐다.
   * 실패: 401 UNAUTHORIZED (처리하는 사이 탈퇴·정지된 계정)
   *
   * [활성 계정일 때만 바꾸는 이유]
   *   로그인 확인(JwtAuthGuard)은 이 UPDATE보다 먼저 끝난다. 같은 계정의 탈퇴가 사용자 행을 잡고 있으면 UPDATE는 그 커밋을
   *   기다렸다가 실행되는데, 조건 없이 바꾸면 탈퇴가 지운 이름·전화번호가 다시 저장된다(작성자 이름으로 다른 사람에게 보임).
   *   UPDATE의 조건은 잠금을 기다린 뒤 최신 값으로 다시 확인되므로, 조건에 "탈퇴 안 함·ACTIVE"를 넣어 탈퇴 뒤에는 바꾸지 않는다.
   *   401은 탈퇴한 계정의 다른 요청이 JwtAuthGuard에서 받는 응답과 같다.
   *
   * [바꿀 필드가 없으면 갱신하지 않는다]
   *   name·phone이 모두 선택이라 빈 본문 {}도 검증을 통과한다. 이때 data가 비어 있으면 Prisma updateMany는 쿼리를 보내지 않고
   *   count 0을 돌려주므로, 위 조건부 갱신을 그대로 타면 정상 계정도 "탈퇴·정지"로 보고 401을 받는다.
   *   (프론트는 401 UNAUTHORIZED를 받으면 로그인 화면으로 보낸다 — 바뀌지 않은 폼을 저장했을 뿐인데 로그아웃된다)
   *   JwtAuthGuard가 방금 ACTIVE·미탈퇴를 확인했고, 바꿀 값이 없으면 탈퇴와 겹쳐도 다시 저장되는 값이 없다.
   *   그래서 이 경우는 조건부 갱신 없이 현재 정보를 그대로 돌려준다. (phone: null은 "삭제"라는 바꿀 값이므로 여기에 해당하지 않는다)
   */
  async updateMe(userId: bigint, dto: UpdateMeDto): Promise<MyProfile> {
    const { name, phone, nickname, title, bio, contacts, bannerColor } = dto;
    if ([name, phone, nickname, title, bio, contacts, bannerColor].every((v) => v === undefined))
      return this.getMe(userId);
    return this.updateActiveProfile(userId, {
      name,
      // 전화번호는 암호화해 저장한다 (core/common/utils/pii.ts). undefined(안 바꿈)·null(지움)은 그대로
      phone: phone == null ? phone : sealPii(phone),
      nickname,
      title,
      bio,
      // 검증을 통과한 목록을 저장할 모양(소문자 이메일, 전화 저장 모양, 중복 없음)으로 맞춰 저장한다
      contacts: contacts === undefined ? undefined : parseContacts(contacts),
      bannerColor,
    });
  }

  /** 프로필 카드 배경 사진 바꾸기(file) 또는 지우기(null). 가운데를 잘라 960×320 WebP. setAvatar와 같은 규칙 */
  async setBanner(
    userId: bigint,
    file: Express.Multer.File | undefined | null,
  ): Promise<MyProfile> {
    const banner = file === null ? null : await makeIcon(file, '배경 사진', { w: 960, h: 320 });
    return this.updateActiveProfile(userId, { banner });
  }

  /**
   * 프로필 사진 바꾸기(file) 또는 지우기(null). 작업실 아이콘과 같은 처리(128×128 WebP, makeIcon)
   * updateMe와 같은 이유로 탈퇴·정지되지 않은 계정에만 쓴다 (그 사이 탈퇴했으면 401)
   */
  async setAvatar(
    userId: bigint,
    file: Express.Multer.File | undefined | null,
  ): Promise<MyProfile> {
    const avatar = file === null ? null : await makeIcon(file, '프로필 사진');
    return this.updateActiveProfile(userId, { avatar });
  }

  /**
   * 탈퇴·정지되지 않은 계정일 때만 프로필을 바꾸고 내 정보를 돌려준다 (updateMe [활성 계정일 때만 바꾸는 이유]).
   * 실패: 401 UNAUTHORIZED (처리하는 사이 탈퇴·정지된 계정)
   */
  private async updateActiveProfile(
    userId: bigint,
    data: Prisma.UserUpdateManyMutationInput,
  ): Promise<MyProfile> {
    const { count } = await this.prisma.user.updateMany({
      where: { id: userId, status: 'ACTIVE', deletedAt: null },
      data,
    });
    if (count === 0) throw notLoggedIn();
    return this.getMe(userId);
  }

  /** 개인화 설정 (저장하지 않은 키는 기본값). 모양은 preferences.ts */
  async getPreferences(userId: bigint): Promise<UserPreferences> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { preferences: true },
    });
    return readPreferences(user.preferences);
  }

  /**
   * 개인화 설정 바꾸기. 보낸 키만 바뀌고 나머지는 그대로다.
   * [행 잠금] 저장된 값을 읽어 합친 뒤 통째로 쓰므로, 두 기기에서 동시에 다른 키를 바꾸면 늦게 쓴 쪽이 먼저 쓴 쪽을 지울 수 있다.
   *   사용자 행을 잠근 채(FOR UPDATE) 읽고 써서 두 요청이 차례로 합쳐지게 한다 (token.service.ts의 사용자 행 잠금과 같은 방식)
   */
  async updatePreferences(userId: bigint, dto: UpdatePreferencesDto): Promise<UserPreferences> {
    // 검증을 거친 DTO 객체에는 보내지 않은 키도 undefined로 들어 있다. 그대로 펼치면 저장된 값을 지우므로 보낸 키만 남긴다
    const changes = Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined));
    return this.prisma.$transaction(async (tx) => {
      // 잠그는 읽기에서 값까지 받는다. 잠근 뒤 일반 SELECT로 다시 읽으면 트랜잭션의 스냅샷(먼저 끝난 요청이 쓰기 전 값)을 볼 수 있다
      const [user] = await tx.$queryRaw<{ preferences: unknown }[]>`
        SELECT preferences FROM users WHERE id = ${userId} AND status = 'ACTIVE' AND deleted_at IS NULL FOR UPDATE`;
      if (!user) throw notLoggedIn();
      // 저장된 값도 걸러서 합친다: 모르는 키가 쌓이지 않게
      const next = readPreferences({ ...readPreferences(user.preferences), ...changes });
      await tx.user.update({ where: { id: userId }, data: { preferences: { ...next } } });
      return next;
    });
  }

  /**
   * 프로젝트 하나의 알림 끄기·켜기 (PUT /me/project-mutes/:pid). updatePreferences와 같은 행 잠금 안에서 하나만 더하고 뺀다.
   * 볼 수 없는 프로젝트 id여도 막지 않는다: 내 벨 알림에만 영향이 있고, 막으면 '이 id가 있다/없다'를 알려 주는 셈이다.
   * 너무 많으면(MUTED_PROJECTS_MAX) 400 — 오래된 것을 몰래 빼지 않는다 (끈 줄 알았던 프로젝트가 다시 울리면 더 헷갈린다)
   */
  async setProjectMute(
    userId: bigint,
    projectId: string,
    muted: boolean,
  ): Promise<UserPreferences> {
    return this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ preferences: unknown }[]>`
        SELECT preferences FROM users WHERE id = ${userId} AND status = 'ACTIVE' AND deleted_at IS NULL FOR UPDATE`;
      if (!user) throw notLoggedIn();
      const cur = readPreferences(user.preferences);
      const rest = cur.mutedProjects.filter((id) => id !== projectId);
      if (muted && rest.length >= MUTED_PROJECTS_MAX)
        throw new AppException(
          'VALIDATION_FAILED',
          `알림은 프로젝트 ${MUTED_PROJECTS_MAX}개까지 끌 수 있어요.`,
        );
      const next = readPreferences({ ...cur, mutedProjects: muted ? [...rest, projectId] : rest });
      await tx.user.update({ where: { id: userId }, data: { preferences: { ...next } } });
      return next;
    });
  }

  /**
   * 비밀번호 변경. 현재 비밀번호를 알아야 바꿀 수 있다.
   * (로그인된 채로 자리를 비운 사이 다른 사람이 비밀번호를 바꿔 계정을 빼앗는 것을 막기 위함)
   * 실패: 400 INVALID_PASSWORD, 401 UNAUTHORIZED (처리하는 사이 계정 정보가 바뀜), 429 TOO_MANY_REQUESTS
   *       (API 응답에서는 같은 세션이 방금 바꾼 경우의 401이 409 PASSWORD_ALREADY_CHANGED가 된다: 아래 [같은 세션에서 두 번 보낸 경우])
   *
   * [현재 비밀번호 확인도 로그인과 같은 실패 횟수 제한을 받는다]
   *   현재 비밀번호 확인은 로그인과 똑같이 "비밀번호를 맞히는" 동작이다. 횟수 제한이 없으면 로그인 API의 제한
   *   (login-attempt.service.ts)을 이 API로 돌아서 비밀번호를 계속 시도할 수 있다.
   *   그래서 같은 계정(이메일) 기준 기록을 같이 쓴다. 여기서 틀린 횟수도 로그인 제한에 합쳐지고, 반대도 같다.
   *
   * [같은 세션에서 두 번 보낸 경우 (버튼 두 번 누름)]
   *   첫 요청이 바꾸면 이 세션의 옛 Access Token은 낡는다. 두 번째 요청은 낡은 토큰 때문에 실패하는데, 그 실패를 401이 아니라
   *   409 PASSWORD_ALREADY_CHANGED로 답한다 (프론트가 로그아웃시키지 않게). 판단은 me.controller.ts에 붙인
   *   password-changed.filter.ts가 하고, 여기서는 "이 세션이 방금 바꿨다"를 기록한다 (commitPasswordChange).
   *   두 번째 요청이 실패하는 곳은 세 군데이고 모두 401 UNAUTHORIZED로 끝나 그 필터를 거친다.
   *     1) 첫 요청이 커밋된 뒤 도착: 로그인 확인(jwt-auth.guard.ts)이 거절
   *     2) 로그인 확인은 통과했지만 첫 요청 커밋 뒤에 계정을 읽음: 아래 세션 확인이 거절. (이 확인이 없으면 바뀐 비밀번호와
   *        비교해 400 INVALID_PASSWORD가 되고, 틀린 비밀번호로 세어 로그인 실패 횟수까지 늘어난다)
   *     3) 첫 요청 커밋 전에 계정을 읽음: 사용자 행 잠금을 기다린 뒤 tokenVersion 조건에 걸림 (count 0)
   * sessionId: 이 요청의 세션 (Access Token의 sid). 위 기록과 세션 확인에 쓴다. 테스트처럼 세션 없이 부르면 둘 다 하지 않는다.
   */
  async changePassword(
    userId: bigint,
    dto: ChangePasswordDto,
    client: ClientInfo,
    sessionId?: string,
  ): Promise<AuthResult> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.passwordHash) {
      throw new AppException(
        'INVALID_PASSWORD',
        '비밀번호가 없는 계정이에요. 비밀번호를 먼저 만들어 주세요.',
      );
    }
    // 위에서 읽은 계정이 이 세션이 로그인 확인을 받을 때의 상태인지 본다 (위 [같은 세션에서 두 번 보낸 경우] 2).
    // 그 사이 비밀번호 변경·재설정 등으로 이 세션이 끊겼으면, 읽은 비밀번호 해시는 이 세션이 알던 것이 아니다.
    // 현재 비밀번호를 확인하기 전에 끊어, 바뀐 비밀번호와 비교한 결과(400)나 실패 횟수 기록이 남지 않게 한다.
    if (
      sessionId &&
      !(await this.tokens.familyIsActive(sessionId, new Date(), this.prisma, userId))
    ) {
      throw accountChanged();
    }
    await this.verifyCurrentPassword(user, dto.currentPassword);
    const passwordHash = await hashPassword(dto.newPassword);

    // [다른 기기는 모두 로그아웃, 지금 기기는 유지]
    //   모든 refresh 세션을 끊고 tokenVersion을 올려 이미 발급된 Access Token까지 무효화한 뒤,
    //   지금 요청한 기기에만 새 세션을 발급해 돌려준다. (컨트롤러가 새 refresh 쿠키를 굽는다)
    //   쓰지 않은 재설정·이메일 변경 링크도 같은 트랜잭션에서 무효로 한다. 잠금 순서는 다른 경로와 같이
    //   사용자 행 → refresh_tokens 행 → email_tokens 행이다 (token.service.ts lockUser, auth.service.ts pruneEmailTokens).
    //   현재 비밀번호를 확인한 뒤 그 사이에 비밀번호 재설정·변경이 먼저 끝났다면, 확인은 이미 낡은 비밀번호로 한 것이다.
    //   사용자 행을 잠그고 tokenVersion이 확인 시점과 같을 때만 바꾼다. (auth.service.ts의 startSession과 같은 규칙)
    //   탈퇴는 tokenVersion을 바꾸지 않으므로 상태도 함께 본다. 잠금을 기다리는 사이 탈퇴가 끝났으면 비밀번호를 다시 저장하지 않는다.
    const updated = await this.commitPasswordChange(sessionId, async (tx) => {
      await this.tokens.lockUser(tx, userId);
      const { count } = await tx.user.updateMany({
        where: { id: userId, tokenVersion: user.tokenVersion, status: 'ACTIVE', deletedAt: null },
        data: { passwordHash, tokenVersion: { increment: 1 } },
      });
      // (같은 세션이 방금 바꾼 경우면 필터가 409로 바꾼다: 위 [같은 세션에서 두 번 보낸 경우] 3)
      if (count === 0) throw accountChanged();
      await this.tokens.revokeAllForUser(userId, tx);
      // 진행 중인 이메일 변경 요청과, 그 전에 받은 비밀번호 재설정 링크를 무효로 한다 (파일 상단 주석)
      await this.auth.cancelLinksOnPasswordChange(tx, userId);
      return tx.user.findUniqueOrThrow({ where: { id: userId } });
    });
    // 알림은 새 세션 발급보다 먼저 요청한다. 비밀번호는 위 트랜잭션에서 이미 바뀌었으므로,
    // 그 다음 단계(지금 기기의 새 세션 발급)가 실패해도 계정 주인은 변경 사실을 알아야 한다.
    this.auth.notify(updated, 'PASSWORD_CHANGED', { client });
    return this.auth.startSession(updated, client);
  }

  /**
   * 비밀번호 설정: 비밀번호가 없는 소셜 전용 계정에 처음 비밀번호를 정한다. (POST /me/password)
   * 성공하면 비밀번호 변경과 똑같이 다른 기기는 로그아웃되고, 지금 기기에는 새 세션을 발급한다.
   * 실패: 409 PASSWORD_ALREADY_SET (이미 비밀번호가 있음 → 비밀번호 변경 사용),
   *       403 EMAIL_NOT_VERIFIED, 403 RECENT_LOGIN_REQUIRED (다시 로그인한 뒤 10분 안에 요청)
   *
   * [조건을 이렇게 둔 이유]
   *   - 이메일 인증: 비밀번호를 정하면 이메일 + 비밀번호로 로그인할 수 있게 된다. 이메일 소유가 확인되지 않은 계정이면
   *     이메일 주인이 아닌 사람이 그 이메일의 비밀번호 로그인을 만들게 된다. (미인증 계정은 인증 때 소셜 연결이 정리된다)
   *   - 최근 로그인: 확인할 현재 비밀번호가 없으므로, 로그인해 둔 채 자리를 비운 기기에서 다른 사람이 비밀번호를 만들어
   *     계정을 가져가지 못하게 "방금 구글로 다시 로그인한 세션"에서만 허용한다.
   *   - 다른 기기 로그아웃: 비밀번호 변경과 같은 규칙. 로그인 수단이 바뀌는 시점에 다른 기기 세션을 정리한다.
   * [동시 요청]
   *   사용자 행을 잠근 뒤 "비밀번호 없음 + tokenVersion 그대로"일 때만 바꾼다. 두 탭에서 동시에 설정해도 한쪽만 성공한다.
   *   같은 세션에서 두 번 보낸 경우, 첫 요청 커밋 뒤에 도착한 두 번째 요청은 로그인 확인에서 401이 되는데,
   *   비밀번호 변경과 같이 409 PASSWORD_ALREADY_CHANGED로 바꿔 답한다 (changePassword [같은 세션에서 두 번 보낸 경우]).
   *   그 전에 도착해 잠금을 기다린 요청은 지금처럼 409 PASSWORD_ALREADY_SET이다 (둘 다 409라 프론트는 로그아웃시키지 않는다).
   */
  async setPassword(user: AuthUser, dto: SetPasswordDto, client: ClientInfo): Promise<AuthResult> {
    const current = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (current.passwordHash) throw passwordAlreadySet();
    if (!current.emailVerifiedAt) {
      throw new AppException('EMAIL_NOT_VERIFIED', '이메일 인증을 마친 뒤에 만들 수 있어요.');
    }
    await this.assertRecentLogin(user);
    const passwordHash = await hashPassword(dto.newPassword);

    const updated = await this.commitPasswordChange(user.sessionId, async (tx) => {
      await this.tokens.lockUser(tx, user.id);
      // 상태 조건: 탈퇴도 비밀번호를 지워 "비밀번호 없음"을 만족시키고 tokenVersion은 그대로 두므로,
      // 잠금을 기다리는 사이 탈퇴가 끝났으면 위 두 조건만으로는 탈퇴한 계정에 비밀번호를 저장하게 된다.
      const { count } = await tx.user.updateMany({
        where: {
          id: user.id,
          passwordHash: null,
          tokenVersion: current.tokenVersion,
          status: 'ACTIVE',
          deletedAt: null,
        },
        data: { passwordHash, tokenVersion: { increment: 1 } },
      });
      if (count === 0) {
        // 그 사이 다른 요청이 먼저 비밀번호를 정했거나, 계정 정보가 바뀜(재설정·로그아웃·탈퇴 등)
        const latest = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
        if (latest.passwordHash) throw passwordAlreadySet();
        throw accountChanged();
      }
      await this.tokens.revokeAllForUser(user.id, tx);
      // changePassword와 같이 진행 중인 이메일 변경 요청과 그 전에 받은 비밀번호 재설정 링크를 무효로 한다 (파일 상단 주석)
      await this.auth.cancelLinksOnPasswordChange(tx, user.id);
      return tx.user.findUniqueOrThrow({ where: { id: user.id } });
    });
    // changePassword와 같은 이유로, 새 세션 발급보다 먼저 알린다 (발급이 실패해도 비밀번호는 이미 정해졌다)
    this.auth.notify(updated, 'PASSWORD_SET', { client });
    return this.auth.startSession(updated, client);
  }

  /**
   * 이 Access Token(사용자 공개 ID·세션·토큰 버전)이 "같은 세션의 방금 전 비밀번호 변경·설정" 때문에 낡은 것인지.
   * PATCH·POST /me/password의 401을 409 PASSWORD_ALREADY_CHANGED로 바꿀지 정할 때 부른다 (password-changed.filter.ts).
   */
  isRepeatOfRecentPasswordChange(
    publicId: string,
    sessionId: string,
    tokenVersion: number,
  ): boolean {
    return this.passwordChanges.matches(publicId, sessionId, tokenVersion);
  }

  /**
   * 비밀번호 변경·설정 트랜잭션을 실행하고, 성공하면 "이 세션이 방금 바꿨다"를 기록한다 (recent-password-change.ts).
   * work: 사용자 행을 잠그고 비밀번호·tokenVersion을 바꾼 뒤 바뀐 사용자 행을 돌려준다.
   * 트랜잭션은 SESSION_TX_OPTIONS로 연다 (refresh_tokens·email_tokens를 함께 바꾸므로. token.service.ts 주석).
   * [기록을 커밋 전에 남기는 이유]
   *   같은 세션의 두 번째 요청이 사용자 행 잠금을 기다리다가 이 커밋 직후 바로 실패할 수 있다. 커밋 뒤에 기록하면
   *   그 실패가 기록보다 먼저 판정돼 401로 나갈 수 있으므로, 트랜잭션 안의 마지막 단계에서 기록하고 실패(롤백)하면 지운다.
   */
  private async commitPasswordChange(
    sessionId: string | undefined,
    work: (tx: Prisma.TransactionClient) => Promise<User>,
  ): Promise<User> {
    // 콜백 안에서 채우는 값이라, 타입 검사가 "항상 비어 있음"으로 좁히지 않게 객체에 담는다
    const state: { recorded?: User } = {};
    try {
      return await this.prisma.$transaction(async (tx) => {
        const updated = await work(tx);
        if (sessionId) {
          this.passwordChanges.record(updated.publicId, sessionId, updated.tokenVersion);
          state.recorded = updated;
        }
        return updated;
      }, SESSION_TX_OPTIONS);
    } catch (e) {
      if (state.recorded) {
        this.passwordChanges.forget(state.recorded.publicId, state.recorded.tokenVersion);
      }
      throw e;
    }
  }

  /**
   * 이메일 주소 변경 요청: 새 주소로 1회용 확인 링크를 보낸다. 링크를 눌러야 실제로 바뀐다.
   * (확인은 POST /auth/change-email/confirm → auth.service.ts의 confirmEmailChange)
   * 실패: 400 VALIDATION_FAILED (지금 이메일과 같음), 400 INVALID_PASSWORD (비밀번호 계정: 현재 비밀번호 없음·틀림),
   *       403 EMAIL_NOT_VERIFIED, 403 RECENT_LOGIN_REQUIRED (비밀번호 없는 계정), 409 EMAIL_ALREADY_EXISTS, 429
   *
   * [지금 이메일이 인증된 계정만]
   *   미인증 계정은 지금 이메일의 소유도 확인되지 않은 상태다. 이 상태에서 아이디를 옮기게 하면
   *   "인증하면 그 전의 연결·세션을 정리한다"는 규칙(verifyEmail)을 거치지 않고 인증된 계정이 되어 버린다.
   * [새 주소 중복을 여기서도 확인하는 이유]
   *   가입(409 EMAIL_ALREADY_EXISTS)처럼 바로 알려주는 편이 사용자에게 낫다. 가입 API로도 알 수 있는 정보라 새로 드러나는 것은 없다.
   *   확인 링크를 누를 때 잠금 안에서 한 번 더 확인한다 (그 사이 누가 가입할 수 있으므로).
   */
  async requestEmailChange(user: AuthUser, dto: ChangeEmailDto): Promise<void> {
    const current = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!current.emailVerifiedAt) {
      throw new AppException('EMAIL_NOT_VERIFIED', '지금 이메일의 인증을 먼저 마쳐 주세요.');
    }
    if (dto.newEmail === current.email) {
      throw new AppException('VALIDATION_FAILED', '지금 쓰는 이메일과 같아요.');
    }
    await this.confirmOwner(user, current, dto.currentPassword);

    const taken = await this.prisma.user.findUnique({
      where: { email: dto.newEmail },
      select: { id: true },
    });
    if (taken)
      throw new AppException('EMAIL_ALREADY_EXISTS', '다른 계정이 쓰고 있는 이메일이에요.');
    await this.auth.requestEmailChange(current, dto.newEmail, user.sessionId);
  }

  /**
   * 계정 소유 재확인 (파일 상단 [계정 소유를 다시 확인하는 작업]).
   *   비밀번호가 있는 계정 : currentPassword (로그인과 같은 실패 횟수 제한)
   *   비밀번호가 없는 계정 : 이 요청의 세션이 10분 안에 로그인한 세션인지 (currentPassword는 보지 않는다)
   * current: 방금 DB에서 읽은 이 사용자의 행 (비밀번호 해시를 본다)
   * 이메일 변경 요청, 로그인 중 구글 연결 시작(auth/oauth.service.ts의 startLink), 회원 탈퇴가 같이 쓴다.
   * 실패: 400 INVALID_PASSWORD, 403 RECENT_LOGIN_REQUIRED, 429 TOO_MANY_REQUESTS
   */
  async confirmOwner(
    user: AuthUser,
    current: User,
    currentPassword: string | undefined,
  ): Promise<void> {
    if (current.passwordHash) await this.verifyCurrentPassword(current, currentPassword);
    else await this.assertRecentLogin(user);
  }

  /** 연결된 소셜 계정 목록 */
  async listProviders(userId: bigint): Promise<LinkedProvider[]> {
    const providers = await this.prisma.authProvider.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
    return providers.map(toLinkedProvider);
  }

  /**
   * 소셜 계정 연결 해제. 로그인 수단(비밀번호 + 소셜 계정)이 최소 1개는 남아야 한다.
   * 실패: 404 NOT_FOUND (연결 안 됨), 409 LAST_LOGIN_METHOD
   */
  async unlinkProvider(userId: bigint, provider: AuthProviderType): Promise<void> {
    // 사용자 행을 잠근 뒤 읽고 지운다. 같은 계정의 비밀번호 설정·구글 연결과 동시에 와도
    // "남는 로그인 수단 개수"를 그 결과까지 반영한 값으로 센다 (token.service.ts의 lockUser)
    const user = await this.prisma.$transaction(async (tx) => {
      await this.tokens.lockUser(tx, userId);
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        include: { authProviders: true },
      });
      // 제공자마다 한 계정만 연결된다 (연결하는 모든 경로가 같은 사용자 행 잠금 안에서 확인한다, oauth.service.ts link·login).
      // 그래서 제공자 이름으로 찾은 연결 하나가 그 제공자의 유일한 연결이다
      const target = user.authProviders.find((p) => p.provider === provider);
      if (!target) throw new AppException('NOT_FOUND', '연결된 소셜 계정이 없어요.');

      // 해제 후 남는 로그인 수단 개수. 0이 되면 다시는 로그인할 방법이 없어진다
      const remaining = (user.passwordHash ? 1 : 0) + user.authProviders.length - 1;
      if (remaining < 1) {
        throw new AppException(
          'LAST_LOGIN_METHOD',
          // 프론트는 이 오류를 받으면 비밀번호 설정(POST /me/password)으로 안내한다
          '마지막 로그인 수단은 해제할 수 없어요. 비밀번호를 먼저 설정해 주세요.',
        );
      }
      await tx.authProvider.delete({ where: { id: target.id } });
      return user;
    });
    this.auth.notify(user, 'PROVIDER_UNLINKED');
  }

  /**
   * 회원 탈퇴 (소프트 삭제).
   * 실패: 400 INVALID_PASSWORD (비밀번호 계정: 현재 비밀번호 없음·틀림), 403 RECENT_LOGIN_REQUIRED (비밀번호 없는 계정),
   *       409 SOLE_WORKSPACE_OWNER (내가 유일한 OWNER인 워크스페이스가 있음, details에 워크스페이스 이름), 429
   *
   * [본인 확인을 먼저 하는 이유]
   *   되돌릴 수 없는 작업이라 이메일 변경과 같은 확인(confirmOwner)을 거친다 (파일 상단 [계정 소유를 다시 확인하는 작업]).
   *   트랜잭션·재시도 반복 밖에서 한 번만 한다. 비밀번호 확인은 실패 횟수 기록을 남기므로 재시도마다 다시 하면 안 되고,
   *   느린 비밀번호 해시 확인 동안 워크스페이스·사용자 행 잠금을 잡고 있지 않게 하기 위해서다.
   *   확인한 뒤 트랜잭션 전에 비밀번호 재설정·변경, 이메일 변경 확인 등이 먼저 끝났다면 확인은 이미 낡은 정보로 한 것이다.
   *   그래서 탈퇴 처리도 비밀번호 변경(changePassword)과 같이 tokenVersion이 확인 시점과 같고 아직 ACTIVE일 때만 한다
   *   (withdrawInTx의 4). 다르면 아무것도 바꾸지 않고 401 UNAUTHORIZED — 다시 로그인한 뒤 요청하면 된다.
   *   같은 계정의 탈퇴가 두 번 겹친 경우도 뒤의 요청은 이 조건에 걸려 401이 된다 (이미 탈퇴한 계정의 다른 요청과 같은 응답).
   *
   * [탈퇴하면 일어나는 일]
   *   - users 행은 지우지 않는다. 작성한 브리프·파일·활동 기록이 작성자(FK)로 이 행을 가리키기 때문.
   *     대신 상태를 WITHDRAWN으로 바꾸고 개인정보(이름·전화번호·비밀번호)를 지운다.
   *   - 이메일은 "withdrawn+<publicId>.<임의 문자열>@deleted.invalid"로 바꾼다 (core/common/utils/reserved-email.ts).
   *     users.email은 UNIQUE라서, 원래 이메일을 남겨두면 같은 이메일로 다시 가입할 수 없기 때문이다.
   *     (.invalid는 실제로 존재할 수 없는 도메인으로 예약되어 있어 메일이 잘못 나갈 일이 없다.
   *      임의 문자열은 바꿀 주소를 미리 알 수 없게 해, 그 주소가 이미 쓰이고 있어 탈퇴가 실패하는 일이 없게 한다)
   *   - 워크스페이스·프로젝트 멤버십, 소셜 연결, 메일 토큰을 삭제하고 모든 세션을 끊는다.
   *   - 내가 보낸 대기 중 초대(워크스페이스·광고주)는 모두 취소한다 (invitation.revoked, payload.reason: inviter_withdrawn).
   *     탈퇴한 사람 이름으로 나간 초대가 7일 동안 수락할 수 있는 채로 남지 않게 한다.
   *   - 속해 있던 워크스페이스마다 member.withdrawn을 남긴다 (recordWithdrawnMemberships).
   *   - 나에게 온 초대의 활동 기록(invitation.*)에 남은 원래 이메일을 탈퇴 표시 이메일로 바꾼다 (anonymizeInvitationEmails).
   *
   * [유일한 OWNER 검사를 트랜잭션 안에서, 워크스페이스 행을 잠근 뒤에 하는 이유]
   *   "OWNER 최소 1명" 규칙은 멤버 역할 변경·내보내기(workspace.service.ts의 assertNotLastOwner)도 지킨다.
   *   그쪽은 워크스페이스 행을 잠그고 OWNER 수를 센다. 탈퇴가 잠금 없이 미리 세어 두면,
   *   같은 워크스페이스의 다른 OWNER가 동시에 탈퇴하거나 강등될 때 두 요청 모두 "OWNER 2명"을 보고 통과해
   *   OWNER가 0명이 될 수 있다. 그래서 탈퇴도 같은 워크스페이스 행을 잠근 뒤에 세고, 그 결과로 판단한다.
   */
  async withdraw(authUser: AuthUser, dto: WithdrawDto): Promise<void> {
    const userId = authUser.id;
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    await this.confirmOwner(authUser, user, dto.currentPassword);
    const now = new Date();

    // 잠글 워크스페이스 목록은 트랜잭션 밖에서 미리 읽는다. (이유는 withdrawInTx 주석 참고)
    // 다음 두 경우에는 목록을 다시 읽고 처음부터 다시 한다. 둘 다 드물어서 몇 번이면 충분하다.
    //   - 미리 읽은 뒤 잠그기 전에 내가 다른 워크스페이스의 멤버·OWNER가 됨 (새 워크스페이스 생성, 초대 수락 등) → withdrawInTx가 false
    //   - 같은 사용자의 다른 요청과 잠금이 엇갈려 DB가 트랜잭션 하나를 취소함 (교착) → isRetryableTxError
    for (let attempt = 1; attempt <= WITHDRAW_MAX_ATTEMPTS; attempt++) {
      const lockIds = await this.workspaceIdsToLock(userId);
      try {
        if (await this.withdrawInTx(user, lockIds, now)) return;
      } catch (e) {
        if (!isRetryableTxError(e) || attempt === WITHDRAW_MAX_ATTEMPTS) throw e;
      }
    }
    // 여기까지 오는 것은 탈퇴와 워크스페이스 생성이 계속 겹친 경우뿐이다. 500으로 응답하고, 다시 시도하면 처리된다
    throw new Error('탈퇴 처리 중 소속 워크스페이스가 계속 바뀌어 처리하지 못했어요.');
  }

  // ---------- 내부 함수 ----------

  /**
   * 현재 비밀번호 확인. 로그인과 같은 계정별 실패 횟수 제한을 받는다 (changePassword 주석 참고)
   * 실패: 400 INVALID_PASSWORD, 429 TOO_MANY_REQUESTS
   */
  private async verifyCurrentPassword(user: User, password: string | undefined): Promise<void> {
    if (!password) throw new AppException('INVALID_PASSWORD', '지금 비밀번호를 적어 주세요.');
    // 한도를 넘었으면 비밀번호를 확인하지 않고 바로 429 (맞는 비밀번호여도 기다려야 한다).
    // 통과하면 이 시도를 실패 1회로 먼저 기록한다 (동시에 들어온 확인도 횟수에 들어가게, login-attempt.service.ts의 acquire).
    // 맞으면 아래 reset으로 지운다.
    // 로그인 실패와 따로 센다('session'): 남이 로그인 화면에서 틀려도 로그인된 주인의 비밀번호 변경·탈퇴는 막히지 않는다
    this.attempts.acquire(user.email, 'session');
    let valid: boolean;
    try {
      valid = await verifyPassword(user.passwordHash, password);
    } catch (e) {
      // 맞는지 틀리는지 판단하기 전의 서버 쪽 오류는 실패로 세지 않는다 (auth.service.ts login과 같은 규칙)
      this.attempts.release(user.email, 'session');
      throw e;
    }
    if (!valid) {
      throw new AppException('INVALID_PASSWORD', '지금 비밀번호가 맞지 않아요.');
    }
    this.attempts.reset(user.email, 'session');
  }

  /**
   * 최근 로그인 확인: 이 요청을 보낸 세션이 10분 안에 로그인한 세션인지. (비밀번호가 없는 계정의 본인 확인)
   * 세션이 이미 끝났으면 시작 시각을 알 수 없으므로 같은 오류로 다시 로그인하게 한다.
   * 실패: 403 RECENT_LOGIN_REQUIRED
   */
  private async assertRecentLogin(user: AuthUser): Promise<void> {
    const startedAt = await this.tokens.sessionStartedAt(user.id, user.sessionId);
    if (!startedAt || Date.now() - startedAt.getTime() > RECENT_LOGIN_WINDOW_MS) {
      throw new AppException(
        'RECENT_LOGIN_REQUIRED',
        '본인 확인을 위해 다시 로그인한 뒤 10분 안에 진행해 주세요.',
      );
    }
  }

  /**
   * 탈퇴로 담당자에서 빠지는 프로젝트마다 project.assignee_removed를 남긴다 (payload.reason: member_withdrawn).
   *
   * [왜 남기나]
   *   워크스페이스에서 내보내거나 나갈 때 자동으로 담당이 풀리면 같은 기록을 남긴다
   *   (workspace.service.ts unassignFromWorkspaceProjects). 탈퇴만 기록이 없으면 프로젝트 활동 기록에서
   *   담당자가 왜 사라졌는지 알 수 없다.
   * [이름]
   *   이 함수는 위에서 계정 정보를 탈퇴 표시(이름을 WITHDRAWN_NAME으로 바꿈)한 뒤에 부르고, payload의 name도
   *   그 탈퇴 표시 이름(user.name)을 쓴다. 그래서 탈퇴한 사람의 실명이 새 기록에 남지 않는다.
   * [actor]
   *   탈퇴한 본인이다 (스스로 떠난 것이므로 member_left와 같은 기준).
   * 광고주(CLIENT) 행은 담당자가 아니므로 여기서 기록하지 않는다 (아래 deleteMany가 함께 지운다).
   */
  private async recordWithdrawnAssignees(
    tx: Prisma.TransactionClient,
    user: WithdrawnActor,
  ): Promise<void> {
    const { userId } = user;
    const assigned = await tx.projectMember.findMany({
      where: { userId, role: 'ASSIGNEE' },
      select: { projectId: true, project: { select: { workspaceId: true } } },
      orderBy: { projectId: 'asc' },
    });
    if (assigned.length === 0) return;
    await this.activity.recordMany(
      tx,
      assigned.map((a) => ({
        workspaceId: a.project.workspaceId,
        projectId: a.projectId,
        actorId: userId,
        action: 'project.assignee_removed',
        targetType: 'member',
        targetId: userId,
        payload: { userId: user.publicId, name: user.name, reason: 'member_withdrawn' },
      })),
    );
  }

  /**
   * 탈퇴 전의 이메일·이름을 거래 기록과 함께 분리 보관한다 (withdrawn_billing_records, schema.prisma 설명).
   * [왜] 탈퇴하면 사용자 행의 이메일·이름을 바로 지우는데, 결제(청구서) 기록은 5년 보관해야 한다 (전자상거래법 시행령 제6조·국세기본법).
   *   사용자 행에 남겨 두면 모든 화면·API에서 계속 보이므로, 거래가 있던 계정만 일반 목록에 나오지 않는 표로 옮긴다.
   *   거래가 없으면 아무것도 남기지 않는다. 5년이 지나면 점검이 지운다 (withdrawn-record-sweeper.ts)
   */
  private async keepBillingCounterparty(
    tx: Prisma.TransactionClient,
    userId: bigint,
    publicId: string,
    email: string,
    name: string,
    now: Date,
  ): Promise<void> {
    const invoices = await tx.invoice.findMany({ where: { userId }, select: { publicId: true } });
    if (invoices.length === 0) return;
    await tx.withdrawnBillingRecord.create({
      data: {
        userPublicId: publicId,
        // 이메일·이름은 암호화하고, 이메일은 정확히 같은 값으로 찾도록 색인을 둔다 (core/common/utils/pii.ts)
        email: sealPii(email),
        emailIndex: piiIndex(email),
        name: sealPii(name),
        invoiceIds: invoices.map((i) => i.publicId),
        withdrawnAt: now,
      },
    });
  }

  /**
   * 탈퇴한 사람이 속해 있던 워크스페이스마다 member.withdrawn을 남긴다 (actor·대상 모두 탈퇴한 본인).
   * payload: { userId, name, role } — name은 탈퇴 표시 이름, role은 탈퇴 직전 역할.
   *
   * [왜 남기나]
   *   내보내기·나가기는 member.removed·member.left가 남는데, 탈퇴만 워크스페이스 활동 기록에 아무것도 없으면 팀은 멤버가
   *   왜 목록에서 사라졌는지 알 수 없다. 탈퇴는 나가기와 결과가 같지만(멤버십 삭제) 이유가 다르고 되돌릴 수 없어서,
   *   member.left에 이유를 붙이는 대신 따로 action을 둔다 (프론트가 action 하나로 "탈퇴했습니다" 문구를 고르게. member.*로 함께 걸러진다).
   * [이름]
   *   계정 정보를 탈퇴 표시로 바꾼 뒤에 부르고 name은 탈퇴 표시 이름(user.name)이다 (recordWithdrawnAssignees와 같은 이유: 실명이 새 기록에 남지 않게).
   *   탈퇴 전에 남은 member.* 기록의 이름은 그때의 이름 그대로 둔다 (그 시점에 누구였는지가 감사 기록의 내용이다).
   * [삭제된 워크스페이스는 건너뛴다]
   *   삭제된 워크스페이스의 활동 기록은 아무도 볼 수 없다. 잠금은 그대로 잡는다 (workspaceIdsToLock 설명).
   * 잠금: 워크스페이스 행은 1)에서 FOR UPDATE로 잡았으므로 INSERT의 외래 키 확인(워크스페이스·사용자 행 공유 잠금)이 기다리지 않는다.
   */
  private async recordWithdrawnMemberships(
    tx: Prisma.TransactionClient,
    user: WithdrawnActor,
    memberships: { workspaceId: bigint; role: string; workspace: { deletedAt: Date | null } }[],
  ): Promise<void> {
    const { userId } = user;
    const live = memberships.filter((m) => m.workspace.deletedAt === null);
    if (live.length === 0) return;
    await this.activity.recordMany(
      tx,
      live.map((m) => ({
        workspaceId: m.workspaceId,
        actorId: userId,
        action: 'member.withdrawn',
        targetType: 'member',
        targetId: userId,
        payload: { userId: user.publicId, name: user.name, role: m.role },
      })),
    );
  }

  /**
   * 나에게 온 초대의 활동 기록(invitation.created·accepted·declined·revoked)에 남은 원래 이메일(payload.email)을
   * 탈퇴 표시 이메일(사용자 행에 넣은 것과 같은 값)로 바꾼다.
   *
   * [왜 필요한가]
   *   탈퇴하면 이름은 탈퇴 표시로 바뀌는데(활동 기록의 작성자 이름은 사용자 행에서 읽으므로 함께 바뀐다), 초대 기록의 payload는
   *   기록할 때의 이메일을 그대로 담고 있어 탈퇴한 사람의 주소가 워크스페이스 활동 기록에 계속 보인다. 이름을 지우는 이유와 같이 주소도 지운다.
   * [고르는 범위 — 인덱스로 좁힌다]
   *   activity_logs에는 payload 인덱스가 없으므로 표 전체를 훑지 않도록 범위를 좁힌다.
   *     1) 이 주소로 온 초대(invitations.email, (email, status) 인덱스)가 있는 워크스페이스와, 워크스페이스마다 가장 이른 초대의 생성 시각
   *     2) 그 워크스페이스의 그 시각 이후 기록만 (workspace_id, created_at) 인덱스로 고르고, action이 invitation.*인 것만 남긴다
   *   초대 기록은 모두 초대 행을 가리키고(targetType 'invitation') 초대가 만들어진 뒤에 생기므로 이 범위 밖에는 이 주소가 담긴 초대 기록이 없다.
   *   (초대 행을 지우는 경로는 메일 작업을 넣지 못한 초대 정리뿐인데, 그때 그 초대의 생성 기록도 함께 지운다)
   *   payload.email이 정확히 같은 행만 바꾼다 (이메일 비교는 invitation.service.ts 상단 [이메일 비교]와 같이 문자열이 정확히 같은지).
   * [바꾸는 방법 — 고른 뒤 기본 키로]
   *   일반 조회(잠그지 않음)로 id를 고른 뒤 그 id만 UPDATE한다. 조건(워크스페이스·시각 범위)으로 바로 UPDATE하면 그 범위의 인덱스 행을
   *   모두 잠가, 같은 워크스페이스에 새 활동 기록을 넣는 다른 요청까지 이 트랜잭션이 끝날 때까지 기다리게 된다.
   *   JSON_SET은 payload의 email 칸만 바꾸고 나머지(role·reason 등)는 그대로 둔다.
   * [남는 것 (한계)]
   *   - 지금 계정 이메일만 바꾼다. 이메일을 바꾸기 전 주소로 받은 초대의 기록은 그 주소가 남는다 (그 주소는 이미 이 계정의 것이 아니고,
   *     다른 사람이 그 주소로 가입했을 수도 있어 이 계정의 것인지 가릴 수 없다).
   *   - 초대 행(invitations.email)은 바꾸지 않는다. 대기 중인 이메일 초대는 같은 주소로 새로 가입한 사람이 수락할 수 있어야 하고
   *     (대기 중 UID 초대는 그 계정만 수락할 수 있어 탈퇴 때 취소한다),
   *     재발송 간격·하루 상한도 이 주소 기준이다. 초대 목록(MANAGER 이상)에는 주소가 그대로 보인다.
   *   - 아직 대기 중인 초대에 나중에 생기는 기록(같은 주소로 새로 가입한 사람의 수락 등)에는 그 사람의 주소가 남는다 (그 사람의 기록이다).
   */
  private async anonymizeInvitationEmails(
    tx: Prisma.TransactionClient,
    email: string,
    replacement: string,
  ): Promise<void> {
    const invitations = await tx.invitation.findMany({
      where: { email },
      select: { workspaceId: true, email: true, createdAt: true },
    });
    // 워크스페이스마다 이 주소(정확히 같은 문자열)로 온 가장 이른 초대 시각
    const since = new Map<bigint, Date>();
    for (const inv of invitations) {
      if (inv.email !== email) continue;
      const prev = since.get(inv.workspaceId);
      if (!prev || inv.createdAt < prev) since.set(inv.workspaceId, inv.createdAt);
    }
    if (since.size === 0) return;

    const rows = await tx.activityLog.findMany({
      where: {
        OR: [...since].map(([workspaceId, from]) => ({ workspaceId, createdAt: { gte: from } })),
        action: { in: INVITATION_ACTIONS_WITH_EMAIL },
        targetType: 'invitation',
      },
      select: { id: true, payload: true },
    });
    const ids = rows
      .filter((r) => {
        const p = r.payload;
        return p !== null && typeof p === 'object' && !Array.isArray(p) && p.email === email;
      })
      .map((r) => r.id);
    if (ids.length === 0) return;
    await tx.$executeRaw`
      UPDATE activity_logs SET payload = JSON_SET(payload, '$.email', ${replacement})
      WHERE id IN (${Prisma.join(ids)})`;
  }

  /**
   * 탈퇴 트랜잭션에서 먼저 잠글 워크스페이스의 내부 ID 목록 (id 오름차순, 중복 없음)
   *   - 내가 OWNER인(삭제되지 않은) 워크스페이스: 유일한 OWNER 여부를 확인하려고
   *   - 내가 보낸 대기 중 초대가 있는 워크스페이스: 그 초대를 취소하려고.
   *     초대를 바꾸는 다른 경로(발송·수락·멤버 변경)가 "워크스페이스 행 → 초대 행" 순서로 잠그므로 탈퇴도 같은 순서를 지킨다.
   *     (invitation.service.ts 상단 [잠금 순서])
   *   - 내가 멤버인 워크스페이스(삭제된 곳 포함): 워크스페이스마다 member.withdrawn 활동 기록을 남기려고 (recordWithdrawnMemberships).
   *     활동 기록 INSERT는 외래 키 확인으로 그 워크스페이스 행에 공유 잠금을 건다. 잠그지 않은 채 사용자 행·내 멤버 행을 쥐고
   *     그 잠금을 기다리면, 같은 워크스페이스에서 나를 내보내는 요청(워크스페이스 행 FOR UPDATE → 내 멤버 행)과 순서가 엇갈려
   *     서로를 기다린다. 미리 FOR UPDATE로 잡으면 둘은 워크스페이스 행에서 줄을 서고, 뒤에 온 내보내기는 탈퇴가 지운 멤버 행을 보고 404로 끝난다.
   *     (담당 프로젝트의 project.assignee_removed 기록도 같은 워크스페이스 행에 공유 잠금을 걸므로 함께 순서가 맞는다)
   */
  private async workspaceIdsToLock(userId: bigint): Promise<bigint[]> {
    // 내가 멤버인 모든 워크스페이스 (OWNER인 곳도 여기에 들어간다. 삭제된 곳도 넣는다 — 담당 프로젝트 기록이 그 행에도 공유 잠금을 걸 수 있다)
    const [memberOf, invited] = await Promise.all([
      this.prisma.workspaceMember.findMany({
        where: { userId },
        select: { workspaceId: true },
      }),
      this.prisma.invitation.findMany({
        where: { invitedById: userId, status: 'PENDING', expiresAt: { gt: new Date() } },
        select: { workspaceId: true },
        distinct: ['workspaceId'],
      }),
    ]);
    const ids = new Set([...memberOf, ...invited].map((r) => r.workspaceId));
    return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /**
   * 탈퇴 트랜잭션. lockIds(미리 읽은 "내가 OWNER인 워크스페이스" + "내가 보낸 대기 중 초대가 있는 워크스페이스")를 잠그고
   * 유일한 OWNER 여부를 확인한 뒤 탈퇴 처리한다.
   * 잠근 뒤 다시 확인한 목록에 lockIds에 없는 워크스페이스가 있으면 아무것도 바꾸지 않고 false를 돌려준다 (다시 시도).
   * 실패: 409 SOLE_WORKSPACE_OWNER
   *
   * [잠금 순서: 워크스페이스 행 → 사용자 행 → 내 멤버 행]
   *   - 워크스페이스 행: 멤버 역할 변경·내보내기(workspace.service.ts)와 같은 잠금 대상이다.
   *     그쪽은 "워크스페이스 행 → 멤버 행 → (활동 기록의 작성자 FK 확인으로) 사용자 행" 순서로 잠근다.
   *     탈퇴도 워크스페이스 행을 가장 먼저 잡아야, 내가 다른 탭에서 멤버 역할을 바꾸는 요청과 엇갈리지 않는다.
   *     (사용자 행을 먼저 잡으면 "사용자 → 워크스페이스"와 "워크스페이스 → 사용자"가 서로를 기다리게 된다)
   *     여러 개를 잠글 때는 id 순서로 잠가, 같은 워크스페이스의 OWNER 두 명이 동시에 탈퇴해도 순서가 엇갈리지 않는다.
   *   - 사용자 행: 로그인·토큰 회전과 순서를 맞춘다 (token.service.ts의 lockUser).
   *     사용자 행을 잠그는 다른 경로(로그인·회전·비밀번호 재설정 등)는 워크스페이스 행을 잠그지 않으므로,
   *     워크스페이스 행 다음에 잠가도 엇갈리지 않는다.
   *   - 내 멤버 행: 확인이 끝난 뒤 지우기 전까지 내 멤버십이 새로 생기지 않게 막는다 (아래 3) 참고)
   *
   * [잠글 목록을 트랜잭션 밖에서 읽는 이유]
   *   MySQL 기본 격리 수준(REPEATABLE READ)은 트랜잭션의 첫 일반 조회 시점에 스냅샷을 만들고, 이후 일반 조회는 그 스냅샷을 본다.
   *   잠그기 전에 트랜잭션 안에서 목록을 읽으면, 잠금을 기다리는 동안 다른 요청이 커밋한 강등·탈퇴를 OWNER 수에서 보지 못한다.
   *   그래서 트랜잭션 안에서는 잠금(FOR UPDATE)을 모두 잡은 뒤에 처음으로 일반 조회를 한다.
   *   (멤버 행을 먼저 잠가 목록을 읽는 방법은 "멤버 행 → 워크스페이스 행" 순서가 되어, 역할 변경과 엇갈린다)
   */
  private async withdrawInTx(
    user: Pick<User, 'id' | 'publicId' | 'tokenVersion'>,
    lockIds: bigint[],
    now: Date,
  ): Promise<boolean> {
    const userId = user.id;
    // 하나라도 실패하면 전부 취소되도록 트랜잭션으로 묶는다 (반쯤 탈퇴된 상태 방지)
    return this.prisma.$transaction(async (tx) => {
      // 1) 워크스페이스 행 → 사용자 행 잠금
      if (lockIds.length > 0) {
        // Prisma.join: 배열을 "?, ?, ?" 자리 표시자로 펼친다 (값은 SQL에 직접 들어가지 않는다)
        await tx.$queryRaw`
          SELECT id FROM workspaces WHERE id IN (${Prisma.join(lockIds)}) ORDER BY id FOR UPDATE`;
      }
      await this.tokens.lockUser(tx, userId);
      // 2) 내 멤버 행 잠금. 이 사용자의 멤버십을 새로 추가하는 요청(워크스페이스 생성·초대 수락)은
      //    이 트랜잭션이 끝날 때까지 기다린다. 그래서 3)에서 확인한 목록과 4)에서 지우는 행이 어긋나지 않는다.
      //    기다린 뒤에는 그 요청들이 사용자 행을 공유 잠금으로 다시 읽어 탈퇴를 보고 아무것도 만들지 않는다
      //    (access.service.ts assertActiveUser).
      await tx.$queryRaw`SELECT id FROM workspace_members WHERE user_id = ${userId} FOR UPDATE`;

      // 3) 잠근 뒤 처음 하는 일반 조회라, 앞선 요청이 커밋한 역할 변경·탈퇴까지 반영된 값을 본다.
      //    _count + where: 조건에 맞는 관계 행 개수만 세는 Prisma 기능 (행을 다 가져오지 않음)
      //    [OWNER 수는 "활동할 수 있는" OWNER만 센다 (ACTIVE이고 탈퇴하지 않은 계정)]
      //      정지(SUSPENDED)된 계정은 로그인 확인(jwt-auth.guard.ts)에서 거절되어 역할 관리·결제 확정·워크스페이스 삭제 등을
      //      할 수 없다. 다른 OWNER가 정지된 계정뿐인데 내가 탈퇴하면, OWNER 행은 남아도 워크스페이스를 관리할 사람이 없어진다.
      //      그래서 정지된 OWNER는 "다른 OWNER"로 치지 않는다 (workspace.service.ts assertNotLastOwner와 같은 기준).
      //      나는 아래 4)의 조건(ACTIVE)을 통과해야 탈퇴되므로 보통 이 수에 들어가 있고, "1명" = 나뿐이라는 뜻은 그대로다.
      //      다른 OWNER의 탈퇴는 이 워크스페이스 행을 FOR UPDATE로 먼저 잡으므로(1)), 잠근 뒤 읽은 이 값에 이미 반영돼 있다.
      const owned = await tx.workspaceMember.findMany({
        where: { userId, role: 'OWNER', workspace: { deletedAt: null } },
        select: {
          workspaceId: true,
          workspace: {
            select: {
              name: true,
              _count: {
                select: {
                  members: {
                    where: { role: 'OWNER', user: { status: 'ACTIVE', deletedAt: null } },
                  },
                },
              },
            },
          },
        },
      });
      // 잠그지 않은 워크스페이스의 OWNER 수는 지금 세어도 다른 요청이 바로 바꿀 수 있어 믿을 수 없다 → 다시 시도
      if (owned.some((m) => !lockIds.includes(m.workspaceId))) return false;
      // 속한 워크스페이스마다 탈퇴 기록을 남기므로(recordWithdrawnMemberships) 그 워크스페이스 행도 모두 잠갔어야 한다
      // (workspaceIdsToLock 주석). 목록을 읽은 뒤 잠그기 전에 새로 멤버가 된 곳이 있으면 다시 시도한다.
      // 2)에서 내 멤버 행과 사용자 행을 잠갔으므로, 이 목록은 아래 4)에서 지울 때까지 바뀌지 않는다
      const memberships = await tx.workspaceMember.findMany({
        where: { userId },
        select: { workspaceId: true, role: true, workspace: { select: { deletedAt: true } } },
        orderBy: { workspaceId: 'asc' },
      });
      if (memberships.some((m) => !lockIds.includes(m.workspaceId))) return false;

      // 활동할 수 있는 다른 OWNER가 있는 워크스페이스는 내가 빠져도 "OWNER 최소 1명" 규칙이 지켜지므로 괜찮다.
      // "1 이하"로 보는 이유: 그 사이 내 계정이 정지됐으면 나도 수에서 빠져 0이 될 수 있다 (그때도 다른 OWNER가 없다는 뜻이다.
      // 어차피 4)의 ACTIVE 조건에 걸려 탈퇴되지 않지만, 판단 기준을 "나 말고 활동할 수 있는 OWNER가 있는가"로 맞춘다)
      const sole = owned.filter((m) => m.workspace._count.members <= 1);
      if (sole.length > 0) {
        throw new AppException(
          'SOLE_WORKSPACE_OWNER',
          '내가 혼자 대표인 작업실이 있어서 탈퇴할 수 없어요. 대표를 넘기거나 작업실을 지워 주세요.',
          sole.map((m) => m.workspace.name),
        );
      }

      // 4) 탈퇴 처리. 본인 확인(withdraw의 confirmOwner) 뒤에 계정 정보가 바뀌었거나 이미 탈퇴·정지됐으면 하지 않는다
      //    (withdraw 주석 [본인 확인을 먼저 하는 이유]). 사용자 행은 1)에서 잠갔으므로 이 조건은 최신 값으로 확인된다.
      //    예외를 던지면 이 트랜잭션 전체가 취소되어 아무것도 바뀌지 않는다.
      //    바꾸기 전의 이메일은 활동 기록의 초대 이메일을 익명화할 때 쓴다 (anonymizeInvitationEmails). 사용자 행을 잠근 뒤라
      //    (이 트랜잭션은 READ COMMITTED) 이메일 변경 확인이 먼저 끝났으면 바뀐 주소를 본다.
      const { email: originalEmail, name: originalName } = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { email: true, name: true },
      });
      const anonymizedEmail = withdrawnEmail(user.publicId);
      const { count } = await tx.user.updateMany({
        where: { id: userId, tokenVersion: user.tokenVersion, status: 'ACTIVE', deletedAt: null },
        data: {
          status: 'WITHDRAWN',
          deletedAt: now,
          email: anonymizedEmail,
          name: WITHDRAWN_NAME,
          phone: null,
          // 프로필(별명·직함·소개·연락처·사진)도 지운다: 탈퇴한 사람의 연락처와 얼굴이 남은 팀원 화면에 계속 보이지 않게
          nickname: null,
          title: null,
          bio: null,
          contacts: Prisma.DbNull,
          avatar: null,
          banner: null,
          bannerColor: null,
          passwordHash: null,
          // 아래에서 메일 링크를 모두 지운다. 큐에 남은 이메일 변경 확인 작업도 다른 취소와 같은 기준(세대 번호)으로 걸러지게 올린다
          // (워커는 탈퇴한 계정에도 보내지 않지만, 취소 기준을 한 가지로 맞춰 둔다. auth.service.ts deliverChangeEmail)
          emailChangeSeq: { increment: 1 },
        },
      });
      if (count === 0) throw accountChanged();
      await this.keepBillingCounterparty(
        tx,
        userId,
        user.publicId,
        originalEmail,
        originalName,
        now,
      );
      // 구독의 결제 수단(빌링키)은 바로 비운다: 탈퇴한 계정으로는 다시 결제하지 않는다 (구독 상태는 결제 점검이 끝냄, billing.service.ts renew)
      await tx.subscription.updateMany({ where: { userId }, data: { billingKeyEnc: null } });
      await tx.workspaceMember.deleteMany({ where: { userId } });
      await tx.workspaceInviteLink.updateMany({
        where: { createdById: userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      // 활동 기록에 남길 사람: 위에서 바꾼 탈퇴 표시 이름 그대로 (다시 읽지 않는다)
      const withdrawn = { userId, publicId: user.publicId, name: WITHDRAWN_NAME };
      await this.recordWithdrawnMemberships(tx, withdrawn, memberships);
      await this.recordWithdrawnAssignees(tx, withdrawn);
      await this.anonymizeInvitationEmails(tx, originalEmail, anonymizedEmail);
      // 나에게 온 대기 중 UID 초대를 취소한다. 그 계정만 수락할 수 있는 초대라 탈퇴하면 쓸 곳이 없다 (invitation-rules.ts isInvitationRecipient)
      // 만료된 초대는 EXPIRED 이력을 그대로 두고, 취소한 초대마다 활동 기록을 남긴다 (invitation-cleanup.service.ts revokeReceivedBy)
      await this.invitationCleanup.revokeReceivedBy(tx, {
        inviteeId: userId,
        reason: 'invitee_withdrawn',
      });
      await tx.projectMember.deleteMany({ where: { userId } });
      await tx.authProvider.deleteMany({ where: { userId } });
      await tx.emailToken.deleteMany({ where: { userId } });
      // 내가 보낸 대기 중 초대를 모든 워크스페이스에서 취소한다. 그 워크스페이스 행은 1)에서 이미 잠갔다.
      // (목록을 읽은 뒤 새로 보낸 초대가 잠그지 않은 워크스페이스에 있으면 순서가 어긋날 수 있지만, 그때 생기는 교착은
      //  위 withdraw의 재시도(isRetryableTxError)가 처음부터 다시 처리한다)
      await this.invitationCleanup.revokeSentBy(tx, {
        inviterId: userId,
        actorId: userId,
        reason: 'inviter_withdrawn',
        scope: {},
      });
      // 내 앱 안 알림도 지운다. 위의 기록들이 알림을 만든 뒤라야 남는 것이 없다 (본인이 한 일이라 보통 나에게는 만들지 않지만)
      await this.notifications.removeForUser(tx, userId);
      // 내가 보낸 쪽지 본문을 지우고('삭제된 쪽지예요'로 남김) 내 차단 목록도 지운다 (schema.prisma "사용자 사이 쪽지" 보관 규칙).
      // 신고 기록의 본문 사본은 운영 처리 근거라 남긴다
      await tx.directMessage.updateMany({
        where: { senderId: userId, deletedAt: null },
        data: { body: '', deletedAt: new Date() },
      });
      await tx.userBlock.deleteMany({
        where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
      });
      // 친구 관계(요청 포함)도 지운다: 탈퇴한 사람이 남의 친구 목록·요청함에 남지 않게
      await tx.friendship.deleteMany({
        where: { OR: [{ userAId: userId }, { userBId: userId }] },
      });
      // 모든 세션을 끝내면서 refresh 토큰 행(로그인 기기의 IP·User-Agent)도 지운다 (token.service.ts deleteAllForUser)
      await this.tokens.deleteAllForUser(userId, tx);
      // 이후 이 사용자의 Access Token은 JwtAuthGuard의 상태 검사(deletedAt)에서 바로 막힌다
      return true;
    }, SESSION_TX_OPTIONS);
  }
}

const passwordAlreadySet = () =>
  new AppException(
    'PASSWORD_ALREADY_SET',
    '이미 비밀번호가 있는 계정이에요. 비밀번호 변경을 이용해 주세요.',
  );

// 비밀번호 변경·설정 중 계정 정보가 바뀌어(비밀번호 재설정·변경, 세션 종료, 탈퇴 등) 이 요청의 로그인이 더 이상 유효하지 않음.
// 같은 세션이 방금 비밀번호를 바꿔서 생긴 경우면 me.controller.ts의 필터가 409 PASSWORD_ALREADY_CHANGED로 바꾼다
const accountChanged = () =>
  new AppException('UNAUTHORIZED', '계정 정보가 바뀌었어요. 다시 로그인해 주세요.');

// 프로필·설정을 바꾸는 사이 탈퇴·정지된 계정 (JwtAuthGuard가 탈퇴한 계정의 요청에 주는 401과 같은 응답)
const notLoggedIn = () =>
  new AppException('UNAUTHORIZED', '로그인 정보가 올바르지 않아요. 다시 로그인해 주세요.');
