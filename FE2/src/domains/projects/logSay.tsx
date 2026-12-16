// 활동 기록을 한 문장으로 바꾸는 말투와 짧은 목록. 활동 탭(tabs/Activity)뿐 아니라 홈·작업실 대시보드·벨·날개가 함께 쓴다.
// 왜 따로: 활동 탭 파일에서 가져다 쓰면 CSV 받기·더 보기 같은 탭 전용 코드까지 첫 화면 조각에 묶여, 탭을 열 때 받게 나눌 수 없다
import { dayTime, EDITION, fullDay, periodLabel, stepName, won, type Edition, type Period } from '../../core/labels';
import { PersonName } from '../../core/PersonName';

export type Log = {
  id: string;
  action: string;
  actor: { userId?: string; name: string } | null;
  payload: Record<string, unknown> | null;
  createdAt: string;
  // 프로젝트 기록에서만: 의견 앞부분·AI에게 한 말·파일 이름(text), 만든 시안 사진(images). BE activity-log.service.ts withDetails
  detail?: { text?: string; images?: { fileId: string; hasThumbnail: boolean }[] };
};

/** 기록 이름을 문장으로. 모르는 기록은 이름 그대로 둔다 */
export const SAY: Record<string, string> = {
  'project.created': '프로젝트를 만들었어요',
  'project.updated': '프로젝트 정보를 고쳤어요',
  'project.status_changed': '단계를 바꿨어요',
  'project.archived': '프로젝트를 보관했어요',
  'project.unarchived': '보관을 풀었어요',
  'project.deleted': '프로젝트를 삭제했어요',
  'project.assignee_added': '담당자를 정했어요',
  'project.assignee_removed': '담당자를 뺐어요',
  'brief.saved': '브리프를 저장했어요',
  'brief.confirmed': '브리프를 확인했어요',
  'brief.restored': '예전 브리프로 되돌렸어요',
  'file.uploaded': '자료를 업로드했어요',
  'file.deleted': '자료를 삭제했어요',
  'file.restored': '휴지통에서 자료를 되살렸어요',
  'draft.created': '새 시안을 만들었어요',
  'draft.archived': '시안 묶음을 보관했어요',
  'draft_version.created': '시안 버전을 만들었어요',
  'draft_version.requested': 'AI 시안을 요청했어요',
  // 문장 앞에 'OO님이'가 붙고 actor는 요청한 사람이라 'OO님이 요청한 AI 시안이 나왔어요'로 읽히게
  'draft_version.ready': '요청한 AI 시안이 나왔어요',
  'draft_version.failed': 'AI 시안을 만들지 못했어요',
  'draft_version.cancelled': 'AI 시안 만들기를 멈췄어요',
  'draft_version.review_requested': '광고주에게 시안을 보여 줬어요',
  'draft_version.changes_requested': '시안 수정을 요청했어요',
  'draft_version.approved': '시안을 승인했어요',
  'draft_version.approval_revoked': '시안 승인을 취소했어요',
  'draft_comment.created': '시안에 의견을 남겼어요',
  'delivery.created': '납품 회차를 만들었어요',
  'delivery.sent': '결과물을 보냈어요',
  'delivery.accepted': '결과물을 받았어요',
  'delivery.revision_requested': '결과물 수정을 요청했어요',
  'delivery.auto_accepted': '기한이 지나 수령 확인됐어요',
  'delivery.closed': '팀이 회차를 닫았어요',
  'delivery.updated': '납품 회차를 고쳤어요',
  'delivery.discarded': '납품 회차를 폐기했어요',
  'delivery.file_added': '납품 파일을 업로드했어요',
  'delivery.file_removed': '납품 파일을 뺐어요',
  'delivery_comment.created': '납품 회차에 의견을 남겼어요',
  'project.client_removed': '광고주를 뺐어요',
  'project.client_left': '프로젝트에서 나갔어요', // 광고주가 스스로 나감 (행동한 사람 = 광고주)
  'share_link.created': '공유 링크를 만들었어요',
  'share_link.revoked': '공유 링크를 막았어요',
  'invitation.created': '초대를 보냈어요',
  'invitation.accepted': '초대를 수락했어요',
  'invitation.declined': '초대를 거절했어요',
  'invitation.revoked': '초대를 취소했어요',
  'member.role_changed': '팀원 역할을 바꿨어요',
  'member.removed': '팀원을 내보냈어요',
  'member.left': '작업실에서 나갔어요',
  'workspace.created': '작업실을 만들었어요',
  'workspace.updated': '작업실 이름을 바꿨어요',
  'workspace.ownership_transferred': '대표를 넘겼어요',
  'workspace.deleted': '작업실을 삭제했어요',
  'workspace.restored': '작업실을 되살렸어요',
  'member.withdrawn': '계정을 지우고 나갔어요',
  'code.redeemed': '코드로 혜택을 받았어요',
  'license.activated': '라이선스를 받았어요',
  'quote.sent': '견적서를 보냈어요',
};

/** 기록 뒤에 붙이는 대상: "담당자를 정했어요: 김지호", "결과물을 보냈어요: 2회차".
 *  payload에 오는 이름(name: 담당자·광고주·파일), 회차(round), 이메일(email: 초대)을 붙인다. 없으면 아무것도 안 붙인다 */
export function detail(l: Log): string {
  const p = l.payload ?? {};
  const after = (p.after as { status?: string } | undefined)?.status;
  if (l.action === 'project.status_changed') return after ? `: ${stepName(after as never)}` : '';
  // 코드 혜택: 무엇을 받았는지 (BE payload.benefits[].label, 예: '무료 AI 시안 20장')
  if (l.action === 'code.redeemed') {
    const labels = ((p.benefits as { label?: string }[] | undefined) ?? []).map((b) => b.label).filter(Boolean);
    return labels.length ? `: ${labels.join(', ')}` : '';
  }
  // 라이선스: 판·기간과 어디서 왔는지 (BE payload { source, edition, period }), 예: ': PRO · 12개월 (제품 키)', ': 기업용 · 12개월 (운영자)'
  //   운영자 켜기(source admin)는 활동 기록에 남지 않는다 (BE: actor가 고객 계정이어야 해서)
  if (l.action === 'license.activated') {
    const ed = p.edition as Edition | undefined;
    const period = p.period as Period | undefined;
    const from = p.source === 'key' ? ' (제품 키)' : p.source === 'subscription' ? ' (구독 결제)' : '';
    return ed ? `: ${EDITION[ed]}${period ? ` · ${periodLabel(period)}` : ''}${from}` : '';
  }
  // 무엇에 대한 일인지 짧게: 시안 묶음·견적서 제목, 회차·버전, 몇 장·몇 번 사진, 견적 금액, 파일·사람 이름 (payload에 있는 것만)
  const draftLike = l.action.startsWith('draft') || l.action.startsWith('quote.') || l.action.startsWith('delivery');
  const target = [
    draftLike && typeof p.title === 'string' ? p.title : '',
    typeof p.round === 'number' ? `${p.round}회차` : '',
    typeof p.version === 'number' ? `${p.version}번째` : '',
    typeof p.images === 'number' && p.images > 0 ? `${p.images}장` : '',
    typeof p.imageIndex === 'number' ? `${p.imageIndex + 1}번 사진` : '',
    typeof p.totalKrw === 'number' ? won(p.totalKrw) : '',
    typeof p.name === 'string' ? p.name : typeof p.email === 'string' ? p.email : '',
    p.visibility === 'INTERNAL' ? '팀끼리만' : '',
  ]
    .filter(Boolean)
    .join(', ');
  return target ? `: ${target}` : '';
}

/**
 * 요금제·결제 안내 알림 (BE billing-notice.rules.ts, 알림 type 'billing.<종류>'). 사람이 한 일이 아니라 'OO님이' 없는 한 문장.
 * 활동 기록에는 남지 않고 벨·홈 '최근 알림'에만 온다. 날짜·금액은 안내를 정한 때의 값(payload)
 */
function billingSay(l: Log): string | null {
  // 사용자 사이 쪽지 (BE messages/message.service.ts, payload { threadId, from, preview }). 묶음에서 처음 안 읽은 쪽지일 때만 온다
  if (l.action === 'dm.received') {
    const m = (l.payload ?? {}) as { from?: string; preview?: string; request?: boolean };
    // request = 함께 일하지 않는 사람이 UID로 보낸 쪽지 요청 (쪽지 창 '요청' 칸에서 수락·거절)
    return `${m.from ?? '누군가'}님이 ${m.request ? '쪽지 요청을' : '쪽지를'} 보냈어요${m.preview ? `: ${m.preview}` : ''}`;
  }
  // 친구 요청·수락 (BE messages/friend.service.ts, payload { from })
  if (l.action === 'friend.request' || l.action === 'friend.accepted') {
    const from = ((l.payload ?? {}) as { from?: string }).from ?? '누군가';
    return l.action === 'friend.request' ? `${from}님이 친구 요청을 보냈어요` : `${from}님이 친구 요청을 수락했어요`;
  }
  // 운영팀 쪽지 (관리자 화면 → 알림, payload { title, body })
  if (l.action === 'admin.message') {
    const m = (l.payload ?? {}) as { title?: string; body?: string };
    return `운영팀 쪽지 · ${m.title ?? ''}${m.body ? `: ${m.body}` : ''}`;
  }
  if (!l.action.startsWith('billing.')) return null;
  const p = (l.payload ?? {}) as { edition?: Edition; endsAt?: string; chargeAt?: string; amountKrw?: number };
  const ed = p.edition ? EDITION[p.edition] ?? p.edition : '';
  const on = (iso?: string) => (iso ? fullDay(iso) : '');
  const amount = typeof p.amountKrw === 'number' ? ` ${won(p.amountKrw)}` : '';
  const say: Record<string, string> = {
    license_ending_7: `${ed} 라이선스가 ${on(p.endsAt)}에 끝나요`,
    license_ending_1: `${ed} 라이선스가 내일(${on(p.endsAt)}) 끝나요`,
    license_ended: `${ed} 라이선스가 끝나 FREE로 돌아갔어요`,
    renewal_upcoming: `${on(p.chargeAt)}에 PRO 구독${amount}이 결제돼요`,
    payment_succeeded: `PRO 구독${amount}이 결제됐어요`,
    payment_failed: `PRO 구독${amount} 결제가 되지 않았어요. 카드를 확인해 주세요`,
    subscription_expired: '결제가 되지 않아 PRO 구독이 끝났어요',
    cancel_scheduled: `PRO 구독 해지를 예약했어요 (${on(p.endsAt)}까지 써요)`,
    subscription_canceled: 'PRO 구독이 해지됐어요',
  };
  return say[l.action.slice('billing.'.length)] ?? '요금제와 결제 소식이 있어요';
}

// 사람 없이 일어난 기록의 머리말. 문장 자체가 저절로 일어난 일을 말하는 기록은 머리말 없이 ("자동으로 기한이 지나 …"처럼 겹치지 않게)
const who = (l: Log) => (SELF_SAID.has(l.action) ? '' : '자동으로 ');
const SELF_SAID = new Set(['delivery.auto_accepted']);

/** "Jiho Nam님이 브리프를 저장했어요" 같은 한 문장 */
export const sentence = (l: Log) => billingSay(l) ?? `${l.actor ? `${l.actor.name}님이 ` : who(l)}${SAY[l.action] ?? l.action}${detail(l)}`;

/** sentence와 같은 문장을 화면용으로: 사람 이름은 굵게 + 올리면 프로필 카드 (core/PersonName) */
export function Said({ l, inLink }: { l: Log; inLink?: boolean }) {
  const billing = billingSay(l);
  if (billing) return <>{billing}</>;
  return (
    <>
      {l.actor ? (
        <>
          <PersonName person={l.actor} inLink={inLink} />
          님이
        </>
      ) : (
        who(l).trim()
      )}
      {(l.actor || who(l)) && ' '}
      {SAY[l.action] ?? l.action}
      {detail(l)}
    </>
  );
}

/** 오른쪽 칸에 넣는 짧은 기록 목록 (최근 몇 개) */
export function RecentList({ logs, withProject }: { logs: (Log & { project?: { title: string } | null })[]; withProject?: boolean }) {
  if (!logs.length) return <p className="muted">아직 기록이 없어요.</p>;
  return (
    <ol className="feed">
      {logs.map((l) => (
        <li key={l.id}>
          <p title={sentence(l)}>
            <Said l={l} />
          </p>
          <p className="feed__meta">
            {withProject && l.project ? `${l.project.title}, ` : ''}
            {dayTime(l.createdAt)}
          </p>
        </li>
      ))}
    </ol>
  );
}
