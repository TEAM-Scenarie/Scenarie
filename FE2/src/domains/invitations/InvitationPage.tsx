import { useEffect, useState } from 'react';
import { membershipChanged } from '../../core/membership';
import { ApiError, api, type Invitation } from '../../core/api';
import { ROLE, day } from '../../core/labels';
import { Link } from '../../core/router';
import { ErrorLine, I, Icon, Sheet, useAction } from '../../core/ui';
import { DeclineButton } from './DeclineButton';
import Auth, { Resend, oauthError } from '../auth/Auth';

/** 수락 응답: 팀 초대는 workspaceId, 광고주 초대는 projectId만 온다 (API 문서 "초대") */
export type AcceptResult = { workspaceId: string | null; projectId: string | null };

/**
 * 메일의 초대 링크 /invitations/:token
 * - me: 들어와 있는 계정 (null = 아직 안 들어옴 → 이 주소 그대로 로그인·가입 폼을 보여 주고, 들어오면 같은 초대 화면으로 이어진다)
 * - onSignedIn: 폼에서 들어온 뒤 계정 정보를 다시 받는다
 * - onDone: 수락(결과 있음)·거절(null) 뒤 어디로 갈지는 App이 정한다 (작업실 고르기가 App에 있어서). 이 화면은 이동하지 않는다
 * - onSwitch: 다른 계정으로 들어가기 (로그아웃 → 같은 주소에서 로그인 폼)
 */
export default function InvitationPage({
  token,
  me,
  onSignedIn,
  onDone,
  onSwitch,
}: {
  token: string;
  me: { email: string } | null;
  onSignedIn: () => Promise<void>;
  onDone: (r: AcceptResult | null) => Promise<void> | void;
  onSwitch: () => Promise<void>;
}) {
  // 공용 useLoad는 오류를 문장으로만 남겨, 쓸 수 없는 초대(INVALID_TOKEN)와 연결 오류를 가를 수 없다. 이 화면은 직접 상태를 둔다
  const [info, setInfo] = useState<Invitation | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  const [unverified, setUnverified] = useState(false);
  const act = useAction();
  useEffect(() => {
    // 토큰이 바뀌거나 화면을 떠난 뒤 늦게 온 응답이 지금 화면을 덮지 않게 버린다
    let live = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 토큰이 바뀌거나 다시 시도하면 이전 오류를 지우고 새로 읽는다
    setError(null);
    // 토큰은 주소창에서 온 값이라 경로 조각으로 감싸 API 경로를 바꾸지 못하게 한다
    api.get<Invitation>(`/invitations/${encodeURIComponent(token)}`).then(
      (v) => live && setInfo(v),
      (e) => live && setError(e),
    );
    return () => {
      live = false;
    };
  }, [token, tick]);

  // 만료·수락·거절·취소·대체된 초대는 BE가 400 INVALID_TOKEN 하나로만 알린다 (API 문서 "초대"): 다시 불러와도 같으니 이유 문장과 홈으로 가는 길만 둔다.
  // 그 밖의 오류(연결 끊김, 5xx, 429 요청 제한)는 잠깐일 수 있다. 살아 있는 초대를 죽은 초대로 알고 떠나지 않게 다시 불러올 길을 둔다
  const dead = error instanceof ApiError && error.code === 'INVALID_TOKEN';
  // replaced = 같은 곳으로 새 초대가 와 있다. 그 새 초대는 받은 초대 목록에 이미 있으니 메일함을 뒤지지 않고 거기서 바로 받게 주 단추로 둔다
  const replaced = dead && (error.details[0] as { reason?: string } | undefined)?.reason === 'replaced';
  if (error)
    return (
      <Sheet title={dead ? '사용할 수 없는 초대예요' : '초대를 열지 못했어요'} lead={error instanceof ApiError ? error.message : '인터넷 연결을 확인하고 다시 시도해 주세요.'}>
        <div className="stack">
          {!dead && (
            <button type="button" className="btn btn--wide" onClick={() => setTick((t) => t + 1)}>
              <Icon d={I.refresh} />
              다시 불러오기
            </button>
          )}
          {/* 들어와 있을 때만: 받은 초대 목록은 로그인해야 보인다. 초대 화면에는 설정창이 뜨지 않아(App) settingsUrl(지금 주소 유지) 대신 홈 위에 연다 */}
          {dead && me && (
            <Link to="/?settings=inbox" className={replaced ? 'btn btn--wide' : 'btn btn--quiet btn--wide'}>
              <Icon d={I.mail} />
              받은 초대 보기
            </Link>
          )}
          <Link to="/" className={dead && !replaced ? 'btn btn--wide' : 'btn btn--quiet btn--wide'}>
            <Icon d={I.home} />
            홈으로
          </Link>
        </div>
      </Sheet>
    );
  if (!info) return <div className="boot" aria-busy="true" aria-label="여는 중" />;

  const i = info;
  const client = i.type === 'PROJECT_CLIENT';
  const where = client ? (i.project?.title ?? '프로젝트') : i.workspace.name;
  const title = `${where}에 초대받았어요`;
  // 역할 이름 + 조사: '관리자로'처럼 받침 없는 이름은 '로', '팀원으로'는 '으로' (역할을 모르면 '팀원으로')
  const roleName = ROLE[i.role as 'MEMBER'];
  const asRole = client ? '광고주로' : roleName && i.role !== 'MEMBER' ? `${roleName}로` : `${roleName ?? '팀원'}으로`;
  const lead = `${i.invitedBy.name}님이 ${asRole} 불렀어요. ${i.email}로 들어와야 받을 수 있어요. ${day(i.expiresAt)}까지예요.`;

  // 아직 안 들어왔으면 주소(/invitations/:token)를 그대로 두고 로그인·가입 폼을 띄운다: 들어오면 App이 다시 그려 수락 화면이 된다 (구글은 Auth가 돌아올 주소를 기억)
  if (!me)
    return (
      <Auth
        onDone={onSignedIn}
        initialError={oauthError}
        initialEmail={i.email}
        intro={
          // auth__intro: 로그인 화면 소개 문장(.auth__brand p)의 큰 글씨가 긴 초대 안내에 걸리지 않게 보통 본문 크기로 되돌린다 (app.css)
          <div className="stack-sm auth__intro">
            <h2>{title}</h2>
            <p>{lead}</p>
            <p className="muted">계정이 없으면 이 이메일로 가입해 주세요. 인증 메일을 확인한 뒤 여기서 들어오면 바로 받을 수 있어요.</p>
          </div>
        }
      />
    );

  // 다른 계정으로 들어와 있으면 수락해 봐야 403이다: 먼저 알리고 계정을 바꿀 길을 준다 (이메일은 대소문자를 가리지 않는다)
  if (me.email.toLowerCase() !== i.email.toLowerCase())
    return (
      <Sheet title={title} lead={lead}>
        <p className="notice">지금 {me.email}로 로그인되어 있어요. 이 초대는 {i.email} 계정만 받을 수 있어요.</p>
        {act.error && <ErrorLine text={act.error} />}
        <div className="actions actions--start">
          <button type="button" className="btn" disabled={act.busy} onClick={() => act.run(onSwitch)}>
            <Icon d={I.swap} />
            다른 계정으로 로그인
          </button>
          <Link to="/" className="btn btn--quiet">
            홈으로
          </Link>
        </div>
      </Sheet>
    );

  return (
    <Sheet title={title} lead={lead}>
      {act.error && <ErrorLine text={act.error} />}
      {/* 이메일 인증을 마치지 않은 계정은 수락이 403 EMAIL_NOT_VERIFIED다: 오류 문장만 두면 어디서 인증하는지 모른다. 그 자리에서 인증 메일을 다시 받게 한다 */}
      {unverified && <Resend initialEmail={me.email} />}
      <div className="actions actions--start">
        <button
          type="button"
          className="btn"
          disabled={act.busy}
          aria-busy={act.busy}
          onClick={() =>
            act.run(async () => {
              try {
                const r = await api.post<AcceptResult>(`/invitations/${encodeURIComponent(token)}/accept`);
                membershipChanged(); // 사이드바·작업실 목록에 새 소속이 바로 보이게 (core/membership.ts)
                await onDone(r);
              } catch (err) {
                setUnverified(err instanceof ApiError && err.code === 'EMAIL_NOT_VERIFIED');
                throw err;
              }
            })
          }
        >
          <Icon d={I.check} />
          수락하기
        </button>
        {/* 한 번 더 묻기·수락 중 잠금은 DeclineButton 주석 참고 */}
        <DeclineButton
          where={where}
          disabled={act.busy}
          onConfirm={async () => {
            await api.post(`/invitations/${encodeURIComponent(token)}/decline`);
            await onDone(null);
          }}
        />
      </div>
    </Sheet>
  );
}
