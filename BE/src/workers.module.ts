// 작업 큐 워커 모음. (app.module.ts에서 불러온다)
//
// [새 워커 추가하는 법] 예: 납품 파일 변환 (3차)
//   1) core/infra/queue/queues.ts에 큐 이름 추가 + infra.module.ts에서 registerQueue
//   2) 해당 도메인 폴더에 <이름>.worker.ts 작성 (@Processor)  예) domains/drafts/generation.worker.ts
//   3) 아래 providers에 추가
import { Module } from '@nestjs/common';
import { IdempotencySweeper } from './core/common/idempotency/idempotency.sweeper';
import { NoticeOutboxSweeper } from './core/infra/queue/notice-outbox.sweeper';
import { AuthMailWorker } from './domains/auth/auth-mail.worker';
import { AuthTokenSweeper } from './domains/auth/auth-token-sweeper';
import { BillingNoticeWorker } from './domains/billing/billing-notice.worker';
import { BillingSweeper } from './domains/billing/billing.sweeper';
import { DeliveryNoticeWorker } from './domains/deliveries/delivery-notice.worker';
import { DeliveryReminderSweeper } from './domains/deliveries/delivery-reminder-sweeper';
import { DraftReviewNoticeWorker } from './domains/drafts/draft-review-notice.worker';
import { GenerationSweeper } from './domains/drafts/generation-sweeper';
import { GenerationWorker } from './domains/drafts/generation.worker';
import { InvitationMailWorker } from './domains/invitations/invitation-mail.worker';
import { NotificationSweeper } from './domains/notifications/notification.sweeper';
import { ActivityFanoutSweeper } from './domains/activities/activity-fanout.sweeper';
import { ErrorAlertWorker } from './domains/error-reports/error-alert.worker';
import { TrashSweeper } from './domains/trash/trash.sweeper';
import { RecordRetentionSweeper } from './core/infra/record-retention.sweeper';
import { PiiBackfill } from './core/infra/pii-backfill';
import { PreviewBackfill } from './domains/files/preview-backfill';
import { CrcBackfill } from './domains/files/crc-backfill';

// GenerationSweeper: 큐에서 끝나 버린 생성 작업의 DB 정리 (주기 점검). 워커가 도는 곳에서만 돌면 되므로 여기에 둔다
// DeliveryReminderSweeper: 납품 수령 확인 리마인더·자동 수령 확정 (주기 점검, domains/deliveries/delivery-reminder.service.ts)
// DeliveryNoticeWorker: 그 알림 메일과 납품·결정 알림 메일 발송
// DraftReviewNoticeWorker: 시안 검토 요청 알림 메일 발송 (domains/drafts/draft-review.service.ts deliverNotice)
// NoticeOutboxSweeper: 알림 대기열(notice_outbox)에 남아 있는 알림을 큐에 다시 넣기 (주기 점검, core/infra/queue/notice-outbox.service.ts)
// InvitationMailWorker: 워크스페이스 멤버·광고주 초대 메일 발송 (domains/invitations/invitation.service.ts deliverInvitationMail)
// AuthTokenSweeper: 오래된 refresh·메일 토큰 기록 정리 (주기 점검, domains/auth/auth-token-sweeper.ts)
@Module({
  providers: [
    PiiBackfill, // 시작할 때 아직 암호화되지 않은 개인정보 칸 암호화 (core/infra/pii-backfill.ts)
    CrcBackfill, // 시작할 때 CRC가 없는 예전 납품 파일에 채워 준다. ZIP 이어받기용 (domains/files/crc-backfill.ts, #18)
    PreviewBackfill, // 시작할 때 크게 보기용 이미지가 없는 예전 이미지에 만들어 준다 (domains/files/preview-backfill.ts)
    GenerationWorker,
    GenerationSweeper,
    AuthMailWorker,
    DeliveryReminderSweeper,
    DeliveryNoticeWorker,
    DraftReviewNoticeWorker,
    NoticeOutboxSweeper,
    AuthTokenSweeper,
    IdempotencySweeper, // 기한(24시간)이 지난 중복 방지 기록(idempotency_keys) 정리
    InvitationMailWorker,
    NotificationSweeper, // 90일이 지난 앱 안 알림 정리
    ActivityFanoutSweeper, // 커밋 뒤 나누지 못한 활동 알림 다시 나누기 (domains/activities/activity-fanout.sweeper.ts, #16)
    TrashSweeper, // 휴지통에서 30일이 지난 자료 파일 정리 (저장소 파일까지)
    ErrorAlertWorker, // 처음 보는 오류를 운영자에게 알리는 메일 (ERROR_ALERT_EMAIL)
    BillingSweeper, // 자동결제 구독 갱신·다시 시도·해지 정리 + 요금제·결제 안내 (10분마다, domains/billing)
    BillingNoticeWorker, // 요금제·결제 안내 메일 발송 (domains/billing/billing-notice.service.ts deliver)
    RecordRetentionSweeper, // 보관 기간이 지난 관리자 조회 기록(2년)·탈퇴 거래 상대(5년)·오류 기록(1년) 정리
  ],
})
export class WorkersModule {}
