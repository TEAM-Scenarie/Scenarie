import { ApiError, api } from '../../core/api';
import { EDITION, licenseText, type Edition, type License } from '../../core/labels';
import { go, settingsUrl } from '../../core/router';
import { useContext, useEffect } from 'react';
import { SettingsOpenContext } from '../settings/unsaved';
import { I, Icon, useLoad } from '../../core/ui';

// 요금제가 바뀐 순간(제품 키·코드 등록, 구독 시작·해지)을 알리는 신호. 배지들은 따로 읽어 두기 때문에
// 이 신호가 없으면 새로고침 전까지 예전 판(무료 등)이 그대로 보였다
const LICENSE_EVENT = 'scenarie:license-changed';
export const licenseChanged = () => window.dispatchEvent(new Event(LICENSE_EVENT));
/** 요금제가 바뀌면 reload를 부른다 (판을 보여 주는 곳마다 쓴다) */
export function useLicenseRefresh(reload: () => void) {
  useEffect(() => {
    addEventListener(LICENSE_EVENT, reload);
    return () => removeEventListener(LICENSE_EVENT, reload);
  }, [reload]);
}

// 판마다 아이콘: 관리자 화면(admin/pages/Codes.tsx EDITION_ICON)과 같은 모양이라 운영자와 사용자가 같은 배지를 본다.
// FREE(라이선스 없음)는 빈 동그라미 + 회색 — 글자만 두면 다른 판 배지와 높이·모양이 달라 빠진 값처럼 보였다
const FREE_ICON = 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z';
const EDITION_ICON: Record<Edition, string> = { PRO: I.star, MAX: I.sparkles, ENTERPRISE: I.crown };

/** 판 배지 (FREE / PRO / MAX / ENTERPRISE). 아이콘 + 이름, 색은 app.css .redeem-edition--* */
export const EditionBadge = ({ edition }: { edition: Edition | 'FREE' }) => (
  <span className={`chip chip--small redeem-edition redeem-edition--${edition.toLowerCase()}`}>
    <Icon d={edition === 'FREE' ? FREE_ICON : EDITION_ICON[edition]} />
    {edition === 'FREE' ? 'FREE' : EDITION[edition]}
  </span>
);

/** GET /workspaces/:wid/license: 이 작업실에 적용 중인 요금제 = 대표의 계정 요금제 (요금제는 계정 단위) */
type WsLicense = { current: License | null; owner: { userId: string; name: string }; mine: boolean };

/**
 * 작업실의 판 배지: 'PRO · 2027.11.13까지' / '무료'. 작업실 설정 탭 제목 옆에 둔다.
 * 요금제는 대표 계정의 것이라, 내가 대표가 아니면 옆에 '대표 OOO님의 요금제'라고 적는다 (보기만, 결제는 대표가 내 설정에서).
 * 불러오는 중이거나 실패하면 아무것도 보이지 않는다: 제목 옆 장식이라 오류 줄을 띄울 자리가 아니다.
 */
export function LicenseBadge({ wid, upgrade = false }: { wid: string; upgrade?: boolean }) {
  const state = useLoad(
    () =>
      api.get<WsLicense>(`/workspaces/${wid}/license`).catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }),
    [wid],
  );
  useLicenseRefresh(state.reload);
  if (!state.data) return null;
  const { current: cur, owner, mine } = state.data;
  const edition = cur?.active ? cur.edition : 'FREE';
  // 무료면 옆에 '업그레이드' (내 요금제일 때만: 결제는 요금제를 가진 계정 주인만 한다)
  const canUp = upgrade && mine && !cur?.active;
  return (
    <>
      <span className={`chip chip--small redeem-edition redeem-edition--${edition.toLowerCase()}`} title={mine ? '내 요금제' : `대표 ${owner.name}님의 요금제`}>
        <Icon d={edition === 'FREE' ? FREE_ICON : EDITION_ICON[edition]} />
        {licenseText(cur)}
      </span>
      {!mine && <span className="muted license-owner">대표 {owner.name}님의 요금제</span>}
      {canUp && <UpgradeButton />}
    </>
  );
}

/**
 * 내 계정의 요금제 타원 (PRO / MAX / 기업용 / 무료). 왼쪽 아래 내 이름 옆·요금제와 결제·사용량 제목 옆.
 * GET /me/license: 같은 화면에서 여러 번 불러도 api.get이 같은 주소 요청을 하나로 묶는다. 못 받으면 아무것도 안 보인다 (장식)
 */
export function PlanPill() {
  const state = useLoad(() => api.get<{ current: License | null }>('/me/license').catch(() => null), []);
  useLicenseRefresh(state.reload);
  if (!state.data) return null;
  const cur = state.data.current;
  return <EditionBadge edition={cur?.active ? cur.edition : 'FREE'} />;
}

/**
 * '업그레이드': 보던 화면 위에 설정창의 '요금제와 결제'를 연다 (다른 화면으로 옮기지 않는다).
 * 설정창 안(배지 옆)이면 항목만 바꾸고, 밖(홈 띠·시안 창)이면 설정창을 새로 연다(뒤로 가기로 닫히게 주소에 쌓는다).
 * 무엇이 더 생기는지는 적지 않는다: 판이 주는 것은 요금제와 결제 화면과 판 표 값이 말한다
 */
export function UpgradeButton({ label = '업그레이드' }: { label?: string }) {
  // 설정창 안이면 설정창의 열기(저장하지 않은 변경 확인을 거친다)로 항목만 바꾼다
  const openInPanel = useContext(SettingsOpenContext);
  const open = () => (openInPanel ? openInPanel('billing') : go(settingsUrl('billing')));
  return (
    <button type="button" className="btn btn--small upgrade-btn" onClick={open}>
      <Icon d={I.sparkles} />
      {label}
    </button>
  );
}
