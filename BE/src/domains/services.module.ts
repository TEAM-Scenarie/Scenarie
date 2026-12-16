// 모든 도메인의 비즈니스 서비스를 한 곳에 등록하는 모듈.
// 서비스 파일 자체는 각 도메인 폴더(domains/<도메인>/*.service.ts)에 있다.
//
// [@Global()인 이유]
//   컨트롤러는 서비스를 자유롭게 가져다 써야 하고, 도메인을 넘어 서비스끼리도 서로 부른다.
//   (예: auth.service → token.service, 나중에 workspace.service → activity-log.service)
//   도메인마다 모듈을 만들어 imports/exports를 맞추는 대신, 서비스는 전부 여기 한 곳에 등록한다.
//
// [새 서비스 추가하는 법] 예: users
//   1) domains/users/user.service.ts 작성 (@Injectable())
//   2) 아래 SERVICES 배열에 UserService 한 줄 추가
//   → 이제 어느 컨트롤러·서비스에서든 constructor(private readonly users: UserService) 로 주입받을 수 있다
import { Global, Module } from '@nestjs/common';
import { AccessService } from './workspaces/access.service';
import { ActivityLogService } from './activities/activity-log.service';
import { AuthService } from './auth/auth.service';
import { BillingNoticeService } from './billing/billing-notice.service';
import { BillingService } from './billing/billing.service';
import { BriefService } from './briefs/brief.service';
import { DraftReviewService } from './drafts/draft-review.service';
import { DeliveryArchiveService } from './deliveries/delivery-archive.service';
import { DeliveryReminderService } from './deliveries/delivery-reminder.service';
import { DeliveryService } from './deliveries/delivery.service';
import { QuoteService } from './quotes/quote.service';
import { SystemSettingsService } from './system-settings/system-settings.service';
import { SiteNoticeService } from './site-notices/site-notice.service';
import { MessageService } from './messages/message.service';
import { FriendService } from './messages/friend.service';
import { ProfileCardService } from './messages/profile-card.service';
import { PresenceService } from './messages/presence.service';
import { DeliveryCommentService } from './deliveries/delivery-comment.service';
import { DraftService } from './drafts/draft.service';
import { ErrorReportService } from './error-reports/error-report.service';
import { DataExportService } from './users/data-export.service';
import { FileService } from './files/file.service';
import { GenerationService } from './drafts/generation.service';
import { InvitationCleanupService } from './invitations/invitation-cleanup.service';
import { InvitationService } from './invitations/invitation.service';
import { NotificationService } from './notifications/notification.service';
import { RealtimeService } from './notifications/realtime.service';
import { LoginAttemptService } from './auth/login-attempt.service';
import { OAuthProviderService } from './auth/oauth-provider.service';
import { OAuthService } from './auth/oauth.service';
import { ProjectService } from './projects/project.service';
import { RedeemCodeService } from './redeem-codes/redeem-code.service';
import { PlanService } from './plans/plan.service';
import { AiModelService } from './ai-models/ai-model.service';
import { SessionService } from './users/session.service';
import { ShareLinkCleanupService } from './share-links/share-link-cleanup.service';
import { ShareLinkService } from './share-links/share-link.service';
import { TokenService } from './auth/token.service';
import { UsageReportService } from './usage/usage-report.service';
import { UsageService } from './usage/usage.service';
import { UserService } from './users/user.service';
import { TeamRoleService } from './workspaces/team-role.service';
import { WorkspaceService } from './workspaces/workspace.service';
import { InviteLinkService } from './workspaces/invite-link.service';

const SERVICES = [
  // 공통: 다른 서비스들이 가져다 쓰는 것
  AccessService, // 워크스페이스 권한 확인
  ActivityLogService, // 활동 기록
  NotificationService, // 앱 안 알림 (활동 기록이 남을 때 만든다), 실시간 연결 티켓
  RealtimeService, // 실시간 신호(SSE) 연결과 서버 사이 전달 (Redis pub/sub)
  ErrorReportService, // 오류 수집 (화면 오류 보고, 전역 오류 필터의 500)
  // 도메인
  AuthService,
  LoginAttemptService, // 이메일별 로그인 실패 횟수 제한
  TokenService,
  OAuthProviderService, // 소셜 로그인: 제공자 통신
  OAuthService, // 소셜 로그인: 계정 찾기·연결·생성
  UserService,
  SessionService, // 로그인된 기기(세션) 목록·로그아웃
  DataExportService, // 내 데이터 내보내기 (ZIP)
  WorkspaceService,
  InviteLinkService, // 작업실 초대 링크 (디스코드식, 여러 번 쓰는 코드)
  TeamRoleService, // 팀 역할 (꾸밈용, 권한과 관계없음)
  InvitationService,
  InvitationCleanupService, // 초대 권한을 잃은 사람이 보낸 대기 중 초대 정리
  ProjectService,
  BriefService,
  FileService,
  // 2차: AI 시안
  DraftService, // 시안 묶음·버전, 생성 요청
  DraftReviewService, // 검토 요청·수정 요청·승인·의견
  GenerationService, // 생성 작업 처리 (domains/drafts/generation.worker.ts가 호출)
  // 3차: 사용량·정산·납품·공유
  UsageService, // AI 사용량 원장 (예약·확정·반환), 계정별 단가·크레딧
  UsageReportService, // 사용량 원장 상세 내역·CSV
  DeliveryService, // 납품 회차·파일·수령 확인, 준비 중 회차 수정·폐기
  QuoteService, // 견적서(광고주에게 보냄)·프로젝트 AI 비용
  DeliveryCommentService, // 납품 회차 의견 (시안 의견과 같은 규칙, 공개 범위 없음)
  DeliveryArchiveService, // 납품 회차 파일 일괄 다운로드 (ZIP 스트리밍)
  DeliveryReminderService, // 수령 확인 리마인더·자동 수령 확정 (주기 점검·메일 워커가 호출)
  ShareLinkService, // 로그인 없이 보는 공유 링크 (선택적 비밀번호)
  ShareLinkCleanupService, // 공유 대상이 공유할 수 없는 상태가 되면 그 링크 취소 (수정 요청)
  // 코드 등록: 프로모션 코드·제품 키 (사용자 등록 + 로컬 관리자 서버 src/admin의 코드 관리)
  RedeemCodeService,
  PlanService, // 판별 기본 한도·단가·월 가격 (관리자 화면 '요금제')
  AiModelService, // AI 이미지 모델 목록 (시안을 만들 때 고름, 모델별 단가)
  BillingService, // 자동결제 구독 (PRO 월 구독, 결제사 PAYMENT_PROVIDER) + 관리자 환불·목록
  SiteNoticeService, // 사이트 공지 (관리자가 쓰고 사용자 홈에 띄움)
  MessageService, // 사용자 사이 쪽지·차단·신고 (관리자 신고 화면도 쓴다)
  FriendService, // 친구 요청·수락
  ProfileCardService, // 사람 카드 (이름·얼굴에 올리면 뜨는 작은 프로필)
  PresenceService, // 슬랙식 접속 상태 (Redis 신호 + 사람이 정한 상태)
  SystemSettingsService, // 운영 스위치 (새 가입 막기·AI 멈춤·공유 링크 멈춤, 관리자 '긴급 설정')
  BillingNoticeService, // 요금제·결제 안내 (라이선스 끝나 감, 정기결제 사전 고지, 결제됨·실패·만료·해지)
];

@Global()
@Module({
  providers: SERVICES,
  exports: SERVICES,
})
export class ServicesModule {}
