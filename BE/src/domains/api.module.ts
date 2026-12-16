// 모든 도메인의 API 컨트롤러를 한 곳에 등록하는 모듈. (Flask에서 도메인별 Blueprint를 앱에 등록하던 부분)
// 컨트롤러 파일 자체는 각 도메인 폴더(domains/<도메인>/*.controller.ts)에 있다.
//
// [왜 한 곳에 모으나?]
//   - app.module.ts는 이 ApiModule 하나만 import하면 된다.
//     새 도메인(workspaces, projects 등)이 생겨도 app.module.ts는 건드리지 않고
//     이 파일의 CONTROLLERS 배열에 한 줄만 추가하면 된다.
//   - 전체 URL 목록을 아래 표에서 한눈에 볼 수 있다.
//
// [최종 URL = /api (main.ts) + /v1 (버전) + 컨트롤러 경로 + 메서드 경로]
//   /api  /v1  /auth  /signup               POST  이메일 가입
//   /api  /v1  /auth  /verify-email         POST  이메일 인증 완료
//   /api  /v1  /auth  /verify-email/resend  POST  인증 메일 재발송
//   /api  /v1  /auth  /login                POST  로그인 (refresh 쿠키 발급)
//   /api  /v1  /auth  /refresh              POST  Access Token 재발급
//   /api  /v1  /auth  /logout               POST  로그아웃
//   /api  /v1  /auth  /password/forgot      POST  비밀번호 재설정 메일
//   /api  /v1  /auth  /password/reset       POST  비밀번호 재설정
//   /api  /v1  /auth  /change-email/confirm POST  이메일 주소 변경 확인 (메일 링크의 token)
//   /api  /v1  /auth  /oauth/:provider      GET   소셜 로그인 시작 (google → 제공자로 302)
//   /api  /v1  /auth  /oauth/:provider/callback  GET  제공자 콜백 → 프론트 /oauth/callback 으로 302
//   /api  /v1  /me                          GET   내 정보 + 소속 워크스페이스
//   /api  /v1  /me                          PATCH 이름·전화번호 수정
//   /api  /v1  /me                          DELETE 회원 탈퇴
//   /api  /v1  /me    /password             PATCH 비밀번호 변경 ( POST 비밀번호 없는 계정의 비밀번호 설정 )
//   /api  /v1  /me    /email                POST  이메일 주소 변경 요청 (새 주소로 확인 링크)
//   /api  /v1  /me    /sessions             GET·DELETE  로그인된 기기 목록 / 지금 기기 빼고 모두 로그아웃
//   /api  /v1  /me    /sessions/:id         DELETE 그 기기 로그아웃
//   /api  /v1  /me    /providers            GET   연결된 소셜 계정
//   /api  /v1  /me    /providers/:provider  POST·DELETE  로그인 중 연결 시작(구글 주소 반환) / 연결 해제
//   /api  /v1  /me    /invitations          GET   나에게 온 대기 중 초대
//   /api  /v1  /me    /invitations/:iid/accept|decline  POST  초대 수락·거절
//   /api  /v1  /me    /notifications        GET   내 알림 (?page=&size=&unread=true, meta.unread)
//   /api  /v1  /me    /notifications/read   POST  읽음 처리 ({ ids? } 없으면 모두)
//   /api  /v1  /me    /events/ticket        POST  실시간 연결 티켓 (30초)
//   /api  /v1  /me    /trash/workspaces     GET   휴지통: 내가 OWNER인 지운 작업실 (30일 안)
//   /api  /v1  /me    /export               GET   내 데이터 내보내기 (ZIP)
//   /api  /v1  /me    /codes                POST·GET  코드 등록(프로모션 코드·제품 키, 받을 작업실) / 내가 등록한 코드
//   /api  /v1  /events                      GET   실시간 연결 (text/event-stream, ?ticket=, 로그인 헤더 불필요)
//   /api  /v1  /users /by-uid/:uid          GET   UID로 사람 찾기 (uid·보이는 이름·사진만)
//   /api  /v1  /workspaces                  POST·GET     생성 / 내 목록
//   /api  /v1  /workspaces/:wid             GET·PATCH·DELETE  상세 / 수정 / 삭제
//   /api  /v1  /workspaces/:wid/restore     POST         지운 작업실 되살리기 (30일 안, OWNER)
//   /api  /v1  /workspaces/:wid/members     GET          멤버 목록
//   /api  /v1  /workspaces/:wid/members/:uid  PATCH·DELETE 역할 변경 / 제거·나가기
//   /api  /v1  /workspaces/:wid/transfer-ownership  POST  OWNER 넘기기 (내 강등·나가기 포함)
//   /api  /v1  /workspaces/:wid/leave       POST         나가기 (OWNER가 아니거나 다른 OWNER가 있을 때)
//   /api  /v1  /workspaces/:wid/bans        GET·POST     차단 목록 / 차단(내보내기 + 다시 못 들어옴) ( /bans/:uid DELETE 풀기 )
//   /api  /v1  /workspaces/:wid/invite-links  GET·POST   초대 링크 목록·만들기 ( /invite-links/:lid DELETE 취소 )
//   /api  /v1  /invite-links/:code          GET          초대 링크 미리보기 (로그인 없이) ( /invite-links/:code/join POST 들어오기 )
//   /api  /v1  /workspaces/:wid/notification-setting  GET·PUT  내 알림 단계 ALL | MENTIONS | MUTE
//   /api  /v1  /workspaces/:wid/activities  GET   워크스페이스 활동 기록 (?action=&scope=&from=&to=)
//   /api  /v1  /workspaces/:wid/invitations POST·GET     멤버 초대 / 목록(?status=)
//   /api  /v1  /workspaces/:wid/invitations/bulk  POST  여러 이메일 일괄 초대
//   /api  /v1  /workspaces/:wid/invitations/:iid  DELETE 초대 취소
//   /api  /v1  /invitations/:token          GET   초대 정보 (로그인 불필요)
//   /api  /v1  /invitations/:token/accept|decline  POST  초대 수락·거절
//   /api  /v1  /me    /client-projects      GET   광고주로 참여한 프로젝트
//   /api  /v1  /workspaces/:wid/projects    POST·GET     프로젝트 생성 / 목록(검색·상태·납기·담당자 필터·페이지)
//   /api  /v1  /projects/:pid               GET·PATCH    상세 / 수정
//   /api  /v1  /projects/:pid/status        POST  상태 변경
//   /api  /v1  /projects/:pid/archive       POST  보관
//   /api  /v1  /projects/:pid/unarchive     POST  보관 해제
//   /api  /v1  /projects/:pid/members       GET   담당자·광고주 목록
//   /api  /v1  /projects/:pid/assignees     POST  담당자 배정  ( /:uid DELETE 해제 )
//   /api  /v1  /projects/:pid/clients/invitations  POST·GET  광고주 초대 / 목록(?status=) ( /:iid DELETE 취소 )
//   /api  /v1  /projects/:pid/clients/:uid  DELETE 광고주 제외
//   /api  /v1  /projects/:pid/brief         GET·PUT  최신 브리프 / 저장(새 버전)
//   /api  /v1  /projects/:pid/brief/versions  GET  버전 목록 ( /:v 특정 버전 )
//   /api  /v1  /projects/:pid/brief/diff    GET   두 버전 비교 (?from=&to=)
//   /api  /v1  /projects/:pid/brief/versions/:v/restore|confirm  POST  과거 버전 복원(새 버전) / 광고주 확인
//   /api  /v1  /projects/:pid/files         POST·GET  업로드(multipart) / 목록
//   /api  /v1  /files/:fid/download         GET   서명 URL 발급 (10분)
//   /api  /v1  /files/:fid/content          GET   파일 내용 (서명 URL 전용, 로그인 불필요)
//   /api  /v1  /files/:fid                  DELETE 삭제 (자료 파일은 휴지통으로)
//   /api  /v1  /projects/:pid/trash         GET   휴지통: 30일 안에 지운 자료 파일
//   /api  /v1  /files/:fid/restore          POST  휴지통의 자료 파일 되살리기
//   /api  /v1  /client-errors               POST  화면 오류 보고 (로그인 불필요)
//   /api  /v1  /projects/:pid/activities    GET   프로젝트 활동 기록 (광고주는 일부만)
//   /api  /v1  /projects/:pid/drafts        POST·GET  AI 시안 생성 요청 / 시안 묶음 목록
//   /api  /v1  /projects/:pid/drafts/estimate  GET  생성 전 예상 사용량·크레딧
//   /api  /v1  /drafts/:did                 GET   시안 묶음 ( /versions POST 수정 시안, /archive POST 보관 )
//   /api  /v1  /draft-versions/:vid         GET   버전 상세 (생성 상태·이미지·승인)
//   /api  /v1  /draft-versions/:vid/retry|cancel|review|request-changes|approve  POST  재시도·생성 취소·검토 요청·수정 요청·승인
//   /api  /v1  /draft-versions/:vid/comments  GET·POST  의견 ( /draft-comments/:cid DELETE 삭제 )
//   /api  /v1  /me/usage                    GET   내 계정 월별 AI 사용량 (?month=YYYY-MM, 대표인 작업실 전부, 적용 중인 한도·단가 포함)
//   /api  /v1  /me/usage/entries            GET   사용량 원장 상세 내역 (?month=&page=&size=)
//   /api  /v1  /me/usage/entries.csv        GET   한 달치 원장 CSV (UTF-8 BOM)
//   /api  /v1  /ai-models                   GET   시안을 만들 때 고를 AI 모델 (켜진 것, 단가 없이)
//   /api  /v1  /me/billing                  GET   내 계정 자동결제 구독 ( /subscribe·/card·/cancel·/resume POST 구독·카드 바꾸기·해지·해지 취소 )
//   /api  /v1  /billing/webhooks/toss       POST  결제사 알림 (로그인 불필요, 결제사에 다시 물어 확인)
//   /api  /v1  /projects/:pid/deliveries    POST·GET  납품 회차 생성 / 목록
//   /api  /v1  /deliveries/:did             GET·PATCH·DELETE  납품 회차 / 준비 중 회차 제목·설명 수정 / 준비 중 회차 폐기
//   /api  /v1  /deliveries/:did/files|send  POST  파일 추가(multipart) / 납품
//   /api  /v1  /deliveries/:did/download    GET   회차 파일 전체 ZIP 서명 URL 발급 (10분)
//   /api  /v1  /deliveries/:did/content     GET   회차 ZIP 내용 (서명 URL 전용, 로그인 불필요)
//   /api  /v1  /deliveries/:did/comments    GET·POST  회차 의견 목록·남기기 ( /delivery-comments/:cid DELETE 지우기 )
//   /api  /v1  /deliveries/:did/accept|request-revision  POST  수령 확인·수정 요청 (광고주)
//   /api  /v1  /deliveries/:did/share-links POST  납품 공유 링크 ( /draft-versions/:vid/share-links 승인 시안 )
//   /api  /v1  /projects/:pid/share-links   GET   공유 링크 목록 ( /share-links/:sid DELETE 취소 )
//   /api  /v1  /shared/:token               GET   공유 링크 열람 (로그인 불필요, 비밀번호 링크는 X-Share-Access 헤더)
//   /api  /v1  /shared/:token/unlock        POST  공유 링크 비밀번호 확인 → 열람 토큰 (로그인 불필요)
//   /api       /health                      GET   헬스체크 (버전 없음)
//   /api/docs                                     Swagger 문서 (production 제외)
//   컨트롤러의 @Controller('auth')에는 "/api", "/v1"을 다시 쓰지 않는다.
//   중복으로 쓰면 /api/v1/api/auth/... 같은 주소가 된다.
//
// [새 도메인 추가하는 법] 예: deliveries (납품, 3차)
//   1) domains/deliveries/delivery.schema.ts   요청 DTO
//   2) domains/deliveries/delivery.service.ts 로직 → domains/services.module.ts의 SERVICES에 등록
//   3) domains/deliveries/deliveries.controller.ts
//   4) 이 파일의 CONTROLLERS에 DeliveriesController 추가 + 위 URL 표에 한 줄씩 추가
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MulterModule } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { Env } from '../core/config/env.validation';
import { ActivityLogsController } from './activities/activity-logs.controller';
import { AuthCookies } from './auth/auth-cookies';
import { AuthController } from './auth/auth.controller';
import { OAuthController } from './auth/oauth.controller';
import { BillingController, BillingWebhookController } from './billing/billing.controller';
import { BriefsController } from './briefs/briefs.controller';
import { DeliveriesController } from './deliveries/deliveries.controller';
import { QuotesController } from './quotes/quotes.controller';
import { DraftsController } from './drafts/drafts.controller';
import { ErrorReportsController } from './error-reports/error-reports.controller';
import { FilesController } from './files/files.controller';
import { HealthController } from './health/health.controller';
import { InvitationsController } from './invitations/invitations.controller';
import { MeController } from './users/me.controller';
import { UsersController } from './users/users.controller';
import { NotificationsController } from './notifications/notifications.controller';
import { SiteNoticesController } from './site-notices/site-notices.controller';
import { MessagesController } from './messages/messages.controller';
import { FriendsController } from './messages/friends.controller';
import { ProjectsController } from './projects/projects.controller';
import {
  RedeemCodesController,
  MyPlanController,
  WorkspaceLicenseController,
} from './redeem-codes/redeem-codes.controller';
import { ShareLinksController } from './share-links/share-links.controller';
import { UsageController } from './usage/usage.controller';
import { AiModelsController } from './ai-models/ai-models.controller';
import { WorkspacesController } from './workspaces/workspaces.controller';
import { InviteLinksController } from './workspaces/invite-links.controller';

const CONTROLLERS = [
  AuthController, // /auth/...         인증
  OAuthController, // /auth/oauth/... 소셜 로그인
  MeController, // /me/...           내 정보, 나에게 온 초대
  UsersController, // /users/...     UID로 사람 찾기
  RedeemCodesController, // /me/codes   코드 등록 (코드 관리는 로컬 관리자 서버 src/admin에만)
  MyPlanController, // /me/license·/me/benefits   내 계정 라이선스·코드 혜택 (요금제는 계정 단위)
  WorkspaceLicenseController, // /workspaces/:wid/license    작업실에 적용되는 판 (= 대표의 계정 라이선스)
  BillingController, // /me/billing    내 계정 자동결제 구독 (PRO 월 구독)
  BillingWebhookController, // /billing/webhooks/toss   결제사 알림 (로그인 없음)
  WorkspacesController, // /workspaces/... 워크스페이스·멤버·초대 관리
  InviteLinksController, // /invite-links/:code 초대 링크 미리보기·들어오기
  InvitationsController, // /invitations/... 메일 링크 초대 조회·수락
  ProjectsController, // /workspaces/:wid/projects, /projects/... 프로젝트·참여자·광고주 초대
  BriefsController, // /projects/:pid/brief/... 브리프
  FilesController, // /projects/:pid/files, /files/... 파일
  ActivityLogsController, // /projects/:pid/activities, /workspaces/:wid/activities 활동 기록
  NotificationsController, // /me/notifications, /me/events/ticket, /events 앱 안 알림·실시간 신호
  SiteNoticesController, // /me/site-notices, /site-notice-images/:id 관리자가 쓴 사이트 공지 (홈 띠·창)
  MessagesController, // /me/messages/* 사용자 사이 쪽지·차단·신고
  FriendsController, // /me/friends·/me/presence 친구·접속 상태
  DraftsController, // /projects/:pid/drafts, /drafts/..., /draft-versions/... AI 시안 (2차)
  UsageController, // /me/usage 내 계정 AI 사용량
  AiModelsController, // /ai-models 시안을 만들 때 고를 AI 모델
  DeliveriesController, // /projects/:pid/deliveries, /deliveries/... 납품 (3차)
  QuotesController, // /projects/:pid/quote(·/send), /projects/:pid/ai-cost 견적서·AI 비용
  ShareLinksController, // /.../share-links, /shared/:token 공유 링크 (3차)
  ErrorReportsController, // /client-errors 화면 오류 수집 (조회 API 없음, 운영자는 DB로 본다)
  HealthController, // /health         헬스체크
];

@Module({
  imports: [
    // 파일 업로드(FileInterceptor) 설정. 업로드 컨트롤러가 이 모듈에 있으므로 여기서 등록한다
    MulterModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        // 메모리에 받는다: 형식 판별·썸네일 생성에 바이트가 필요하고, 20MB 제한이라 부담이 작다
        storage: memoryStorage(),
        // 한도를 넘으면 multer가 읽는 도중 끊는다. 파일 크기 초과는 413(FILE_TOO_LARGE), 나머지는 400
        // 업로드 폼은 file 1개 + kind 1개뿐이라, 텍스트 필드·파트 수와 크기도 그에 맞게 작게 제한한다.
        limits: {
          fileSize: config.get('FILE_MAX_BYTES', { infer: true }),
          files: 1,
          fields: 5, // 텍스트 필드 개수
          parts: 6, // 파일 + 텍스트 필드 합계
          fieldSize: 1024, // 텍스트 필드 값 크기 (bytes)
          fieldNameSize: 100,
        },
      }),
    }),
  ],
  controllers: CONTROLLERS,
  // 컨트롤러끼리 같이 쓰는 HTTP 도우미 (서비스가 아니라 쿠키·요청을 다루므로 api 계층에 둔다)
  providers: [AuthCookies],
})
export class ApiModule {}
